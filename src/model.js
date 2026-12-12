import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, dayString } from './util.js';

// ── llm ──
const RETRY_DELAYS = [800, 2000, 4000];
const RETRY_STATUS = new Set([408, 409, 425, 426, 429, 500, 502, 503, 504]);

/** Normalize usage across providers (OpenAI cached tokens, DeepSeek hit/miss). */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0;
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0;
  const total = Number(raw.total_tokens ?? 0) || prompt + completion;
  const cachedRaw =
    raw.prompt_cache_hit_tokens ??
    raw.prompt_tokens_details?.cached_tokens ??
    raw.input_tokens_details?.cached_tokens ??
    raw.cached_tokens ??
    raw.cache_read_input_tokens;
  const cached = Number(cachedRaw) || 0;
  const missRaw = raw.prompt_cache_miss_tokens;
  const miss = missRaw != null ? Number(missRaw) || 0 : Math.max(0, prompt - cached);
  if (!prompt && !completion && !total) return null;
  return { prompt, completion, total, cached, miss, cacheKnown: cachedRaw != null };
}

function abortError() {
  const err = new Error('已中断');
  err.name = 'AbortError';
  return err;
}

/** Wait before a retry; abort immediately when the user cancels. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Send the request. Retries happen only before streaming starts, so a retry
 * never repeats a partially delivered answer. A mid-stream failure propagates.
 */
async function request({ config, body, signal, onRetry }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(config.baseURL + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      if (attempt >= RETRY_DELAYS.length) throw err;
      const delay = RETRY_DELAYS[attempt];
      onRetry?.({ attempt: attempt + 1, delay, reason: '网络错误：' + err.message });
      await pause(delay, signal);
      continue;
    }
    if (res.ok) return res;
    const detail = await res.text().catch(() => '');
    if (!RETRY_STATUS.has(res.status) || attempt >= RETRY_DELAYS.length) {
      throw new Error('模型请求失败 (' + res.status + ')：' + detail.slice(0, 500));
    }
    const delay = RETRY_DELAYS[attempt];
    onRetry?.({ attempt: attempt + 1, delay, reason: 'HTTP ' + res.status });
    await pause(delay, signal);
  }
}

export async function streamChat({ config, messages, tools, signal, onDelta, onRetry }) {
  /* include_usage: the final stream chunk usually carries usage and no choices. */
  const body = { model: config.model, messages, stream: true, stream_options: { include_usage: true } };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const startedAt = Date.now();
  let res;
  try {
    res = await request({ config, body, signal, onRetry });
  } catch (err) {
    /* Some gateways reject stream_options with 400; retry without it. */
    if (!/stream_options/i.test(String(err?.message || ''))) throw err;
    delete body.stream_options;
    res = await request({ config, body, signal, onRetry });
  }

  const ctype = res.headers.get('content-type') || '';
  let message;
  let usage = null;
  let firstAt = 0;
  if (ctype.includes('text/event-stream')) {
    const stream = await readEventStream(res.body, onDelta);
    message = stream.message;
    usage = stream.usage;
    firstAt = stream.firstAt;
  } else {
    const json = await res.json();
    const m = json.choices?.[0]?.message;
    if (!m) throw new Error('模型返回为空：' + JSON.stringify(json).slice(0, 300));
    if (m.reasoning_content) onDelta?.({ type: 'reasoning', delta: m.reasoning_content });
    if (m.content) onDelta?.({ type: 'text', delta: m.content });
    message = { role: 'assistant', content: m.content ?? '', tool_calls: m.tool_calls, reasoning: m.reasoning_content || '' };
    usage = json.usage || null;
    firstAt = Date.now();
  }

  if (!message.tool_calls?.length) delete message.tool_calls;
  if (message.content == null) message.content = '';
  const endedAt = Date.now();
  return {
    message,
    usage: normalizeUsage(usage),
    timing: {
      totalMs: endedAt - startedAt,
      ttftMs: firstAt ? firstAt - startedAt : null,
      decodeMs: firstAt ? endedAt - firstAt : 0,
    },
  };
}

