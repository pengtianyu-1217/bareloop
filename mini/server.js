#!/usr/bin/env node
/**
 * 本地网页界面：把 Agent 的事件流接到浏览器的 SSE 上。
 * 不引入任何新依赖，只做三件事：管一次一个的 run、转发事件、发那一个 HTML 文件。
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Agent } from './agent.js';
import { loadConfig, listModels, readSavedModel, readProviderOverride, saveProviderOverride, saveModel, readPricing, savePricing } from './config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MINI_PORT) || 8787;
const HOST = process.env.MINI_HOST || '127.0.0.1';
const TOKEN = String(process.env.MINI_TOKEN || '');
const MAX_BODY = 1 << 20;
const MAX_UPLOAD = 64 << 20;

const cwd = process.cwd();
const clients = new Set();
const queue = [];
let current = null;
let seq = 0;

const MINI_DIR = path.join(cwd, '.mini');

let config;
try {
  config = loadConfig({ miniDir: MINI_DIR });
} catch (err) {
  console.error('\n' + err.message + '\n');
  process.exit(1);
}

// 上次在界面里选的模型优先，MINI_MODEL 显式指定时以环境变量为准
const savedModel = process.env.MINI_MODEL ? '' : readSavedModel(MINI_DIR);
if (savedModel) config.model = savedModel;

const agent = new Agent({
  config,
  cwd,
  workspaceDir: path.join(cwd, 'workspace'),
  notebookDir: path.join(cwd, 'notebook'),
  memoryDir: path.join(cwd, 'memory'),
  miniDir: MINI_DIR,
});

// ── 事件转发 ──────────────────────────────────────────────────

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + '\n…（省略 ' + (s.length - max) + ' 字）' : s;
}

function emit(obj) {
  const line = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const res of clients) {
    try {
      res.write(line);
    } catch {
      clients.delete(res);
    }
  }
}

const runId = () => (current ? current.id : null);

function briefOf(args) {
  const raw = args && (args.command ?? args.path ?? args.name);
  return String(raw == null ? '' : raw).split('\n')[0].slice(0, 120);
}

agent.on('thinking', () => emit({ type: 'thinking', run: runId() }));
agent.on('delta', ({ type, delta }) => emit({ type: 'delta', run: runId(), kind: type, delta }));
agent.on('reply', ({ message, hasTools }) =>
  emit({
    type: 'reply',
    run: runId(),
    content: String(message?.content || ''),
    tools: (message?.tool_calls || []).map((c) => c.function?.name || '?'),
    hasTools: Boolean(hasTools),
  })
);
agent.on('tool', ({ name, args }) => emit({ type: 'tool', run: runId(), name, brief: briefOf(args) }));
agent.on('tool_result', ({ name, result }) =>
  emit({
    type: 'tool-result',
    run: runId(),
    name,
    ok: Boolean(result?.ok),
    meta: String(result?.meta || ''),
    text: clip(result?.text, 6000),
  })
);
agent.on('notice', (message) => emit({ type: 'notice', message: String(message) }));
agent.on('usage', (usage) => emit({ type: 'usage', run: runId(), usage }));
agent.on('approve', (info) =>
  emit({
    type: 'approve',
    run: runId(),
    id: info.id,
    name: info.name,
    detail: String(info.args?.command ?? info.args?.path ?? info.args?.name ?? '').slice(0, 800),
  })
);
agent.on('approval-mode', (mode) => emit({ type: 'approval-mode', mode }));
agent.on('end', ({ done, summary, limited, memory }) =>
  emit({
    type: 'end',
    run: runId(),
    done: Boolean(done),
    summary: String(summary || ''),
    limited: Boolean(limited),
    memory: memory && memory.added ? memory.added : 0,
  })
);
agent.on('aborted', () => emit({ type: 'aborted', run: runId() }));
agent.on('error', (err) => emit({ type: 'error', message: err?.message || String(err) }));

// ── 状态与历史 ────────────────────────────────────────────────

function roundCount() {
  let n = 0;
  for (const ev of agent.session.events) if (ev.type === 'user') n++;
  return n;
}

async function state() {
  return {
    session: { id: agent.session.id, title: agent.session.title(), rounds: roundCount() },
    model: agent.config.model,
    cwd,
    day: agent.day,
    dir: agent.workDir,
    running: Boolean(current),
    queued: queue.length,
    usage: agent.usage(),
    approval: agent.approvalMode,
    pending: agent.pendingApprovals(),
  };
}

/** 把会话事件整理成按轮分组、能直接画出来的结构。 */
function history(limit) {
  const names = new Map();
  const rounds = [];
  for (const ev of agent.session.events) {
    if (ev.type === 'user' || rounds.length === 0) rounds.push([]);
    rounds[rounds.length - 1].push(ev);
  }
  // 第一条用户消息之前的事件（换模型、改名）挂到第一轮里，别整轮丢掉
  let lead = [];
  if (rounds.length && !rounds[0].some((ev) => ev.type === 'user')) lead = rounds.shift();
  if (lead.length) {
    if (!rounds.length) rounds.push([]);
    rounds[0] = lead.concat(rounds[0]);
  }
  const usable = rounds.filter((round) => round.some((ev) => ev.type === 'user'));
  return usable.slice(-limit).map((round) =>
    round
      .flatMap((ev) => {
        if (ev.type === 'user') return { kind: 'user', text: String(ev.content ?? '') };
        if (ev.type === 'assistant') {
          const calls = ev.message?.tool_calls || [];
          for (const c of calls) names.set(c.id, c.function?.name || '?');
          const text = String(ev.message?.content ?? '');
          const think = ev.reasoning ? clip(String(ev.reasoning), 4000) : '';
          const items = [];
          if (think) items.push({ kind: 'reasoning', text: think });
          // 只有工具调用、没有正文的那一步，不留一个空气泡
          if (text) items.push({ kind: 'assistant', text });
          return items;
        }
        if (ev.type === 'tool') {
          return { kind: 'tool', name: names.get(ev.tool_call_id) || '工具', text: clip(ev.content, 1200) };
        }
        if (ev.type === 'goal_done') return { kind: 'done', text: String(ev.summary ?? '') };
        if (ev.type === 'summary') return { kind: 'notice', text: '（更早的对话已压缩成摘要）' };
        if (ev.type === 'model') return { kind: 'notice', text: '已切换到模型 ' + String(ev.model ?? '') };
        return null;
      })
      .filter(Boolean)
  );
}

