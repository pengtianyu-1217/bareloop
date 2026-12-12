#!/usr/bin/env node
/**
 * 本地网页界面：把 Agent 的事件流接到浏览器的 SSE 上。
 * 不引入任何新依赖，只做三件事：管每个会话各自的 run、转发事件、发那一个 HTML 文件。
 * 多会话：一个会话一个 Agent 实例（session / 审批 / workDir 都在实例上，互不干扰）。
 * 事件一律带 session 字段，界面自己挑要看的那一条；请求不带 session 时就作用于 focused。
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Agent } from './agent.js';
import { loadConfig, listModels, readSavedModel, readProviderOverride, saveProviderOverride, saveModel, readPricing, savePricing, readApproval } from './config.js';
import { readSettings, saveSettings, limits, DEFAULTS } from './settings.js';
import { runSetup } from './setup.js';
import { visionModel } from './vision.js';
import { decodeBuffer } from './util.js';
import { exists, briefOf } from './util.js';
import { IS_WIN } from './platform.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MINI_PORT) || 8787;
const HOST = process.env.MINI_HOST || '127.0.0.1';
const TOKEN = String(process.env.MINI_TOKEN || '');
const MAX_BODY = 1 << 20;
const MAX_UPLOAD = 64 << 20;

const cwd = process.cwd();
const clients = new Set();
// 多会话：每个会话一个 Agent，各自一条 run、各自一个队列。
// 单实例时代的 queue / current / seq 换成按会话 id 查的表；请求不带 session 时用 focused。
const agents = new Map(); // sessionId → Agent
const runs = new Map(); // sessionId → { id, controller, text }
const queues = new Map(); // sessionId → string[]
let focused = null; // 界面当前盯着的会话
let seq = 0;

const MINI_DIR = path.join(cwd, '.mini');

// 第一次跑：先把模型配置问齐，否则网页起来了也没有模型可用
const setup = await runSetup({ miniDir: MINI_DIR });
if (!setup.ok) process.exit(1);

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

/** 造一个 Agent。一个会话一个实例：session、pending 审批、workDir 都在实例上，互不干扰。 */
function newAgent() {
  return new Agent({
    config,
    cwd,
    workspaceDir: path.join(cwd, 'workspace'),
    notebookDir: path.join(cwd, 'notebook'),
    memoryDir: path.join(cwd, 'memory'),
    miniDir: MINI_DIR,
  });
}

// ── 会话 → Agent ──────────────────────────────────────────────

const loading = new Map(); // sessionId → Promise<Agent>：同一个会话别被并发开成两个实例

function focusedAgent() {
  return focused ? agents.get(focused) || null : null;
}

/**
 * 取一个会话的 Agent；没开过就现开一个。
 * 一个会话永远只有一个实例，它的 session.id 中途不会变（新建会话是新实例）。
 */
async function agentOf(id) {
  const sid = String(id || focused || '');
  if (!sid) return null;
  if (agents.has(sid)) return agents.get(sid);
  if (loading.has(sid)) return loading.get(sid);
  const job = (async () => {
    const a = newAgent();
    await a.openSession(sid);
    wire(a);
    agents.set(a.session.id, a);
    return a;
  })();
  loading.set(sid, job);
  try {
    return await job;
  } finally {
    loading.delete(sid);
  }
}

/** 路由里取 Agent：拿不到就把响应写完并返回 null，让调用方直接 return。 */
async function takeAgent(res, id) {
  try {
    const a = await agentOf(id);
    if (a) return a;
  } catch {
    /* 会话文件不存在、id 不合法，都落到下面统一报 */
  }
  json(res, { ok: false, error: '没有这个会话：' + String(id || '') }, 404);
  return null;
}

/** 这次请求作用于哪个会话：body.session > ?session= > 界面当前盯着的那个。 */
function askedSession(url, body) {
  return String((body && body.session) || url.searchParams.get('session') || focused || '');
}

function queueOf(sid) {
  let q = queues.get(sid);
  if (!q) {
    q = [];
    queues.set(sid, q);
  }
  return q;
}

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

