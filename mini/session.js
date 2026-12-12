import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 会话日志：追加式 jsonl，一个会话一个文件。
 * 首行是 meta，其后每行一个事件；上下文只是它的一个视图，文件才是完整历史。
 */

const exists = (p) => fs.access(p).then(() => true, () => false);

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

/**
 * 撞车时补的随机后缀。id 只到毫秒，同一个毫秒里建两个会话就会撞，
 * 后缀只在这种时候加，正常 id 的形状不变（目录名、笔记本名都按那个形状解析）。
 */
function collisionSuffix() {
  return Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

/** 会话 id 直接拼成文件名，所以只放行不会跳出 sessions 目录的字符。 */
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
  return first ? shortTitle(first.content) : '';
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
      continue; // 写到一半被打断的行直接跳过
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
  }

  get file() {
    return path.join(this.dir, this.id + '.jsonl');
  }

  /** 打开上次的会话；没有就新建。首次运行会把旧的 session.json 归档转成新格式。 */
  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    const legacy = await migrateLegacy(this);
    const id = (await readText(this.currentFile)).trim();
    if (id && (await exists(path.join(this.dir, id + '.jsonl')))) {
      await this.open(id);
      return { restored: true, id, title: this.title(), count: this.events.length, legacy };
    }
    await this.create({});
    return { restored: false, id: this.id, title: '', count: 0, legacy };
  }

  /** workDir 是用户给这个会话指定的文件夹；不传就走默认的 workspace/日期/会话。 */
  async create({ model, cwd, workDir }) {
    await fs.mkdir(this.dir, { recursive: true });
    // 用 wx 抢位：同一个毫秒里建两个会话时，后到的拿 EEXIST 加后缀重试，
    // 不再像以前那样直接把别人的会话文件覆盖掉（两个会话会从此共用一个 JSONL）。
    const base = newSessionId();
    const meta = {
      type: 'meta',
      id: base,
      title: '',
      model: model || '',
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

  async open(id, { touchCurrent = true } = {}) {
    const { meta, events } = await readSession(path.join(this.dir, id + '.jsonl'), id);
    this.id = id;
    this.meta = meta;
    this.events = events;
    // touchCurrent=false：多会话并发时每个 Agent 都写一遍 .mini/current，
    // 它就变成「最后一个动的人赢」。这个指针只决定下次启动恢复到哪个会话，由前台会话写。
    if (touchCurrent) await fs.writeFile(this.currentFile, id, 'utf8');
  }

  /**
   * 只挪「下次启动恢复到哪个会话」这个指针，不重读文件。
   * 界面切到某个会话时用它：会话内容已经在内存里，重新读一遍是多余的开销。
   */
  async markCurrent() {
    if (this.id) await fs.writeFile(this.currentFile, this.id, 'utf8');
  }

  async append(event) {
    const full = { ...event, ts: new Date().toISOString() };
    this.events.push(full);
    await fs.appendFile(this.file, JSON.stringify(full) + '\n', 'utf8');
  }

  title() {
    return titleFrom(this.meta, this.events);
  }

  /** 删掉一个会话文件；id 不合法或文件不在就当没有。 */
  async remove(id) {
    if (!isSessionId(id)) return false;
    try {
      await fs.unlink(path.join(this.dir, id + '.jsonl'));
      return true;
    } catch {
      return false;
    }
  }

  /** 给别的会话追加一个事件（改名用，不切过去）。 */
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
          // 会话绑的文件夹（空 = 默认存储）。界面按它分组，也按它找产物。
          workDir: meta.workDir || '',
        });
      } catch {
        out.push({ id, title: '', updatedAt: '', count: 0 });
      }
    }
    return out;
  }
}

/** 旧的整份重写格式（session.json 和 sessions/*.json）一次性转成 jsonl，原文件保留。 */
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

/** 读一个会话文件的事件（不动 current，供 /peek 预览别的会话）。 */
export async function readSessionFile(miniDir, id) {
  return readSession(path.join(miniDir, 'sessions', id + '.jsonl'), id);
}

/**
 * 把事件还原成接口能接受的消息：从最后一个摘要的锚点开始，保留最近 keepRounds 轮。
 * dropped 是这一轮被折叠掉的事件，压缩时拿它去生成新摘要。
 *
 * 锚点是摘要事件上记的 from（绝对下标）。摘要 append 在日志末尾，
 * 按 i+1 切会把压缩时保留下来的这一轮整个切空，模型这一步只拿到 system prompt。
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
      // 老摘要没记锚点：整段重新带上，当前这一轮保留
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
  // 轮内折叠时这一轮的用户消息单独留在最前面：它落在 from 之前，不进 rounds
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
  // 接口要求消息从 user 开始：锚点落在 assistant 上时补一句说明
  if (messages.length && messages[0].role !== 'user') {
    messages.unshift({ role: 'user', content: '（更早的步骤已折叠进摘要。）' });
  }
  return {
    summary,
    messages,
    dropped: rounds.slice(0, keptFrom).flat(),
    // 保留区间的起点（绝对下标）：压缩时用它算下一个锚点
    keepIndex: starts[keptFrom] ?? events.length,
    keepUser,
    // 折叠区间的起点（绝对下标）：摘要要覆盖的正是 [start, 锚点)
    start: from,
  };
}

/**
 * 单轮没有按轮可折叠的历史时找轮内切点：跳过开头的用户消息，
 * 整组整组（assistant + 它的工具结果）地丢掉前面的，保留最后 keepGroups 组。
 * 返回保留内容的起点下标；整组不够丢时返回 null，避免切出半截工具调用。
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
    // usage / summary / rename / model / goal_done 不进上下文，跳过继续往后集；
    // 以前碰到它们就停，而压缩本身正是往两组之间插 usage + summary，
    // 于是折过一次之后再折就永远返回 null——单轮长任务的后半程等于没有压缩。
    i++;
  }
  if (groups.length - keepGroups < minGroups) return null;
  return groups[groups.length - keepGroups];
}

function toMessage(ev) {
  if (ev.type === 'user') return { role: 'user', content: ev.content };
  if (ev.type === 'assistant') return ev.message;
  if (ev.type === 'tool') return { role: 'tool', tool_call_id: ev.tool_call_id, content: ev.content };
  return null; // summary / rename / goal_done 不进上下文
}

/** 会话可能在中途被打断：给没有结果的工具调用补上占位结果，保证历史能被接口接受。 */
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

/** 粗算一段文本的 token：中日韩字符算 1 个，其余按 4 个字符 1 个。 */
export function estimateText(text) {
  let n = 0;
  for (const ch of String(text ?? '')) n += /[\u3400-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.25;
  return Math.ceil(n);
}

/** 粗略估算 token：中日韩字符算 1 个，其余按 4 个字符 1 个算。 */
export function estimateTokens(messages) {
  let n = 0;
  for (const m of messages) {
    n += estimateText(m.content);
    if (m.tool_calls) n += estimateText(JSON.stringify(m.tool_calls));
  }
  return n;
}