// ── 运行控制 ──────────────────────────────────────────────────

function pump() {
  if (current || !queue.length) return;
  const text = queue.shift();
  const id = ++seq;
  const controller = new AbortController();
  current = { id, controller, text };
  emit({ type: 'run-start', id, text });
  agent
    .run(text, { signal: controller.signal })
    .catch((err) => emit({ type: 'error', message: err?.message || String(err) }))
    .finally(async () => {
      current = null;
      emit({ type: 'run-end', id, state: await state() });
      pump();
    });
}

// ── HTTP ─────────────────────────────────────────────────────

function json(res, data, code) {
  const body = JSON.stringify(data);
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** 读原始字节，用于上传；和 JSON 用各自的上限。 */
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('文件超过 ' + Math.round(limit / 1048576) + ' MB'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 只留文件名本身，去掉路径和非法字符，保证落在工作目录里。 */
function safeName(raw) {
  const base = String(raw || '').split(/[\\/]/).pop();
  const clean = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  if (!clean || clean === '.' || clean === '..') return '';
  return clean.slice(0, 120);
}

const exists = (p) => fs.access(p).then(() => true, () => false);

/** 重名就加序号，不覆盖已有文件。 */
async function uniqueName(dir, name) {
  if (!(await exists(path.join(dir, name)))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i <= 200; i++) {
    const candidate = stem + '-' + i + ext;
    if (!(await exists(path.join(dir, candidate)))) return candidate;
  }
  return Date.now() + '-' + name;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function openEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  clients.add(res);
  res.write('data: ' + JSON.stringify({ type: 'state', state: await state() }) + '\n\n');
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 连接已经断了 */
    }
  }, 25000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
  });
}

function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  return s.length <= 10 ? '••••' : s.slice(0, 4) + '••••' + s.slice(-4);
}

/** 界面上显示的当前服务：地址、掩码后的密钥、来源。 */
function providerInfo() {
  return {
    baseURL: config.baseURL,
    key: maskKey(config.apiKey),
    model: config.model,
    source: config.source || 'file',
    saved: Boolean(readProviderOverride(MINI_DIR)),
  };
}