/** 把一个 Agent 的事件接到 SSE 上。事件必须带 session，否则界面会把别人的流打出来。 */
function wire(a) {
  const sid = a.session.id; // 一个实例只服务一个会话，这里之后不会再变
  const rid = () => (runs.get(sid) || {}).id ?? null;
  a.on('thinking', () => emit({ type: 'thinking', session: sid, run: rid() }));
  a.on('delta', ({ type, delta }) => emit({ type: 'delta', session: sid, run: rid(), kind: type, delta }));
  a.on('reply', ({ message, hasTools }) =>
    emit({
      type: 'reply',
      session: sid,
      run: rid(),
      content: String(message?.content || ''),
      tools: (message?.tool_calls || []).map((c) => c.function?.name || '?'),
      hasTools: Boolean(hasTools),
    })
  );
  a.on('tool', ({ name, args }) => emit({ type: 'tool', session: sid, run: rid(), name, brief: briefOf(args) }));
  a.on('tool_result', ({ name, result }) =>
    emit({
      type: 'tool-result',
      session: sid,
      run: rid(),
      name,
      ok: Boolean(result?.ok),
      meta: String(result?.meta || ''),
      text: clip(result?.text, 6000),
    })
  );
  a.on('notice', (message) => emit({ type: 'notice', session: sid, message: String(message) }));
  a.on('usage', (usage) => emit({ type: 'usage', session: sid, run: rid(), usage }));
  a.on('approve', (info) =>
    emit({
      type: 'approve',
      session: sid,
      run: rid(),
      id: info.id,
      name: info.name,
      detail: String(info.args?.command ?? info.args?.path ?? info.args?.name ?? '').slice(0, 800),
    })
  );
  a.on('approval-mode', (mode) => emit({ type: 'approval-mode', session: sid, mode }));
  a.on('end', ({ done, summary, limited, auto, memory }) =>
    emit({
      type: 'end',
      session: sid,
      run: rid(),
      done: Boolean(done),
      summary: String(summary || ''),
      limited: Boolean(limited),
      auto: Boolean(auto),
      memory: memory && memory.added ? memory.added : 0,
      memorySkipped: memory && memory.skipped ? memory.skipped : 0,
    })
  );
  a.on('aborted', () => emit({ type: 'aborted', session: sid, run: rid() }));
  a.on('error', (err) => emit({ type: 'error', session: sid, run: rid(), message: err?.message || String(err) }));
}

// ── 状态与历史 ────────────────────────────────────────────────

function roundCount(a) {
  let n = 0;
  for (const ev of a.session.events) if (ev.type === 'user') n++;
  return n;
}

async function state(a) {
  const sid = a.session.id;
  return {
    session: { id: sid, title: a.session.title(), rounds: roundCount(a) },
    model: a.config.model,
    cwd,
    day: a.day,
    dir: a.workDir,
    dirKind: a.session.meta?.workDir ? 'custom' : 'default',
    running: runs.has(sid),
    queued: queueOf(sid).length,
    usage: a.usage(),
    approval: a.approvalMode,
    pending: a.pendingApprovals(),
  };
}

/** 把会话事件整理成按轮分组、能直接画出来的结构。 */
function history(a, limit) {
  const names = new Map();
  const rounds = [];
  for (const ev of a.session.events) {
    if (ev.type === 'user' || rounds.length === 0) rounds.push([]);
    rounds[rounds.length - 1].push(ev);
  }
  // 第一条用户消息之前的事件（换模型、改名）挂到第一轮里，整轮保留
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
          // 只有工具调用、没有正文的那一步，生成空内容跳过气泡
          if (text) items.push({ kind: 'assistant', text });
          return items;
        }
        if (ev.type === 'tool') {
          return { kind: 'tool', name: names.get(ev.tool_call_id) || '工具', text: clip(ev.content, 1200) };
        }
        if (ev.type === 'goal_done')
          return { kind: ev.partial ? 'partial' : 'done', text: String(ev.summary ?? '') };
        if (ev.type === 'summary') return { kind: 'notice', text: '（更早的对话已压缩成摘要）' };
        if (ev.type === 'model') return { kind: 'notice', text: '已切换到模型 ' + String(ev.model ?? '') };
        return null;
      })
      .filter(Boolean)
  );
}

