#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from './agent.js';
import {
  loadConfig,
  catalog,
  listRemoteModels,
  saveProvider,
  deleteProvider,
  saveModelEntry,
  deleteModelEntry,
  addModels,
  readApproval,
  readSettings,
  saveSettings,
  limits,
  DEFAULTS,
  runSetup,
  IS_WIN,
} from './config.js';
import { visionModel } from './tools.js';
import { exists, resolveInside, decodeBuffer, briefOf } from './util.js';

// ── http ──
export const MAX_BODY = 1 << 20;
export const MAX_UPLOAD = 64 << 20;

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

export function json(res, data, code) {
  const body = JSON.stringify(data);
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** Write an error response without throwing when the socket is already gone. */
export function respondError(res, err, code = 500) {
  if (res.writableEnded || res.destroyed) return;
  try {
    json(res, { ok: false, error: err?.message || String(err) }, code);
  } catch {
    /* The connection was closed while handling the request. */
  }
}

/** Read raw bytes; abort when the limit is exceeded. */
export function readBody(req, limit, what) {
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

export async function readJson(req) {
  const buf = await readBody(req, MAX_BODY, '请求体');
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

/** Keep only the file name; strip paths and characters invalid on Windows. */
export function safeName(raw) {
  const base = String(raw || '').split(/[\\/]/).pop();
  const clean = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  if (!clean || clean === '.' || clean === '..') return '';
  return clean.slice(0, 120);
}

/** Add a numeric suffix when the name already exists. */
export async function uniqueName(dir, name) {
  if (!(await exists(path.join(dir, name)))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i <= 200; i++) {
    const candidate = stem + '-' + i + ext;
    if (!(await exists(path.join(dir, candidate)))) return candidate;
  }
  return Date.now() + '-' + name;
}

/** New-session work directory: absolute, created when missing. */
export async function pickWorkDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, dir: '' };
  if (!path.isAbsolute(s)) {
    return { ok: false, error: '工作目录要给绝对路径，例如 ' + (IS_WIN ? 'E:\\某个项目' : '/home/你的名字/项目') };
  }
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

/** Folder picker: list child directories only. */
export async function listDirs(raw, cwd) {
  const dir = path.resolve(String(raw || '').trim() || cwd);
  const st = await fs.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) return { ok: false, error: '没有这个文件夹：' + dir };
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = ents
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return { ok: true, path: dir, parent: path.dirname(dir), dirs, cwd, home: os.homedir(), sep: path.sep };
}

/** File list for a session work directory; directories first. */
export async function listFiles(root, rel) {
  const target = resolveInside(root, rel, { allowSelf: true });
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

/** Read only the leading bytes of a file. */
export async function readHead(file, limit) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(limit);
    const { bytesRead } = await fh.read(buf, 0, limit, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  return s.length <= 10 ? '••••' : s.slice(0, 4) + '••••' + s.slice(-4);
}

/** Provider and model registry with keys masked for the browser. */
export function catalogPayload(miniDir) {
  const reg = catalog(miniDir);
  return {
    current: reg.current,
    providers: reg.providers.map((p) => ({
      id: p.id,
      name: p.name,
      baseURL: p.baseURL,
      key: maskKey(p.apiKey),
      hasKey: Boolean(p.apiKey),
      models: p.models.map((m) => ({
        name: m.name,
        context: m.context,
        output: m.output,
        toolCall: m.toolCall,
        vision: m.vision !== false,
        price: m.price,
      })),
    })),
  };
}

/** Fill in the stored key when the form left it blank. */
function endpointOf(miniDir, body) {
  const id = String(body?.id || '');
  const saved = id ? catalog(miniDir).providers.find((p) => p.id === id) : null;
  const typed = body && Object.prototype.hasOwnProperty.call(body, 'apiKey') && body.apiKey !== '';
  return {
    baseURL: String(body?.baseURL || saved?.baseURL || '').replace(/\/+$/, ''),
    apiKey: typed ? String(body.apiKey) : saved?.apiKey || '',
  };
}

export function settingsPayload({ miniDir, cwd, port, host, token }) {
  const saved = readSettings(miniDir);
  const eff = limits(miniDir);
  return {
    ok: true,
    settings: saved,
    effective: eff,
    sources: eff.sources || {},
    defaults: DEFAULTS,
    approval: readApproval(miniDir),
    vision: { effective: visionModel(miniDir) },
    paths: {
      cwd,
      workspace: path.join(cwd, 'workspace'),
      notebook: path.join(cwd, 'notebook'),
      memory: path.join(cwd, 'memory'),
      mini: miniDir,
    },
    server: { port, host, token: Boolean(token) },
  };
}

/** Serve the single-file web UI. */
export async function serveUi(res, here) {
  try {
    const html = await fs.readFile(path.join(here, 'ui.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('读不到 ui.html：' + err.message);
  }
}

/** File preview response for GET /api/file without raw=1. */
export async function filePreview(res, target, rel) {
  const st = await fs.stat(target).catch(() => null);
  if (!st || !st.isFile()) return json(res, { ok: false, error: '没有这个文件' }, 404);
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
    text: binary ? '' : decodeBuffer(head, { trimTail: true }).text,
  });
}

/** Raw file response for GET /api/file?raw=1. */
export async function fileRaw(res, target, { download = false } = {}) {
  const st = await fs.stat(target).catch(() => null);
  if (!st || !st.isFile()) return json(res, { ok: false, error: '没有这个文件' }, 404);
  const buf = await fs.readFile(target);
  const ext = path.extname(target).toLowerCase();
  const ascii = path.basename(target).replace(/[^\w.\-]/g, '_');
  res.writeHead(200, {
    'Content-Type': RAW_MIME[ext] || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Content-Disposition':
      (download ? 'attachment' : 'inline') +
      '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(path.basename(target)),
  });
  return res.end(buf);
}

// ── state ──
function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + '\n…（省略 ' + (s.length - max) + ' 字）' : s;
}

export class ServerState {
  constructor({ config, cwd, miniDir, newAgent }) {
    this.config = config;
    this.cwd = cwd;
    this.miniDir = miniDir;
    this.newAgent = newAgent;
    this.clients = new Set();
    this.agents = new Map();
    this.runs = new Map();
    this.queues = new Map();
    this.loading = new Map();
    this.focused = null;
    this.seq = 0;
  }

  focusedAgent() {
    return this.focused ? this.agents.get(this.focused) || null : null;
  }

  /** Get (or lazily open) the Agent for a session id. */
  async agentOf(id) {
    const sid = String(id || this.focused || '');
    if (!sid) return null;
    if (this.agents.has(sid)) return this.agents.get(sid);
    if (this.loading.has(sid)) return this.loading.get(sid);
    const job = (async () => {
      const a = this.newAgent();
      await a.openSession(sid);
      return this.register(a);
    })();
    this.loading.set(sid, job);
    try {
      return await job;
    } finally {
      this.loading.delete(sid);
    }
  }

  /** Resolve an Agent or finish the response with 404. */
  async takeAgent(res, id) {
    try {
      const a = await this.agentOf(id);
      if (a) return a;
    } catch {
      /* Missing or invalid session ids fall through to the 404. */
    }
    json(res, { ok: false, error: '没有这个会话：' + String(id || '') }, 404);
    return null;
  }

  /** Which session a request targets: body.session > ?session= > focused. */
  askedSession(url, body) {
    return String((body && body.session) || url.searchParams.get('session') || this.focused || '');
  }

  queueOf(sid) {
    let q = this.queues.get(sid);
    if (!q) {
      q = [];
      this.queues.set(sid, q);
    }
    return q;
  }

  emit(obj) {
    const line = 'data: ' + JSON.stringify(obj) + '\n\n';
    for (const res of this.clients) {
      try {
        res.write(line);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  /** Attach an Agent's events to the SSE stream. */
  wire(a) {
    const sid = a.session.id;
    const rid = () => (this.runs.get(sid) || {}).id ?? null;
    a.on('thinking', () => this.emit({ type: 'thinking', session: sid, run: rid() }));
    a.on('delta', ({ type, delta }) => this.emit({ type: 'delta', session: sid, run: rid(), kind: type, delta }));
    a.on('reply', ({ message, hasTools }) =>
      this.emit({
        type: 'reply',
        session: sid,
        run: rid(),
        content: String(message?.content || ''),
        tools: (message?.tool_calls || []).map((c) => c.function?.name || '?'),
        hasTools: Boolean(hasTools),
      })
    );
    a.on('tool', ({ name, args }) => this.emit({ type: 'tool', session: sid, run: rid(), name, brief: briefOf(args) }));
    a.on('tool_result', ({ name, result }) =>
      this.emit({
        type: 'tool-result',
        session: sid,
        run: rid(),
        name,
        ok: Boolean(result?.ok),
        meta: String(result?.meta || ''),
        text: clip(result?.text, 6000),
      })
    );
    a.on('notice', (message) => this.emit({ type: 'notice', session: sid, message: String(message) }));
    a.on('usage', (usage) => this.emit({ type: 'usage', session: sid, run: rid(), usage }));
    a.on('approve', (info) =>
      this.emit({
        type: 'approve',
        session: sid,
        run: rid(),
        id: info.id,
        name: info.name,
        detail: String(info.args?.command ?? info.args?.path ?? info.args?.name ?? '').slice(0, 800),
      })
    );
    a.on('approval-mode', (mode) => this.emit({ type: 'approval-mode', session: sid, mode }));
    a.on('end', ({ done, summary, limited, auto, memory }) =>
      this.emit({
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
    a.on('aborted', () => this.emit({ type: 'aborted', session: sid, run: rid() }));
    a.on('error', (err) => this.emit({ type: 'error', session: sid, run: rid(), message: err?.message || String(err) }));
  }

  register(a) {
    this.wire(a);
    this.agents.set(a.session.id, a);
    return a;
  }

  add(a, { focus = false } = {}) {
    this.register(a);
    if (focus) this.focused = a.session.id;
    return a;
  }

  roundCount(a) {
    let n = 0;
    for (const ev of a.session.events) if (ev.type === 'user') n++;
    return n;
  }

  async state(a) {
    const sid = a.session.id;
    return {
      session: { id: sid, title: a.session.title(), rounds: this.roundCount(a) },
      model: a.config.model,
      provider: a.config.providerId || '',
      providerName: a.config.providerName || '',
      cwd: this.cwd,
      day: a.day,
      dir: a.workDir,
      dirKind: a.session.meta?.workDir ? 'custom' : 'default',
      running: this.runs.has(sid),
      queued: this.queueOf(sid).length,
      usage: a.usage(),
      approval: a.approvalMode,
      pending: a.pendingApprovals(),
    };
  }

  /** Session events grouped into rounds, ready for rendering. */
  history(a, limit) {
    const names = new Map();
    const rounds = [];
    for (const ev of a.session.events) {
      if (ev.type === 'user' || rounds.length === 0) rounds.push([]);
      rounds[rounds.length - 1].push(ev);
    }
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
          if (ev.type === 'user') {
            return {
              kind: 'user',
              text: String(ev.content ?? ''),
              images: Array.isArray(ev.images) ? ev.images.map((i) => ({ name: i.name })) : [],
            };
          }
          if (ev.type === 'assistant') {
            const calls = ev.message?.tool_calls || [];
            for (const c of calls) names.set(c.id, c.function?.name || '?');
            const text = String(ev.message?.content ?? '');
            const think = ev.reasoning ? clip(String(ev.reasoning), 4000) : '';
            const items = [];
            if (think) items.push({ kind: 'reasoning', text: think });
            if (text) items.push({ kind: 'assistant', text });
            return items;
          }
          if (ev.type === 'tool') {
            return { kind: 'tool', name: names.get(ev.tool_call_id) || '工具', text: clip(ev.content, 1200) };
          }
          if (ev.type === 'goal_done') return { kind: ev.partial ? 'partial' : 'done', text: String(ev.summary ?? '') };
          if (ev.type === 'summary') return { kind: 'notice', text: '（更早的对话已压缩成摘要）' };
          if (ev.type === 'model') return { kind: 'notice', text: '已切换到模型 ' + String(ev.model ?? '') };
          return null;
        })
        .filter(Boolean)
    );
  }

  /** One run and one queue per session; sessions do not block each other. */
  pump(sid) {
    const a = this.agents.get(sid);
    if (!a || this.runs.has(sid)) return;
    const q = this.queueOf(sid);
    const job = q.shift();
    if (!job) return;
    const id = ++this.seq;
    const controller = new AbortController();
    this.runs.set(sid, { id, controller, job });
    this.emit({ type: 'run-start', session: sid, id, text: job.text, images: job.images || [] });
    a.run(job.text, { signal: controller.signal, images: job.images })
      .catch((err) => this.emit({ type: 'error', session: sid, run: id, message: err?.message || String(err) }))
      .finally(async () => {
        this.runs.delete(sid);
        this.emit({ type: 'run-end', session: sid, id, state: await this.state(a) });
        this.pump(sid);
      });
  }

  async openEvents(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    this.clients.add(res);
    const first = this.focusedAgent();
    res.write('data: ' + JSON.stringify({ type: 'state', state: first ? await this.state(first) : null }) + '\n\n');
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* The connection is gone. */
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      this.clients.delete(res);
    });
  }
}

/** True when a session matching the predicate is currently running. */
function runningWith(state, match) {
  for (const sid of state.runs.keys()) {
    const a = state.agents.get(sid);
    if (a && match(a)) return true;
  }
  return false;
}

/** After registry edits, reload the shared config and move sessions whose model vanished. */
function resyncAgents(state, config, miniDir) {
  try {
    Object.assign(config, loadConfig({ miniDir }));
  } catch {
    /* Nothing usable is left; open sessions keep their last good config. */
  }
  const reg = catalog(miniDir);
  const cur = reg.current;
  for (const a of state.agents.values()) {
    if (a.config.source !== 'env') {
      const own = reg.providers.find((p) => p.id === a.config.providerId);
      const missing = !own || !own.models.some((m) => m.name === a.config.model);
      const p = cur && reg.providers.find((x) => x.id === cur.provider);
      const m = p && p.models.find((x) => x.name === cur.model);
      if (missing && m) {
        a.config.model = m.name;
        a.config.providerId = p.id;
        a.config.providerName = p.name;
        a.config.baseURL = p.baseURL;
        a.config.apiKey = p.apiKey;
      }
    }
    a.applySettings();
  }
}

// ── routes ──
export function createRouter({ config, state, miniDir, cwd, port, host, token, here }) {
  return async function handler(req, res) {
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    try {
      if (token && url.searchParams.get('token') !== token) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('unauthorized：请求要带 ?token=');
      }
      const p = url.pathname;

      if (p === '/api/events') return state.openEvents(req, res);

      if (p === '/api/state') {
        const a = await state.takeAgent(res, state.askedSession(url));
        if (!a) return;
        return json(res, await state.state(a));
      }

      if (p === '/api/history') {
        const a = await state.takeAgent(res, state.askedSession(url));
        if (!a) return;
        return json(res, { rounds: state.history(a, Number(url.searchParams.get('limit')) || 30) });
      }

      if (p === '/api/sessions') {
        const a = await state.takeAgent(res, state.askedSession(url));
        if (!a) return;
        const list = await a.listSessions();
        return json(res, {
          list: list.map((s) => ({ ...s, running: state.runs.has(s.id), queued: state.queueOf(s.id).length })),
          current: a.session.id,
        });
      }

      if (p === '/api/catalog') {
        return json(res, { ok: true, catalog: catalogPayload(miniDir) });
      }

      if (req.method === 'POST' && p === '/api/providers') {
        const body = await readJson(req);
        const r = saveProvider(miniDir, body);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        for (const a of state.agents.values()) {
          if (a.config.providerId !== r.provider.id) continue;
          a.config.baseURL = r.provider.baseURL;
          a.config.apiKey = r.provider.apiKey;
          a.config.providerName = r.provider.name;
        }
        if (config.providerId === r.provider.id) {
          config.baseURL = r.provider.baseURL;
          config.apiKey = r.provider.apiKey;
          config.providerName = r.provider.name;
        }
        return json(res, { ok: true, provider: r.provider, catalog: catalogPayload(miniDir) });
      }

      if (req.method === 'POST' && p === '/api/providers/delete') {
        const body = await readJson(req);
        const id = String(body.id || '');
        if (runningWith(state, (a) => a.config.providerId === id)) {
          return json(res, { ok: false, error: '有会话正在运行，先中断' }, 409);
        }
        const r = deleteProvider(miniDir, id);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        resyncAgents(state, config, miniDir);
        return json(res, { ok: true, catalog: catalogPayload(miniDir) });
      }

      if (req.method === 'POST' && p === '/api/providers/models') {
        const body = await readJson(req);
        const r = saveModelEntry(miniDir, String(body.provider || ''), body.model || {});
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        resyncAgents(state, config, miniDir);
        const a = state.focusedAgent();
        if (a) state.emit({ type: 'usage', session: a.session.id, usage: a.usage() });
        return json(res, { ok: true, catalog: catalogPayload(miniDir), usage: a ? a.usage() : null });
      }

      if (req.method === 'POST' && p === '/api/providers/models/delete') {
        const body = await readJson(req);
        const providerId = String(body.provider || '');
        const name = String(body.model || '');
        if (runningWith(state, (a) => a.config.providerId === providerId && a.config.model === name)) {
          return json(res, { ok: false, error: '有会话正在运行，先中断' }, 409);
        }
        const r = deleteModelEntry(miniDir, providerId, name);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        resyncAgents(state, config, miniDir);
        return json(res, { ok: true, catalog: catalogPayload(miniDir) });
      }

      if (req.method === 'POST' && p === '/api/providers/test') {
        const body = await readJson(req);
        try {
          const { baseURL, apiKey } = endpointOf(miniDir, body);
          if (!baseURL) return json(res, { ok: false, error: '先填服务地址' }, 400);
          const r = await listRemoteModels(baseURL, apiKey);
          return json(res, { ok: true, count: r.names.length, ms: r.ms });
        } catch (err) {
          return json(res, { ok: false, error: err?.message || String(err) }, 400);
        }
      }

      if (req.method === 'POST' && p === '/api/providers/fetch') {
        const body = await readJson(req);
        try {
          const { baseURL, apiKey } = endpointOf(miniDir, body);
          if (!baseURL) return json(res, { ok: false, error: '先填服务地址' }, 400);
          const r = await listRemoteModels(baseURL, apiKey);
          const id = String(body.id || '');
          const saved = id ? catalog(miniDir).providers.find((p) => p.id === id) : null;
          const have = new Set((saved?.models || []).map((m) => m.name));
          return json(res, {
            ok: true,
            ms: r.ms,
            models: r.names.map((name) => ({ name, have: have.has(name) })),
          });
        } catch (err) {
          return json(res, { ok: false, error: err?.message || String(err) }, 400);
        }
      }

      if (req.method === 'POST' && p === '/api/providers/models/add') {
        const body = await readJson(req);
        const r = addModels(miniDir, String(body.provider || ''), body.names);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        resyncAgents(state, config, miniDir);
        return json(res, { ok: true, added: r.added, total: r.total, catalog: catalogPayload(miniDir) });
      }

      if (req.method === 'POST' && p === '/api/approval') {
        const body = await readJson(req);
        const a = await state.takeAgent(res, state.askedSession(url, body));
        if (!a) return;
        const r = a.setApproval(String(body.mode || ''));
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        return json(res, { ok: true, mode: r.mode, state: await state.state(a) });
      }

      if (req.method === 'POST' && p === '/api/approve') {
        const body = await readJson(req);
        const a = await state.takeAgent(res, state.askedSession(url, body));
        if (!a) return;
        /* Missing ok must deny; treating it as approval would run risky tools. */
        const r = a.answerApproval(String(body.id || ''), body.ok === true);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        return json(res, { ok: true, pending: a.pendingApprovals() });
      }

      if (req.method === 'POST' && p === '/api/upload') {
        const a = await state.takeAgent(res, state.askedSession(url));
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
        const sid = state.askedSession(url, body);
        const a = await state.takeAgent(res, sid);
        if (!a) return;
        const text = String(body.text || '').trim();
        const images = [];
        for (const raw of Array.isArray(body.images) ? body.images : []) {
          const name = safeName(String(raw || ''));
          const mime = RAW_MIME[path.extname(name).toLowerCase()] || '';
          if (!name || !mime.startsWith('image/')) continue;
          const target = resolveInside(a.workDir, name);
          if (target && (await exists(target))) images.push({ name });
        }
        if (!text && !images.length) return json(res, { ok: false, error: '内容为空' }, 400);
        const target = a.session.id;
        const q = state.queueOf(target);
        q.push({ text, images });
        const queued = state.runs.has(target);
        state.emit({ type: 'queued', session: target, text, images, queued, ahead: q.length });
        state.pump(target);
        return json(res, { ok: true, session: target, queued, ahead: q.length });
      }

      if (req.method === 'POST' && p === '/api/abort') {
        const body = await readJson(req);
        const sid = state.askedSession(url, body);
        const run = state.runs.get(sid);
        if (run) run.controller.abort();
        return json(res, { ok: Boolean(run) });
      }

      if (req.method === 'POST' && p === '/api/new') {
        const body = await readJson(req);
        const picked = await pickWorkDir(body.workDir);
        if (!picked.ok) return json(res, { ok: false, error: picked.error }, 400);
        const a = state.newAgent();
        await a.startNew(picked.dir);
        state.add(a, { focus: true });
        const st = await state.state(a);
        state.emit({ type: 'session', session: state.focused, state: st });
        return json(res, { ok: true, state: st });
      }

      if (req.method === 'POST' && p === '/api/resume') {
        const body = await readJson(req);
        const a = await state.takeAgent(res, String(body.id || ''));
        if (!a) return;
        state.focused = a.session.id;
        await a.session.markCurrent();
        const st = await state.state(a);
        state.emit({ type: 'session', session: state.focused, state: st });
        return json(res, { ok: true, state: st });
      }

      if (req.method === 'POST' && p === '/api/model') {
        const body = await readJson(req);
        const a = await state.takeAgent(res, state.askedSession(url, body));
        if (!a) return;
        if (state.runs.has(a.session.id)) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
        const r = await a.setModel(body.model, body.provider);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        config.model = a.config.model;
        config.providerId = a.config.providerId;
        config.providerName = a.config.providerName;
        if (a.config.source !== 'env') {
          config.baseURL = a.config.baseURL;
          config.apiKey = a.config.apiKey;
        }
        const st = await state.state(a);
        state.emit({ type: 'model', session: a.session.id, model: r.model, state: st });
        return json(res, { ok: true, state: st });
      }

      if (req.method === 'POST' && p === '/api/rename') {
        const body = await readJson(req);
        const target = String(body.id || state.askedSession(url, body));
        const a = await state.takeAgent(res, target);
        if (!a) return;
        const r = await a.renameSession(target, body.title);
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        const st = await state.state(a);
        state.emit({ type: 'sessions', session: target, state: st, renamed: target, title: r.title });
        return json(res, { ok: true, state: st, title: r.title });
      }

      if (req.method === 'POST' && p === '/api/delete') {
        const body = await readJson(req);
        const target = String(body.id || '');
        if (state.runs.has(target)) return json(res, { ok: false, error: '正在运行，先中断' }, 409);
        const a = await state.takeAgent(res, target);
        if (!a) return;
        const wasCurrent = target === state.askedSession(url, body);
        const removed = await a.session.remove(target);
        if (!removed) return json(res, { ok: false, error: '没有这个会话：' + target }, 400);
        state.agents.delete(target);
        state.queues.delete(target);
        let st;
        if (state.focused === target) {
          /* Prefer the most recent remaining session; only create one if none exist. */
          let next = null;
          const rest = (await a.session.list()).filter((s) => s.id !== target);
          if (rest.length) {
            try {
              next = await state.agentOf(rest[0].id);
            } catch {
              next = null;
            }
          }
          if (next) {
            state.focused = next.session.id;
            st = await state.state(next);
          } else {
            const fresh = state.newAgent();
            await fresh.startNew();
            state.add(fresh, { focus: true });
            st = await state.state(fresh);
          }
        } else {
          st = await state.state(a);
        }
        state.emit({ type: 'sessions', session: state.focused, state: st, removed: target, wasCurrent });
        return json(res, { ok: true, state: st, wasCurrent });
      }

      if (p === '/api/settings' && req.method === 'GET') {
        return json(res, settingsPayload({ miniDir, cwd, port, host, token }));
      }

      if (p === '/api/settings' && req.method === 'POST') {
        const body = await readJson(req);
        const r = saveSettings(miniDir, body || {});
        if (!r.ok) return json(res, { ok: false, error: r.reason }, 400);
        for (const a of state.agents.values()) a.applySettings();
        state.emit({ type: 'settings', session: state.focused, settings: r.settings, effective: limits(miniDir) });
        return json(res, settingsPayload({ miniDir, cwd, port, host, token }));
      }

      if (p === '/api/browse' && req.method === 'GET') {
        const r = await listDirs(url.searchParams.get('path'), cwd);
        if (!r.ok) return json(res, r, 400);
        return json(res, r);
      }

      if (p === '/api/files' && req.method === 'GET') {
        const a = await state.takeAgent(res, state.askedSession(url));
        if (!a) return;
        const r = await listFiles(a.workDir, url.searchParams.get('path') || '');
        if (!r.ok) return json(res, { ...r, workDir: a.workDir }, 400);
        return json(res, { ...r, workDir: a.workDir });
      }

      if (p === '/api/file' && req.method === 'GET') {
        const a = await state.takeAgent(res, state.askedSession(url));
        if (!a) return;
        const rel = url.searchParams.get('path') || '';
        const target = resolveInside(a.workDir, rel, { allowSelf: true });
        if (!target) return json(res, { ok: false, error: '路径越界' }, 400);
        if (url.searchParams.get('raw') === '1') {
          return fileRaw(res, target, { download: url.searchParams.get('dl') === '1' });
        }
        return filePreview(res, target, rel);
      }

      if (p === '/' || p === '/index.html') return serveUi(res, here);

      if (p === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (err) {
      respondError(res, err);
    }
  };
}

// ── index ──
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MINI_PORT) || 8787;
const HOST = process.env.MINI_HOST || '127.0.0.1';
const TOKEN = String(process.env.MINI_TOKEN || '');

const cwd = process.cwd();
const MINI_DIR = path.join(cwd, '.mini');

/* Ask for model settings before starting so the UI never runs without a model. */
const setup = await runSetup({ miniDir: MINI_DIR });
if (!setup.ok) process.exit(1);

let config;
try {
  config = loadConfig({ miniDir: MINI_DIR });
} catch (err) {
  console.error('\n' + err.message + '\n');
  process.exit(1);
}

function newAgent() {
  return new Agent({
    config: { ...config },
    cwd,
    workspaceDir: path.join(cwd, 'workspace'),
    notebookDir: path.join(cwd, 'notebook'),
    memoryDir: path.join(cwd, 'memory'),
    miniDir: MINI_DIR,
  });
}

const state = new ServerState({ config, cwd, miniDir: MINI_DIR, newAgent });

const first = newAgent();
await first.init();
state.add(first, { focus: true });

const server = http.createServer(
  createRouter({ config, state, miniDir: MINI_DIR, cwd, port: PORT, host: HOST, token: TOKEN, here: HERE })
);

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
    console.error('\n端口 ' + PORT + ' 已被占用，换一个：MINI_PORT=8788 node src/server.js\n');
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const here = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  const suffix = TOKEN ? '/?token=' + encodeURIComponent(TOKEN) : '/';
  console.log('');
  console.log('  bareloop · 网页界面');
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
    for (const run of state.runs.values()) run.controller.abort();
    server.close();
    process.exit(0);
  });
}
