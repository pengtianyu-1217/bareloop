import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { streamChat } from './llm.js';
import { toolDefinitions, createTools } from './tools.js';
import { SessionStore, buildMessages, repair, estimateTokens } from './session.js';
import { readIndex, appendEntries } from './memory.js';

const MAX_STEPS = Number(process.env.MINI_MAX_STEPS) || 50;
const KEEP_ROUNDS = Number(process.env.MINI_KEEP_ROUNDS) || 8; // 上下文里保留最近几轮原文
const COMPACT_TOKENS = Number(process.env.MINI_COMPACT_TOKENS) || 24000; // 超过就压缩
const TOOL_OUTPUT_LIMIT = 2000; // 工具输出超过这么多字符就落盘，上下文只留路径和开头

const SUMMARIZER =
  '你在压缩一段终端 agent 的对话记录。输出一段不超过 400 字的摘要，保留：用户的目标和约束、已经做了什么、关键决定和原因、产物的文件路径、还没做完的事。丢掉命令输出的细节、重复的尝试和客套话。只输出摘要正文，不要标题和解释。';

function dayString(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 会话 id 是去掉冒点的 ISO 时间（UTC）；转成本地时间当目录名，例如 15-35-28-676。 */
function sessionDirName(id) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(String(id || ''));
  const at = m ? new Date(m[1] + 'T' + m[2] + ':' + m[3] + ':' + m[4] + '.' + m[5] + 'Z') : new Date(NaN);
  if (Number.isNaN(at.getTime())) return String(id || 'session').replace(/[^\w-]/g, '-');
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return p(at.getHours()) + '-' + p(at.getMinutes()) + '-' + p(at.getSeconds()) + '-' + p(at.getMilliseconds(), 3);
}

function buildSystemPrompt({ cwd, workspaceDir, notebookDir, memoryDir, day, workDir, memoryIndex, summary }) {
  const lines = [
    '你是 mini agent：一个模型 + 一个循环 + 几个工具，运行在用户的终端里。',
    '',
    '## 环境',
    '- 系统：' + os.type() + ' ' + os.release() + '（' + os.arch() + '）',
    '- Shell：Windows PowerShell 5.1（不是 bash）。用 ; 串联命令，不要用 &&。',
    '- 启动目录：' + cwd + '（会话文件、记忆和记事本文件夹都在这里）',
    '- 工作区：' + workspaceDir + '，按日期分目录，日期下面再按会话分目录',
    '- 当天目录：' + workDir + '（本会话专用，shell 的当前目录；相对路径的写入都落在这里）',
    '- 当前时间：' + new Date().toString(),
    '- 命令会自动执行，不需要用户确认，也不要为"可能有风险"停下来。',
    '',
    '## 工具',
    '- shell：执行一条 PowerShell 命令。',
    '- read_file / write_file：读写任意文本文件。',
    '- notebook_list / notebook_read / notebook_write / notebook_append：读写记事本文件夹。',
    '- memory_read / memory_write：读写长期记忆（索引 MEMORY.md 和 topics/ 下的主题文件）。',
    '- finish：宣布目标完成，并带上值得长期记住的事实。',
    '',
    '## 工作区',
    '- 工作区按日期分子目录，每天一个，目录名是 YYYY-MM-DD。',
    '- 用户没有指定文件夹时，所有产物都放进当天目录，用相对路径写；工作区根目录不要直接放文件。',
    '- 只有用户明确给出路径或目录名时，才按他给的来。',
    '- 要看工作区或启动目录里的东西，用 read_file（相对路径依次在当天目录、工作区、启动目录里找），或 shell 里用绝对路径。',
    '',
    '## 笔记本（当前目标的工作笔记）',
    '- 记事本文件夹：' + notebookDir + '。一个目标一个目录，目录名是"日期-目标短名"，例如 ' + day + '-donut。',
    '- 目录里两个文件：plan.md（目标、步骤、进度，可以整份重写）和 log.md（只追加，用 notebook_append）。',
    '- 接到需要动手的目标，先在目标目录里写 plan.md；每完成一步，往 log.md 追加一行。',
    '- 笔记不会自动进上下文，需要时用 notebook_read 读回，不要指望上下文替你记住。',
    '- 大的中间结果放工作区，不要塞进笔记本。',
    '',
    '## 长期记忆',
    '- 记忆文件夹：' + memoryDir + '。索引 MEMORY.md 的内容已经在下面给出；细节在 topics/ 下，用 memory_read 读。',
    '- 只有跨会话、跨项目都成立的事实才值得写进记忆：用户偏好、约定、踩过的坑、稳定的结论。',
    '- 一次性的东西留在笔记本里，不要写进记忆。',
    '- 写记忆的时机只有两个：调用 finish 时填 memory 参数；用户明确说"记住"某件事。',
    '',
    '## 怎么做事',
    '- 聊天和讨论：直接回答，不调用工具，不写笔记本。',
    '- 需要动手的目标：先规划，再一步步执行并验证，直到目标达成，然后调用 finish。',
    '- finish 的 summary 说清：做了什么、结果在哪里、哪些没做成。memory 填值得长期记住的事实，每条一句话；没有就传空数组。',
    '- 细节不确定时按合理假设继续，并把假设写进 log.md；不要停下来问。',
    '- 回答用中文，简洁，先给结论。',
    '',
    '## 长期记忆索引',
    memoryIndex || '（空）',
  ];
  if (summary) lines.push('', '## 此前对话摘要', summary);
  return lines.join('\n');
}