async function serveUi(res) {
  try {
    const html = await fs.readFile(path.join(HERE, 'ui.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('读不到 ui.html：' + err.message);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  try {
    if (TOKEN && url.searchParams.get('token') !== TOKEN) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('unauthorized：请求要带 ?token=');
    }
    const p = url.pathname;

    if (p === '/api/events') return openEvents(req, res);
    if (p === '/api/state') return json(res, await state());
    if (p === '/api/history') return json(res, { rounds: history(Number(url.searchParams.get('limit')) || 30) });
    if (p === '/api/sessions') return json(res, { list: await agent.listSessions(), current: agent.session.id });
    if (p === '/api/models') return json(res, { current: agent.config.model, list: listModels(agent.config.model, MINI_DIR) });
    if (req.method === 'GET' && p === '/api/provider') return json(res, { ok: true, info: providerInfo() });
    if (req.method === 'GET' && p === '/api/pricing') {
      return json(res, { model: config.model, price: readPricing(MINI_DIR)[config.model] || null });
    }

    if (req.method === 'POST' && p === '/api/pricing') {
      const body = await readJson(req);
      const model = String(body.model || config.model);
      const price = body.price == null
        ? null
        : { in: body.price.in, cached: body.price.cached, out: body.price.out };
      const saved = savePricing(MINI_DIR, model, price);
      if (!saved.ok) return json(res, { ok: false, error: saved.reason }, 400);
      const usage = agent.usage();
      // 单价一改，界面上的花费马上按新价重算
      emit({ type: 'usage', usage });
      return json(res, { ok: true, model, price: saved.price, usage });
    }

    if (req.method === 'POST' && p === '/api/approval') {
      const body = await readJson(req);
      const r = agent.setApproval(String(body.mode || ''));
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      return json(res, { ok: true, mode: r.mode, state: await state() });
    }

    if (req.method === 'POST' && p === '/api/approve') {
      const body = await readJson(req);
      const r = agent.answerApproval(String(body.id || ''), body.ok !== false);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      return json(res, { ok: true, pending: agent.pendingApprovals() });
    }

    if (req.method === 'POST' && p === '/api/upload') {
      const raw = safeName(url.searchParams.get('name'));
      if (!raw) return json(res, { ok: false, error: '文件名无效' }, 400);
      const buf = await readRaw(req, MAX_UPLOAD);
      await fs.mkdir(agent.workDir, { recursive: true });
      const name = await uniqueName(agent.workDir, raw);
      await fs.writeFile(path.join(agent.workDir, name), buf);
      return json(res, { ok: true, name, size: buf.length, dir: agent.workDir });
    }

    if (req.method === 'POST' && p === '/api/run') {
      const body = await readJson(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, { ok: false, error: '内容为空' }, 400);
      queue.push(text);
      const queued = Boolean(current);
      emit({ type: 'queued', text, queued, ahead: queue.length });
      pump();
      return json(res, { ok: true, queued, ahead: queue.length });
    }

    if (req.method === 'POST' && p === '/api/abort') {
      if (current) current.controller.abort();
      return json(res, { ok: Boolean(current) });
    }

    if (req.method === 'POST' && p === '/api/new') {
      if (current) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      await agent.newSession();
      await agent.prepare();
      emit({ type: 'session', state: await state() });
      return json(res, { ok: true, state: await state() });
    }

    if (req.method === 'POST' && p === '/api/resume') {
      if (current) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const body = await readJson(req);
      const r = await agent.resume(String(body.id || ''));
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      emit({ type: 'session', state: await state() });
      return json(res, { ok: true, state: await state() });
    }

    if (req.method === 'POST' && p === '/api/model') {
      if (current) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const body = await readJson(req);
      const r = await agent.setModel(body.model);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      const st = await state();
      emit({ type: 'model', model: r.model, state: st });
      return json(res, { ok: true, state: st });
    }

    if (req.method === 'POST' && p === '/api/rename') {
      const body = await readJson(req);
      const id = String(body.id || agent.session.id);
      const r = await agent.renameSession(id, body.title);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      const st = await state();
      emit({ type: 'sessions', state: st, renamed: id, title: r.title });
      return json(res, { ok: true, state: st, title: r.title });
    }

    if (req.method === 'POST' && p === '/api/delete') {
      const body = await readJson(req);
      const id = String(body.id || '');
      // 当前会话正被写盘，跑着的时候不动它
      if (id === agent.session.id && current) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const r = await agent.deleteSession(id);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      const st = await state();
      emit({ type: 'sessions', state: st, removed: id, wasCurrent: r.wasCurrent });
      return json(res, { ok: true, state: st, wasCurrent: r.wasCurrent });
    }

    if (req.method === 'POST' && p === '/api/provider') {
      if (current) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const body = await readJson(req);
      const r = saveProviderOverride(MINI_DIR, body);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      config.baseURL = r.baseURL;
      config.apiKey = r.apiKey;
      if (r.model) {
        config.model = r.model;
        saveModel(MINI_DIR, r.model);
      }
      config.source = 'mini';
      const st = await state();
      emit({ type: 'provider', info: providerInfo(), state: st });
      return json(res, { ok: true, info: providerInfo(), state: st });
    }

    if (p === '/' || p === '/index.html') return serveUi(res);
    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (err) {
    json(res, { ok: false, error: err?.message || String(err) }, 500);
  }
});

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push({ name, address: net.address });
    }
  }
  return out;
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n端口 ' + PORT + ' 已被占用，换一个：MINI_PORT=8788 node mini/server.js\n');
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

await agent.init();
await agent.prepare();

server.listen(PORT, HOST, () => {
  const here = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  const suffix = TOKEN ? '/?token=' + encodeURIComponent(TOKEN) : '/';
  console.log('');
  console.log('  mini agent · 网页界面');
  console.log('  本机    http://' + here + ':' + PORT + suffix);
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const { name, address } of lanAddresses()) {
      console.log('  同网    http://' + address + ':' + PORT + suffix + '   (' + name + ')');
    }
    if (!TOKEN) console.log('  ⚠ 正在对局域网开放，且没有设置 MINI_TOKEN：同网的人可以控制这台机器');
  }
  console.log('  会话    ' + agent.session.id + (agent.session.title() ? ' · ' + agent.session.title() : ''));
  console.log('  模型    ' + config.model);
  console.log('');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (current) current.controller.abort();
    server.close();
    process.exit(0);
  });
}