async function readEventStream(body, onDelta) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let firstAt = 0;
  const calls = new Map();
  const mark = () => {
    if (!firstAt) firstAt = Date.now();
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }
      if (ev.error) throw new Error('模型返回错误：' + (ev.error.message || JSON.stringify(ev.error)));
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta;
      if (!d) continue;

      if (d.reasoning_content) {
        mark();
        reasoning += d.reasoning_content;
        onDelta?.({ type: 'reasoning', delta: d.reasoning_content });
      }
      if (d.content) {
        mark();
        content += d.content;
        onDelta?.({ type: 'text', delta: d.content });
      }
      if (d.tool_calls?.length) mark();
      for (const tc of d.tool_calls || []) {
        const idx = tc.index ?? 0;
        let call = calls.get(idx);
        if (!call) {
          call = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(idx, call);
        }
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
    }
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, c]) => ({ ...c, id: c.id || 'call_' + idx }));
  return {
    message: {
      role: 'assistant',
      content,
      tool_calls: toolCalls.length ? toolCalls : undefined,
      reasoning: reasoning || undefined,
    },
    usage,
    firstAt,
  };
}

// ── session ──
async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export function newSessionId() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Random suffix used only when two sessions are created in the same millisecond. */
function collisionSuffix() {
  return Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

/** Session ids become file names, so reject anything that could escape the directory. */
export function isSessionId(id) {
  const s = String(id || '');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.includes('..');
}

function shortTitle(text) {
  const first = String(text || '').trim().split('\n')[0];
  return first.length > 30 ? first.slice(0, 30) + '…' : first;
}

function titleFrom(meta, events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'rename') return events[i].title;
  }
  if (meta?.title) return meta.title;
  const first = events.find((e) => e.type === 'user');
  if (!first) return '';
  if (!String(first.content || '').trim() && first.images?.length) return shortTitle(first.images[0].name);
  return shortTitle(first.content);
}

async function readSession(file, id) {
  const text = await fs.readFile(file, 'utf8');
  let meta = null;
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // A partially written line is ignored.
    }
    if (!meta && obj.type === 'meta') {
      meta = obj;
      continue;
    }
    events.push(obj);
  }
  return { meta: meta || { type: 'meta', id, title: '', createdAt: '' }, events };
}

export class SessionStore {
  constructor(miniDir) {
    this.miniDir = miniDir;
    this.dir = path.join(miniDir, 'sessions');
    this.currentFile = path.join(miniDir, 'current');
    this.id = null;
    this.meta = null;
    this.events = [];
    this.writeChain = Promise.resolve();
  }

  get file() {
    return path.join(this.dir, this.id + '.jsonl');
  }

  /** Open the previous session, or create a new one. Migrates legacy archives once. */
  async init({ model, provider } = {}) {
    await fs.mkdir(this.dir, { recursive: true });
    const legacy = await migrateLegacy(this);
    const id = (await readText(this.currentFile)).trim();
    if (id && isSessionId(id) && (await exists(path.join(this.dir, id + '.jsonl')))) {
      await this.open(id);
      return { restored: true, id, title: this.title(), count: this.events.length, legacy };
    }
    await this.create({ model, provider });
    return { restored: false, id: this.id, title: '', count: 0, legacy };
  }