/** 压缩时用：把一个事件写成一行给人看的文字。 */
function describe(ev) {
  if (ev.type === 'user') return '用户：' + ev.content;
  if (ev.type === 'assistant') {
    const m = ev.message || {};
    const calls = (m.tool_calls || []).map((c) => c.function?.name).join('、');
    return '助手：' + (m.content || '') + (calls ? '（调用工具：' + calls + '）' : '');
  }
  if (ev.type === 'tool') return '工具结果：' + String(ev.content || '').slice(0, 300);
  return '';
}

/**
 * Agent 内核：与界面无关，只通过事件汇报进度。
 * 事件：thinking / delta / reply / tool / tool_result / end / aborted / error / notice
 */
export class Agent extends EventEmitter {
  constructor({ config, cwd, workspaceDir, notebookDir, memoryDir, miniDir }) {
    super();
    this.config = config;
    this.cwd = cwd;
    this.workspaceDir = workspaceDir;
    this.notebookDir = notebookDir;
    this.memoryDir = memoryDir;
    this.maxSteps = MAX_STEPS;
    this.execute = createTools({ cwd, workspaceDir, notebookDir, memoryDir });
    this.session = new SessionStore(miniDir);
    this.day = dayString(new Date());
    this.workDir = path.join(workspaceDir, this.day);
    this.memoryIndex = '';
  }

  /** 算出当天的工作目录，并重新读一遍记忆索引。 */
  async prepare() {
    this.day = dayString(new Date());
    this.workDir = path.join(this.workspaceDir, this.day, sessionDirName(this.session.id));
    this.memoryIndex = await readIndex(this.memoryDir);
    await fs.mkdir(this.workDir, { recursive: true }).catch(() => {});
    return { day: this.day, dir: this.workDir };
  }

  /** 启动时调用：建好目录，打开或新建会话。 */
  async init() {
    await fs.mkdir(this.workspaceDir, { recursive: true });
    await fs.mkdir(this.notebookDir, { recursive: true });
    await fs.mkdir(this.memoryDir, { recursive: true });
    const info = await this.session.init();
    await this.prepare();
    return info;
  }

  systemPrompt(summary) {
    return buildSystemPrompt({
      cwd: this.cwd,
      workspaceDir: this.workspaceDir,
      notebookDir: this.notebookDir,
      memoryDir: this.memoryDir,
      day: this.day,
      workDir: this.workDir,
      memoryIndex: this.memoryIndex,
      summary,
    });
  }

  /** 每次调用模型前装配上下文；超过阈值就先压缩一次。 */
  async context({ signal } = {}) {
    this.memoryIndex = await readIndex(this.memoryDir); // 上一轮可能刚写过记忆
    const build = () => {
      const view = buildMessages(this.session.events, { keepRounds: KEEP_ROUNDS });
      return {
        view,
        messages: [{ role: 'system', content: this.systemPrompt(view.summary) }, ...repair(view.messages)],
      };
    };
    let { view, messages } = build();
    // 一轮里最多试一次压缩：折叠不动就只提示一次，不每一步都重试
    if (!this.compactTried && estimateTokens(messages) > COMPACT_TOKENS) {
      this.compactTried = true;
      const r = await this.compact({ signal });
      if (r.compacted) ({ view, messages } = build());
      else this.emit('notice', '上下文超过阈值，但压缩没有成功：' + r.reason);
    }
    return messages;
  }

  /** 把最近 K 轮之前的历史折叠成一段摘要，追加一条 summary 事件。 */
  async compact({ signal } = {}) {
    const view = buildMessages(this.session.events, { keepRounds: KEEP_ROUNDS });
    if (!view.dropped.length) return { compacted: false, reason: '没有可以折叠的历史' };
    let transcript = view.dropped.map(describe).filter(Boolean).join('\n');
    if (transcript.length > 20000) transcript = '（更早的内容已省略）\n' + transcript.slice(-20000);
    const prompt = [
      view.summary ? '已有的摘要：\n' + view.summary : '',
      '需要压缩的对话：\n' + transcript,
      '请输出一段新的摘要，把已有摘要和上面的对话合并成一段。',
    ]
      .filter(Boolean)
      .join('\n\n');
    try {
      const reply = await streamChat({
        config: this.config,
        messages: [
          { role: 'system', content: SUMMARIZER },
          { role: 'user', content: prompt },
        ],
        signal,
      });
      const text = String(reply.content || '').trim();
      if (!text) return { compacted: false, reason: '模型没有返回摘要' };
      await this.session.append({ type: 'summary', content: text });
      return { compacted: true, chars: text.length };
    } catch (err) {
      return { compacted: false, reason: err.message };
    }
  }