// ── 运行控制 ──────────────────────────────────────────────────

/** 每个会话一条 run、一个队列：A 会话跑着不影响 B 会话排队。 */
function pump(sid) {
  const a = agents.get(sid);
  if (!a || runs.has(sid)) return;
  const q = queueOf(sid);
  const text = q.shift();
  if (!text) return;
  const id = ++seq;
  const controller = new AbortController();
  runs.set(sid, { id, controller, text });
  emit({ type: 'run-start', session: sid, id, text });
  a.run(text, { signal: controller.signal })
    .catch((err) => emit({ type: 'error', session: sid, run: id, message: err?.message || String(err) }))
    .finally(async () => {
      runs.delete(sid);
      emit({ type: 'run-end', session: sid, id, state: await state(a) });
      pump(sid);
    });
}

// ── HTTP ─────────────────────────────────────────────────────

function json(res, data, code) {
  const body = JSON.stringify(data);
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** 读原始字节；超过上限就断开连接，不往下解析。what 只用在错误提示里（文件 / 请求体）。 */
function readBody(req, limit, what) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error(what + '超过 ' + Math.round(limit / 1048576) + ' MB'));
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

/** 读 JSON 请求体；空体当 {}。 */
async function readJson(req) {
  const buf = await readBody(req, MAX_BODY, '请求体');
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

/** 新建会话时指定的工作目录：必须是绝对路径，不存在就建出来。 */
async function pickWorkDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, dir: '' }; // 空 = 用默认存储
  if (!path.isAbsolute(s))
    return { ok: false, error: '工作目录要给绝对路径，例如 ' + (IS_WIN ? 'E:\\某个项目' : '/home/你的名字/项目') };
  const dir = path.resolve(s);
  try {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) return { ok: false, error: dir + ' 是个文件，不是文件夹' };
  } catch {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      return { ok: false, error: '建不了这个文件夹：' + (err?.message || String(err)) };
    }
  }
  return { ok: true, dir };
}

/** 文件夹选择器：只列子目录。选的是工作目录本身。 */
async function listDirs(raw) {
  const dir = path.resolve(String(raw || '').trim() || cwd);
  const st = await fs.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) return { ok: false, error: '没有这个文件夹：' + dir };
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = ents
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  // sep 给界面拼子目录用：Windows 上是反斜杠，其余是斜杠。界面别自己假设
  return { ok: true, path: dir, parent: path.dirname(dir), dirs, cwd, home: os.homedir(), sep: path.sep };
}