  /** `workDir` is an optional per-session directory chosen by the user. */
  async create({ model, provider, cwd, workDir }) {
    await fs.mkdir(this.dir, { recursive: true });
    const base = newSessionId();
    const meta = {
      type: 'meta',
      id: base,
      title: '',
      model: model || '',
      provider: provider || '',
      cwd: cwd || '',
      workDir: workDir ? String(workDir) : '',
      createdAt: new Date().toISOString(),
    };
    let id = '';
    for (let attempt = 0; attempt < 8 && !id; attempt++) {
      const candidate = attempt === 0 ? base : base + '-' + collisionSuffix();
      try {
        await fs.writeFile(path.join(this.dir, candidate + '.jsonl'), JSON.stringify({ ...meta, id: candidate }) + '\n', {
          encoding: 'utf8',
          flag: 'wx',
        });
        id = candidate;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
    }
    if (!id) throw new Error('建会话失败：连续 8 次都撞到已存在的 id');
    this.id = id;
    this.meta = { ...meta, id };
    this.events = [];
    await fs.writeFile(this.currentFile, this.id, 'utf8');
  }

  /** Load a session by id. Throws for ids that cannot be file names. */
  async open(id, { touchCurrent = true } = {}) {
    if (!isSessionId(id)) throw new Error('会话 id 不合法：' + String(id || ''));
    const { meta, events } = await readSession(path.join(this.dir, id + '.jsonl'), id);
    this.id = id;
    this.meta = meta;
    this.events = events;
    // `current` records which session to restore on the next start. Background
    // agents pass touchCurrent=false so they cannot steal the pointer.
    if (touchCurrent) await fs.writeFile(this.currentFile, id, 'utf8');
  }

  /** Point `current` at this session without re-reading the file. */
  async markCurrent() {
    if (this.id) await fs.writeFile(this.currentFile, this.id, 'utf8');
  }

  /**
   * Append one event. Writes are serialized because parallel tool execution can
   * append usage records concurrently; the file is captured before queuing so a
   * pending write cannot land in a session opened in the meantime.
   */
  async append(event) {
    const full = { ...event, ts: new Date().toISOString() };
    this.events.push(full);
    const file = this.file;
    const line = JSON.stringify(full) + '\n';
    const write = this.writeChain.then(() => fs.appendFile(file, line, 'utf8'));
    this.writeChain = write.catch(() => {});
    return write;
  }

  title() {
    return titleFrom(this.meta, this.events);
  }

  /** Delete a session file; invalid ids and missing files are reported as false. */
  async remove(id) {
    if (!isSessionId(id)) return false;
    try {
      await fs.unlink(path.join(this.dir, id + '.jsonl'));
      return true;
    } catch {
      return false;
    }
  }

  /** Append an event to another session without switching to it (used for rename). */
  async appendTo(id, event) {
    if (!isSessionId(id)) return false;
    try {
      await fs.appendFile(
        path.join(this.dir, id + '.jsonl'),
        JSON.stringify({ ...event, ts: new Date().toISOString() }) + '\n',
        'utf8'
      );
      return true;
    } catch {
      return false;
    }
  }

  async list() {
    let files;
    try {
      files = await fs.readdir(this.dir);
    } catch {
      return [];
    }
    const out = [];
    for (const f of files.filter((name) => name.endsWith('.jsonl')).sort().reverse()) {
      const id = f.slice(0, -6);
      try {
        const { meta, events } = await readSession(path.join(this.dir, f), id);
        const last = events[events.length - 1];
        out.push({
          id,
          title: titleFrom(meta, events),
          updatedAt: last?.ts || meta.createdAt || '',
          createdAt: meta.createdAt || '',
          count: events.length,
          workDir: meta.workDir || '',
        });
      } catch {
        out.push({ id, title: '', updatedAt: '', count: 0 });
      }
    }
    return out;
  }
}

/** Convert the legacy whole-file format (`session.json`, `sessions/*.json`) to JSONL. */
async function migrateLegacy(store) {
  if (await exists(store.currentFile)) return null;
  const archives = (await fs.readdir(store.dir).catch(() => [])).filter((f) => f.endsWith('.json'));
  let converted = 0;
  for (const f of archives) {
    const data = await readJson(path.join(store.dir, f));
    if (!data) continue;
    await writeConverted(path.join(store.dir, f.slice(0, -5) + '.jsonl'), f.slice(0, -5), data);
    converted++;
  }
  let currentId = '';
  const legacyCurrent = path.join(store.miniDir, 'session.json');
  if (await exists(legacyCurrent)) {
    const data = await readJson(legacyCurrent);
    if (data) {
      currentId = newSessionId();
      await writeConverted(path.join(store.dir, currentId + '.jsonl'), currentId, data);
      await fs.rename(legacyCurrent, legacyCurrent + '.migrated');
      converted++;
    }
  }
  if (currentId) await fs.writeFile(store.currentFile, currentId, 'utf8');
  return converted ? { converted } : null;
}

async function writeConverted(file, id, data) {
  const ts = data.updatedAt || new Date().toISOString();
  const lines = [
    JSON.stringify({
      type: 'meta',
      id,
      title: '',
      model: data.model || '',
      cwd: '',
      createdAt: ts,
      migrated: true,
    }),
  ];
  for (const m of Array.isArray(data.messages) ? data.messages : []) {
    if (m.role === 'user') {
      lines.push(JSON.stringify({ type: 'user', content: m.content ?? '', ts }));
    } else if (m.role === 'assistant') {
      const message = { role: 'assistant', content: m.content ?? '' };
      if (m.tool_calls?.length) message.tool_calls = m.tool_calls;
      lines.push(JSON.stringify({ type: 'assistant', message, ts }));
    } else if (m.role === 'tool') {
      lines.push(JSON.stringify({ type: 'tool', tool_call_id: m.tool_call_id, content: m.content ?? '', ts }));
    }
  }
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');
}

/**
 * Rebuild API messages from events: start at the last summary anchor and keep
 * the most recent `keepRounds` rounds. `dropped` contains the events folded by
 * this view and is used when generating a new summary.
 */
export function buildMessages(events, { keepRounds = 8 } = {}) {
  let summary = '';
  let from = 0;
  let keepUser = -1;
  events.forEach((ev) => {
    if (ev.type !== 'summary') return;
    summary = ev.content || '';
    if (Number.isInteger(ev.from)) {
      from = Math.min(Math.max(0, ev.from), events.length);
      keepUser = Number.isInteger(ev.keepUser) ? ev.keepUser : -1;
    } else {
      /* Summaries without an anchor cover the whole earlier history. */
      from = 0;
      keepUser = -1;
    }
  });
  const rounds = [];
  const starts = [];
  for (let i = from; i < events.length; i++) {
    if (events[i].type === 'user' || !rounds.length) {
      rounds.push([]);
      starts.push(i);
    }
    rounds[rounds.length - 1].push(events[i]);
  }
  const keptFrom = Math.max(0, rounds.length - keepRounds);
  const messages = [];
  // A round folded in place keeps its user message before the anchor.
  if (keepUser >= 0 && keepUser < from) {
    const m = toMessage(events[keepUser]);
    if (m) messages.push(m);
  }
  for (const round of rounds.slice(keptFrom)) {
    for (const ev of round) {
      const m = toMessage(ev);
      if (m) messages.push(m);
    }
  }
  if (messages.length && messages[0].role !== 'user') {
    messages.unshift({ role: 'user', content: '（更早的步骤已折叠进摘要。）' });
  }
  return {
    summary,
    messages,
    dropped: rounds.slice(0, keptFrom).flat(),
    keepIndex: starts[keptFrom] ?? events.length,
    keepUser,
    start: from,
  };
}

/**
 * Find an in-round fold point for a single long round: skip the leading user
 * message and drop whole assistant/tool groups. Returns null when too few
 * groups remain, so a tool call never loses its result.
 */
export function foldPoint(events, start, { keepGroups = 4, minGroups = 2 } = {}) {
  const groups = [];
  let i = start;
  while (i < events.length) {
    const ev = events[i];
    if (ev.type === 'assistant') {
      groups.push(i);
      i++;
      while (i < events.length && events[i].type === 'tool') i++;
      continue;
    }
    i++;
  }
  if (groups.length - keepGroups < minGroups) return null;
  return groups[groups.length - keepGroups];
}

function toMessage(ev) {
  if (ev.type === 'user') {
    const m = { role: 'user', content: ev.content };
    if (ev.images?.length) m.images = ev.images;
    return m;
  }
  if (ev.type === 'assistant') return ev.message;
  if (ev.type === 'tool') return { role: 'tool', tool_call_id: ev.tool_call_id, content: ev.content };
  return null;
}

/** Add placeholder results for tool calls interrupted before completion. */
export function repair(messages) {
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    const pending = new Set(m.tool_calls.map((c) => c.id));
    let j = i + 1;
    for (; j < messages.length && messages[j].role === 'tool'; j++) {
      out.push(messages[j]);
      pending.delete(messages[j].tool_call_id);
    }
    for (const id of pending) {
      out.push({ role: 'tool', tool_call_id: id, content: '（会话中断，此调用未完成）' });
    }
    i = j - 1;
  }
  return out;
}