  /** 工具输出太长就落盘，上下文里只留路径和开头。 */
  async fit(result, name) {
    const text = String(result.text ?? '');
    if (text.length <= TOOL_OUTPUT_LIMIT) return text;
    const dir = path.join(this.workDir, 'tool-output');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, stamp + '-' + name.replace(/[^\w-]/g, '_') + '.txt');
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, String(result.output ?? text), 'utf8');
    } catch {
      return text; // 落盘失败就照原样给模型
    }
    return (
      '（输出共 ' + text.length + ' 字符，完整内容已存到 ' + file + '，需要时用 read_file 读）\n前 200 字：\n' + text.slice(0, 200)
    );
  }

  // ── 会话管理 ────────────────────────────────────────────────

  async newSession() {
    await this.session.create({ model: this.config.model, cwd: this.cwd });
    await this.prepare();
  }

  async listSessions() {
    return this.session.list();
  }

  /** 按 id 或 id 前缀恢复一个会话；当前会话是追加日志，不会有未落盘的内容。 */
  async resume(id) {
    const list = await this.listSessions();
    const exact = list.find((s) => s.id === id);
    const matches = exact ? [exact] : list.filter((s) => s.id.startsWith(id));
    if (!matches.length) return { ok: false, reason: '没有这个会话：' + id };
    // 前缀撞车时不要猜，猜错会把新消息写进另一个会话
    if (matches.length > 1) {
      const shown = matches.slice(0, 6).map((s) => s.id + (s.title ? '  ' + s.title : '')).join('\n    ');
      return {
        ok: false,
        reason:
          '前缀 ' + id + ' 匹配到 ' + matches.length + ' 个会话，请写得更长（或写完整 id）：\n    ' + shown,
      };
    }
    const hit = matches[0];
    await this.session.open(hit.id);
    await this.prepare();
    return { ok: true, id: hit.id, title: this.session.title(), count: this.session.events.length, dir: this.workDir };
  }

  async rename(title) {
    await this.session.append({ type: 'rename', title: String(title).trim() });
  }

  /** 用户明确说"记住"的东西，直接进索引。 */
  async remember(text) {
    const result = await appendEntries(this.memoryDir, [text]);
    if (result.added) this.memoryIndex = await readIndex(this.memoryDir);
    return result;
  }

  // ── 主循环 ──────────────────────────────────────────────────

  async run(text, { signal } = {}) {
    await this.prepare();
    this.compactTried = false;
    await this.session.append({ type: 'user', content: text });

    try {
      for (let step = 0; step < this.maxSteps; step++) {
        const messages = await this.context({ signal });
        this.emit('thinking');
        const message = await streamChat({
          config: this.config,
          messages,
          tools: toolDefinitions,
          signal,
          onDelta: (d) => this.emit('delta', d),
        });
        await this.session.append({ type: 'assistant', message });
        const calls = message.tool_calls || [];
        this.emit('reply', { message, hasTools: calls.length > 0 });

        if (calls.length === 0) {
          this.emit('end', { done: false });
          return;
        }

        let summary = null;
        let memory = [];
        for (const call of calls) {
          const name = call.function?.name || '(未知工具)';
          const raw = call.function?.arguments || '';
          let args = {};
          let parsed = true;
          try {
            args = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = false;
          }

          if (name === 'finish' && parsed) {
            this.emit('tool', { name, args });
            summary = String(args.summary ?? '');
            memory = Array.isArray(args.memory) ? args.memory : [];
            await this.session.append({ type: 'tool', tool_call_id: call.id, content: '已记录完成。' });
            continue;
          }

          this.emit('tool', { name, args });
          let result;
          if (!parsed) {
            result = { ok: false, text: '工具参数不是合法 JSON：' + raw.slice(0, 300), brief: raw.slice(0, 60), meta: '参数错误' };
          } else if (signal?.aborted) {
            result = { ok: false, text: '（用户已中断，未执行）', brief: name, meta: '未执行' };
          } else {
            try {
              result = await this.execute(name, args, { signal, workDir: this.workDir });
            } catch (err) {
              result = { ok: false, text: '工具执行出错：' + err.message, brief: name, meta: '异常' };
            }
          }
          this.emit('tool_result', { name, result });
          await this.session.append({ type: 'tool', tool_call_id: call.id, content: await this.fit(result, name) });
        }

        if (summary !== null) {
          const memoryResult = await appendEntries(this.memoryDir, memory);
          if (memoryResult.added) this.memoryIndex = await readIndex(this.memoryDir);
          await this.session.append({ type: 'goal_done', summary });
          this.emit('end', { done: true, summary, memory: memoryResult });
          return;
        }
        if (signal?.aborted) {
          this.emit('aborted');
          return;
        }
      }
      this.emit('end', { done: false, limited: true });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) this.emit('aborted');
      else this.emit('error', err);
    }
  }
}