/** 把相对路径解析到 root 里面；越界（../ 或绝对路径）返回 null。 */
function resolveInside(root, rel) {
  const base = path.resolve(root || '.');
  const target = path.resolve(base, String(rel == null ? '' : rel));
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

const RAW_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** 文件列表：目录在前；条目太多就截断，避免面板卡死。 */
async function listFiles(root, rel) {
  const target = resolveInside(root, rel);
  if (!target) return { ok: false, error: '路径越界' };
  const st = await fs.stat(target).catch(() => null);
  if (!st) return { ok: false, error: '没有这个路径' };
  if (!st.isDirectory()) return { ok: false, error: '这是个文件，不是目录' };
  const ents = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
  const entries = [];
  for (const e of ents.slice(0, 400)) {
    const info = await fs.stat(path.join(target, e.name)).catch(() => null);
    entries.push({
      name: e.name,
      dir: e.isDirectory(),
      size: info?.size || 0,
      mtime: info?.mtime ? info.mtime.toISOString() : '',
    });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh-Hans-CN') : a.dir ? -1 : 1));
  return { ok: true, root: path.resolve(root), abs: target, path: String(rel || ''), entries };
}

/** 只读文件开头这么多字节：预览大文件不用整份读进内存。 */
async function readHead(file, limit) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(limit);
    const { bytesRead } = await fh.read(buf, 0, limit, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 设置面板要的全部状态：文件里的值、生效值、每一项的来源、路径。 */
function settingsPayload() {
  const saved = readSettings(MINI_DIR);
  const eff = limits(MINI_DIR);
  return {
    ok: true,
    settings: saved,
    effective: eff,
    sources: eff.sources || {},
    defaults: DEFAULTS,
    approval: readApproval(MINI_DIR),
    vision: { effective: visionModel(MINI_DIR) },
    paths: {
      cwd,
      workspace: path.join(cwd, 'workspace'),
      notebook: path.join(cwd, 'notebook'),
      memory: path.join(cwd, 'memory'),
      mini: MINI_DIR,
    },
    server: { port: PORT, host: HOST, token: Boolean(TOKEN) },
  };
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
  const first = focusedAgent();
  res.write('data: ' + JSON.stringify({ type: 'state', state: first ? await state(first) : null }) + '\n\n');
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

    if (p === '/api/state') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      return json(res, await state(a));
    }

    if (p === '/api/history') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      return json(res, { rounds: history(a, Number(url.searchParams.get('limit')) || 30) });
    }

    if (p === '/api/sessions') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      const list = await a.listSessions();
      return json(res, {
        // running / queued 是给界面画「哪些会话正在跑」用的，多会话下这才是列表里最要紧的信息
        list: list.map((s) => ({ ...s, running: runs.has(s.id), queued: queueOf(s.id).length })),
        current: a.session.id,
      });
    }

    if (p === '/api/models') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      return json(res, { current: a.config.model, list: listModels(a.config.model, MINI_DIR) });
    }

    if (req.method === 'GET' && p === '/api/provider') return json(res, { ok: true, info: providerInfo() });
    if (req.method === 'GET' && p === '/api/pricing') {
      return json(res, { model: config.model, price: readPricing(MINI_DIR)[config.model] || null });
    }

    if (req.method === 'POST' && p === '/api/pricing') {
      const body = await readJson(req);
      const a = await takeAgent(res, askedSession(url, body));
      if (!a) return;
      const model = String(body.model || config.model);
      const price = body.price == null
        ? null
        : { in: body.price.in, cached: body.price.cached, out: body.price.out };
      const saved = savePricing(MINI_DIR, model, price);
      if (!saved.ok) return json(res, { ok: false, error: saved.reason }, 400);
      const usage = a.usage();
      // 单价一改，界面上的花费马上按新价重算
      emit({ type: 'usage', session: a.session.id, usage });
      return json(res, { ok: true, model, price: saved.price, usage });
    }

    if (req.method === 'POST' && p === '/api/approval') {
      const body = await readJson(req);
      const a = await takeAgent(res, askedSession(url, body));
      if (!a) return;
      const r = a.setApproval(String(body.mode || ''));
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      return json(res, { ok: true, mode: r.mode, state: await state(a) });
    }

    if (req.method === 'POST' && p === '/api/approve') {
      const body = await readJson(req);
      const a = await takeAgent(res, askedSession(url, body));
      if (!a) return;
      // 缺省必须是否决：请求体缺字段时按批准处理，会放行高风险工具调用
      const r = a.answerApproval(String(body.id || ''), body.ok === true);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      return json(res, { ok: true, pending: a.pendingApprovals() });
    }

    if (req.method === 'POST' && p === '/api/upload') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      const raw = safeName(url.searchParams.get('name'));
      if (!raw) return json(res, { ok: false, error: '文件名无效' }, 400);
      const buf = await readBody(req, MAX_UPLOAD, '文件');
      await fs.mkdir(a.workDir, { recursive: true });
      const name = await uniqueName(a.workDir, raw);
      await fs.writeFile(path.join(a.workDir, name), buf);
      return json(res, { ok: true, name, size: buf.length, dir: a.workDir });
    }

    if (req.method === 'POST' && p === '/api/run') {
      const body = await readJson(req);
      const sid = askedSession(url, body);
      const a = await takeAgent(res, sid);
      if (!a) return;
      const text = String(body.text || '').trim();
      if (!text) return json(res, { ok: false, error: '内容为空' }, 400);
      const target = a.session.id;
      const q = queueOf(target);
      q.push(text);
      const queued = runs.has(target);
      emit({ type: 'queued', session: target, text, queued, ahead: q.length });
      pump(target);
      return json(res, { ok: true, session: target, queued, ahead: q.length });
    }

    if (req.method === 'POST' && p === '/api/abort') {
      const body = await readJson(req);
      const sid = askedSession(url, body);
      const run = runs.get(sid);
      if (run) run.controller.abort();
      return json(res, { ok: Boolean(run) });
    }

    if (req.method === 'POST' && p === '/api/new') {
      // 新建会话就是另起一个 Agent：老会话的实例留在表里，随时能切回去接着干
      const body = await readJson(req);
      const picked = await pickWorkDir(body.workDir);
      if (!picked.ok) return json(res, { ok: false, error: picked.error }, 400);
      const a = newAgent();
      await a.startNew(picked.dir);
      wire(a);
      agents.set(a.session.id, a);
      focused = a.session.id;
      const st = await state(a);
      emit({ type: 'session', session: focused, state: st });
      return json(res, { ok: true, state: st });
    }

    if (req.method === 'POST' && p === '/api/resume') {
      const body = await readJson(req);
      const a = await takeAgent(res, String(body.id || ''));
      if (!a) return;
      focused = a.session.id;
      // 切过去就等于「我在看它」，下次启动恢复到这个会话
      await a.session.markCurrent();
      const st = await state(a);
      emit({ type: 'session', session: focused, state: st });
      return json(res, { ok: true, state: st });
    }

    if (req.method === 'POST' && p === '/api/model') {
      const body = await readJson(req);
      const a = await takeAgent(res, askedSession(url, body));
      if (!a) return;
      if (runs.has(a.session.id)) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const r = await a.setModel(body.model);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      const st = await state(a);
      emit({ type: 'model', session: a.session.id, model: r.model, state: st });
      return json(res, { ok: true, state: st });
    }

    if (req.method === 'POST' && p === '/api/rename') {
      const body = await readJson(req);
      const target = String(body.id || askedSession(url, body));
      const a = await takeAgent(res, target);
      if (!a) return;
      const r = await a.renameSession(target, body.title);
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      const st = await state(a);
      emit({ type: 'sessions', session: target, state: st, renamed: target, title: r.title });
      return json(res, { ok: true, state: st, title: r.title });
    }

    if (req.method === 'POST' && p === '/api/delete') {
      const body = await readJson(req);
      const target = String(body.id || '');
      if (runs.has(target)) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
      const a = await takeAgent(res, target);
      if (!a) return;
      // wasCurrent 是给界面用的「删的是我正在看的那个吗」：按这次请求盯着的会话判断，
      // 不能按 focused 算，否则在 A 界面里删 B 会把 A 的屏幕也清掉
      const wasCurrent = target === askedSession(url, body);
      // 只删文件、拆掉表项：Agent 实例的会话由自己管，不能让别人的实例改指向
      const removed = await a.session.remove(target);
      if (!removed) return json(res, { ok: false, error: '没有这个会话：' + target }, 400);
      const dead = agents.get(target);
      if (dead) agents.delete(target);
      queues.delete(target);
      let st;
      if (focused === target) {
        // 删的正是界面盯着的那个：先退回列表里最近的那个会话，
        // 一个都不剩才另开新的。否则删一个又冒一个，数量看着没变。
        let next = null;
        const rest = (await a.session.list()).filter((s) => s.id !== target);
        if (rest.length) {
          try {
            next = await agentOf(rest[0].id);
          } catch {
            next = null; // 那个会话读不出来，就当没有，落到下面新建
          }
        }
        if (next) {
          focused = next.session.id;
          st = await state(next);
        } else {
          const fresh = newAgent();
          await fresh.startNew();
          wire(fresh);
          agents.set(fresh.session.id, fresh);
          focused = fresh.session.id;
          st = await state(fresh);
        }
      } else {
        st = await state(a);
      }
      emit({ type: 'sessions', session: focused, state: st, removed: target, wasCurrent });
      return json(res, { ok: true, state: st, wasCurrent });
    }

    if (req.method === 'POST' && p === '/api/provider') {
      // 服务地址和密钥是所有会话共用的：有一条 run 在跑就不换，换了正在跑的那条会静默换源
      if (runs.size) return json(res, { ok: false, error: '有会话正在运行，先中断' }, 409);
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
      const a = focusedAgent();
      const st = a ? await state(a) : null;
      emit({ type: 'provider', session: focused, info: providerInfo(), state: st });
      return json(res, { ok: true, info: providerInfo(), state: st });
    }

    // ── 设置 ────────────────────────────────────────────────────
    if (p === '/api/settings' && req.method === 'GET') {
      return json(res, settingsPayload());
    }

    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readJson(req);
      const r = saveSettings(MINI_DIR, body || {});
      if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
      // 运行参数立刻落到每个会话的实例上：下一轮就用新值，不用重启进程
      for (const a of agents.values()) a.applySettings();
      emit({ type: 'settings', session: focused, settings: r.settings, effective: limits(MINI_DIR) });
      return json(res, settingsPayload());
    }

    // 文件夹选择器：只列子目录，给「新建会话」挑工作目录用
    if (p === '/api/browse' && req.method === 'GET') {
      const r = await listDirs(url.searchParams.get('path'));
      if (!r.ok) return json(res, r, 400);
      return json(res, r);
    }

    // 会话产物目录：列这个会话工作目录下的文件
    if (p === '/api/files' && req.method === 'GET') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      const r = await listFiles(a.workDir, url.searchParams.get('path') || '');
      if (!r.ok) return json(res, { ...r, workDir: a.workDir }, 400);
      return json(res, { ...r, workDir: a.workDir });
    }

    // 单个文件：默认回文本预览，raw=1 回原始字节（图片、下载）
    if (p === '/api/file' && req.method === 'GET') {
      const a = await takeAgent(res, askedSession(url));
      if (!a) return;
      const rel = url.searchParams.get('path') || '';
      const target = resolveInside(a.workDir, rel);
      if (!target) return json(res, { ok: false, error: '路径越界' }, 400);
      const st = await fs.stat(target).catch(() => null);
      if (!st || !st.isFile()) return json(res, { ok: false, error: '没有这个文件' }, 404);
      const ext = path.extname(target).toLowerCase();
      if (url.searchParams.get('raw') === '1') {
        const buf = await fs.readFile(target);
        const ascii = path.basename(target).replace(/[^\w.\-]/g, '_');
        res.writeHead(200, {
          'Content-Type': RAW_MIME[ext] || 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          'Content-Disposition':
            (url.searchParams.get('dl') === '1' ? 'attachment' : 'inline') +
            '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(path.basename(target)),
        });
        return res.end(buf);
      }
      // 预览只读开头 200 KB；二进制只回结论，不回内容
      const LIMIT = 200 * 1024;
      const head = st.size > LIMIT ? await readHead(target, LIMIT) : await fs.readFile(target);
      const binary = head.includes(0);
      return json(res, {
        ok: true,
        name: path.basename(target),
        path: rel,
        size: st.size,
        mtime: st.mtime.toISOString(),
        binary,
        truncated: st.size > LIMIT,
        text: binary ? '' : decodeBuffer(head, { trimTail: true }).text, // 预览按实际编码解：GBK 文件不要显示成乱码
      });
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

// 启动：把上次的会话打开成第一个 Agent，它就是界面默认盯着的那个
const first = newAgent();
await first.init();
wire(first);
agents.set(first.session.id, first);
focused = first.session.id;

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
  console.log('  会话    ' + first.session.id + (first.session.title() ? ' · ' + first.session.title() : ''));
  console.log('  模型    ' + config.model);
  console.log('');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const run of runs.values()) run.controller.abort();
    server.close();
    process.exit(0);
  });
}