/** Rough token estimate: CJK characters count as one, others as one quarter. */
export function estimateText(text) {
  let n = 0;
  for (const ch of String(text ?? '')) n += /[\u3400-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.25;
  return Math.ceil(n);
}

/** Typical prompt cost of one inline image, used only for budget estimates. */
export const IMAGE_TOKENS = 900;

/** Rough token estimate for a message list. */
export function estimateTokens(messages) {
  let n = 0;
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      for (const part of m.content) n += part?.type === 'text' ? estimateText(part.text) : IMAGE_TOKENS;
    } else {
      n += estimateText(m.content);
    }
    if (m.images) n += m.images.length * IMAGE_TOKENS;
    if (m.tool_calls) n += estimateText(JSON.stringify(m.tool_calls));
  }
  return n;
}

// ── filter ──
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/* Lines likely to carry a decision: errors, timeouts, refusals. */
const KEY_LINE = /(error|fail|失败|错误|拒绝|denied|refus|timeout|timed out|超时|not found|找不到|no such|cannot|无法|unreachable|reset|closed|blocked|warning|警告|退出码|exit code|\bport\b|端口)/i;

/* Addresses and connection states, used after error lines have taken budget. */
const ADDR_LINE = /(\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|\]:\d{1,5}\b|\b(?:LISTEN|LISTENING|ESTABLISHED|TIME_WAIT|SYN_SENT|CLOSE_WAIT|UDP|TCP)\b)/i;

const LINE_LIMIT = 400;
const SHARES = [0.3, 0.35, 0.35];

function renderLine(row, tally) {
  let line = row.t;
  if (line.length > LINE_LIMIT) {
    line = line.slice(0, 300) + '…' + line.slice(-80);
    tally.long += 1;
  }
  if (row.n > 1) line += '（×' + row.n + '）';
  return line;
}

/**
 * Deterministic compression: identical input always yields identical output.
 * Returns `{ text, meta }`; a null meta means nothing was dropped.
 */
export function compress(text, maxChars) {
  const raw = String(text ?? '');
  const cap = Math.max(400, Number(maxChars) || 6000);
  const src = raw.replace(ANSI, '').replace(/\r\n?/g, '\n');

  const rows = [];
  for (const original of src.split('\n')) {
    const line = original.replace(/[ \t]+$/, '');
    if (!line) {
      if (rows.length && rows[rows.length - 1].t !== '') rows.push({ t: '', n: 1 });
      continue;
    }
    const last = rows[rows.length - 1];
    if (last && last.t === line) {
      last.n += 1;
      continue;
    }
    rows.push({ t: line, n: 1 });
  }
  while (rows.length && rows[rows.length - 1].t === '') rows.pop();

  const tally = { long: 0 };
  const ls = rows.map((row) => renderLine(row, tally));
  const joined = ls.join('\n').trim();
  if (joined.length <= cap) {
    return {
      text: joined,
      meta: tally.long
        ? { chars: raw.length, lines: ls.length, head: 0, key: 0, tail: 0, omitted: 0, long: tally.long }
        : null,
    };
  }

  const budget = [Math.floor(cap * SHARES[0]), Math.floor(cap * SHARES[1]), Math.floor(cap * SHARES[2])];

  const head = [];
  let headUsed = 0;
  for (let i = 0; i < ls.length; i++) {
    head.push(i);
    headUsed += ls[i].length + 1;
    if (headUsed >= budget[0]) break;
  }
  const headEnd = head[head.length - 1];

  const tail = [];
  let tailUsed = 0;
  for (let i = ls.length - 1; i > headEnd; i--) {
    tail.unshift(i);
    tailUsed += ls[i].length + 1;
    if (tailUsed >= budget[2]) break;
  }
  const tailStart = tail.length ? tail[0] : ls.length;

  const strong = [];
  const weak = [];
  for (let i = headEnd + 1; i < tailStart; i++) {
    if (KEY_LINE.test(ls[i])) strong.push(i);
    else if (ADDR_LINE.test(ls[i])) weak.push(i);
  }

  /* Collapse weak candidates by shape (digits replaced with #). */
  const shapeSeen = new Map();
  const weakUniq = [];
  for (const i of weak) {
    const shape = ls[i].replace(/\d+/g, '#');
    const hit = shapeSeen.get(shape);
    if (hit) {
      hit.n += 1;
      continue;
    }
    const entry = { i, n: 1, suffix: '' };
    shapeSeen.set(shape, entry);
    weakUniq.push(entry);
  }
  for (const entry of weakUniq) if (entry.n > 1) entry.suffix = '（同类 ' + entry.n + ' 行）';

  const key = [];
  const cost = (e) => ls[e.i].length + 1 + (e.suffix ? e.suffix.length : 0);
  let keyUsed = 0;
  const takeKey = (list) => {
    if (!list.length) return;
    let need = 0;
    for (const e of list) need += cost(e);
    const room = budget[1] - keyUsed;
    if (room <= 0) return;
    if (need <= room) {
      for (const e of list) {
        key.push(e);
        keyUsed += cost(e);
      }
      return;
    }
    /* Too many candidates: sample evenly so long tables are represented. */
    const avg = Math.max(1, Math.round(need / list.length));
    const picks = Math.max(1, Math.floor(room / avg));
    const step = list.length / picks;
    for (let n = 0; n < picks; n++) {
      const e = list[Math.min(list.length - 1, Math.floor(n * step))];
      if (keyUsed + cost(e) > budget[1]) break;
      key.push(e);
      keyUsed += cost(e);
    }
  };
  takeKey(strong.map((i) => ({ i, n: 1, suffix: '' })));
  takeKey(weakUniq);
  key.sort((a, b) => a.i - b.i);

  const gap = tailStart - headEnd - 1;
  const represented = key.reduce((sum, e) => sum + (e.n || 1), 0);
  const parts = [ls.slice(0, headEnd + 1).join('\n')];
  if (gap > 0) {
    const left = Math.max(0, gap - represented);
    if (key.length) {
      parts.push('…（中间省略 ' + left + ' 行；其中 ' + key.length + ' 行可能是判断依据，列在下面）…');
      parts.push(key.map((e) => e.i + 1 + '│' + ls[e.i] + e.suffix).join('\n'));
    } else {
      parts.push('…（中间省略 ' + left + ' 行，里面没有报错、地址或状态行）…');
    }
  }
  if (tail.length) {
    parts.push('…（末 ' + tail.length + ' 行）…');
    parts.push(ls.slice(tailStart).join('\n'));
  }
  let out = parts.join('\n');
  /* Never return an empty body: the model would assume the command produced nothing. */
  if (!out.trim()) out = ls.slice(0, 2).join('\n') || raw.slice(0, 200);
  return {
    text: out,
    meta: {
      chars: raw.length,
      lines: ls.length,
      head: headEnd + 1,
      key: key.length,
      tail: tail.length,
      omitted: Math.max(0, gap - represented),
      long: tally.long,
    },
  };
}

function trim(text, maxChars) {
  return compress(text, maxChars).text;
}

/** One-line explanation of what compression dropped. */
export function compressNote(meta) {
  if (!meta) return '';
  const kept = [];
  if (meta.head) kept.push('前 ' + meta.head + ' 行');
  if (meta.key) kept.push('关键 ' + meta.key + ' 行');
  if (meta.tail) kept.push('末 ' + meta.tail + ' 行');
  const lost = [];
  if (meta.long) lost.push(meta.long + ' 行太长只留了头尾');
  if (meta.omitted) lost.push('省略 ' + meta.omitted + ' 行');
  return (
    '（原文 ' +
    meta.lines +
    ' 行 / ' +
    meta.chars +
    ' 字符：' +
    (kept.length ? '保留' + kept.join('、') : '原样保留') +
    (lost.length ? '；' + lost.join('，') : '') +
    '）'
  );
}

export const EXTRACT_PROMPT = [
  '你在为下一步动作准备材料。',
  '从工具输出里只留下会影响下一步决定的东西：具体的数字、路径、报错行、命中的代码或文本行、结论性的事实。',
  '进度条、命令回显、重复行、与当前目标无关的上下文、客套话都略过；你的判断和解释不算事实。',
  '每行一条事实，最多 40 行；内容全部出自原文。',
  '如果通篇没有会影响下一步的内容，只输出一行：无关键内容。',
].join('\n');

/** Model pass: extract a fact list from a large output. Returns null on failure. */
export async function extract({ text, name, maxChars, config, signal }) {
  const out = await streamChat({
    config,
    messages: [
      { role: 'system', content: EXTRACT_PROMPT },
      { role: 'user', content: '工具：' + name + '\n\n' + text },
    ],
    signal,
  });
  const body = String(out.message?.content || '').trim();
  if (!body) return null;
  return { text: trim(body, maxChars), usage: out.usage || null, timing: out.timing || null };
}

// ── memory ──
export const INDEX_NAME = 'MEMORY.md';
export const MEMORY_MAX_LINES = 40;
export const MEMORY_MAX_BYTES = 2048;

const indexFile = (dir) => path.join(dir, INDEX_NAME);

export async function readIndex(memoryDir) {
  try {
    return (await fs.readFile(indexFile(memoryDir), 'utf8')).trim();
  } catch {
    return '';
  }
}

/** Return a reason when the index exceeds its limit; empty string otherwise. */
export function overLimit(text) {
  const lines = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (lines > MEMORY_MAX_LINES) return '索引已有 ' + lines + ' 条，超过上限 ' + MEMORY_MAX_LINES + ' 条';
  if (bytes > MEMORY_MAX_BYTES) return '索引已有 ' + bytes + ' 字节，超过上限 ' + MEMORY_MAX_BYTES + ' 字节';
  return '';
}

/**
 * Normalize a fact for comparison: drop a trailing date, whitespace and
 * punctuation, then lowercase. The stored text remains unchanged.
 */
export function normalizeFact(text) {
  return String(text)
    .replace(/[（(]\s*\d{4}-\d{2}-\d{2}\s*[)）]\s*$/g, '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。；：、,.;:!?！？"'“”‘’()（）\[\]【】<>《》/\\|-]/g, '');
}

/** Entries from the index, without the heading and list markers. */
export function indexEntries(text) {
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/^[-*]\s*/, ''));
}

/**
 * Conservative duplicate test: equal after normalization, or one fully
 * contains the other. Fuzzy similarity is intentionally not used because it
 * can silently merge distinct facts.
 */
export function isDuplicate(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 8 && b.length >= 8 && (a.includes(b) || b.includes(a));
}

/**
 * Append facts, skipping duplicates. Exceeding the index limit rejects the
 * whole batch so the caller can merge entries or move details to `topics/`.
 */
export async function appendEntries(memoryDir, entries) {
  const list = (Array.isArray(entries) ? entries : []).map((e) => String(e).trim()).filter(Boolean);
  if (!list.length) return { added: 0, skipped: 0 };
  await fs.mkdir(memoryDir, { recursive: true });
  const current = await readIndex(memoryDir);
  const head = current || '# 记忆索引';
  const known = indexEntries(current).map(normalizeFact).filter(Boolean);
  const fresh = [];
  let skipped = 0;
  for (const e of list) {
    const key = normalizeFact(e);
    if (!key) {
      skipped += 1;
      continue;
    }
    if (known.some((k) => isDuplicate(k, key))) {
      skipped += 1;
      continue;
    }
    known.push(key);
    fresh.push(e);
  }
  if (!fresh.length) return { added: 0, skipped };
  const next =
    head.replace(/\n+$/, '') +
    '\n' +
    fresh.map((e) => '- ' + e.replace(/\s*\n\s*/g, ' ') + ' （' + dayString() + '）').join('\n') +
    '\n';
  const over = overLimit(next);
  if (over) return { added: 0, skipped, error: over };
  await fs.writeFile(indexFile(memoryDir), next, 'utf8');
  return { added: fresh.length, skipped };
}
