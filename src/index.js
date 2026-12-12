#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Agent } from './agent.js';
import {
  loadConfig,
  runSetup,
  catalog,
  listRemoteModels,
  saveProvider,
  deleteProvider,
  saveModelEntry,
  deleteModelEntry,
  addModels,
  DEFAULTS,
  RULES,
  limits,
  saveSettings,
} from './config.js';
import { oneLine, briefOf, exists } from './util.js';

// ── render ──
const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)\s]+\))/g;

function inline(text) {
  return text.replace(INLINE, (match, code, bold, italic, link) => {
    if (code) return chalk.yellow(code);
    if (bold) return chalk.bold(bold.slice(2, -2));
    if (italic) return chalk.italic(italic.slice(1, -1));
    const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(link);
    return chalk.underline(m[1]) + ' ' + chalk.dim('(' + m[2] + ')');
  });
}

function line(text, inFence) {
  if (/^\s*```/.test(text)) return chalk.dim(text);
  if (inFence) return chalk.gray('│ ') + chalk.gray(text);
  if (/^\s*#{1,6}\s/.test(text)) return chalk.bold.cyan(text.replace(/^(\s*)#{1,6}\s+/, '$1'));
  if (/^\s*(---|\*\*\*|___)\s*$/.test(text)) return chalk.dim('─'.repeat(40));
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(text);
  if (bullet) return bullet[1] + chalk.cyan('•') + ' ' + inline(bullet[2]);
  const ordered = /^(\s*)(\d+)\.\s+(.*)$/.exec(text);
  if (ordered) return ordered[1] + chalk.cyan(ordered[2] + '.') + ' ' + inline(ordered[3]);
  const quote = /^\s*>\s?(.*)$/.exec(text);
  if (quote) return chalk.dim('▏ ') + chalk.gray(inline(quote[1]));
  return inline(text);
}

/** 按行渲染流式文本：只在收到换行时输出，Markdown 不会被打散。 */
export function createLineRenderer(write) {
  let buf = '';
  let inFence = false;
  return {
    push(chunk) {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const text = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        write(line(text, inFence) + '\n');
        if (/^\s*```/.test(text)) inFence = !inFence;
      }
    },
    flush() {
      if (!buf) return;
      write(line(buf, inFence));
      buf = '';
    },
    reset() {
      buf = '';
      inFence = false;
    },
  };
}

// ── repl ──
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const ICON = {
  shell: '⚡', job: '⏱',
  read_file: '▸', read_doc: '▸', read_image: '▸', glob: '⌗', grep: '⌕',
  write_file: '✚', edit_file: '✎',
  notebook_list: '▤', notebook_read: '▤', notebook_write: '▤', notebook_append: '▤',
  memory_read: '◈', memory_write: '◈', source_read: '◈',
  web_search: '⌕', fetch_url: '↗',
  finish: '✔',
};
const COMMANDS = ['/new', '/sessions', '/resume', '/history', '/model', '/provider', '/set', '/exit'];

// Terminal-editable settings: runtime parameters only. Theme and accent are
// web UI options; providers and models live in .mini/models.json.
const SETTINGS_UI = [
  ['maxSteps', '单轮步数上限'],
  ['maxWallMin', '单轮墙钟（分钟）'],
  ['compactTokens', '上下文压缩阈值'],
  ['keepRounds', '压缩后保留轮数'],
  ['nudgeAfterReadonly', '连续只读几步后要求落盘'],
  ['checkpointSteps', '几步没产物要求先判断'],
  ['repeatLimit', '同一动作重复几次算无效'],
  ['approvalTimeout', '等审批（秒）'],
  ['filterMinTokens', '结果过滤门槛（token）'],
  ['filterMaxCalls', '每轮最多过滤几次'],
  ['filterOff', '关掉结果过滤'],
  ['memoryOn', '跨会话记忆'],
  ['visionModel', '看图模型'],
];
const ON = new Set(['on', 'true', '1', '开', '是']);
const OFF = new Set(['off', 'false', '0', '关', '否']);

const fmtValue = (v) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : v === '' ? '（默认）' : String(v));

/** 把终端里输的文本变成设置值；数值范围不在这里卡，交给 settings.js 的 RULES。 */
function parseSetting(key, raw) {
  const text = String(raw).trim();
  if (key === 'filterOff' || key === 'memoryOn') {
    const t = text.toLowerCase();
    if (ON.has(t)) return { value: true };
    if (OFF.has(t)) return { value: false };
    return { error: key + ' 只认 on / off' };
  }
  if (key === 'visionModel') return { value: text };
  if (text === '') return { error: key + ' 要一个数字' };
  return { value: Number(text) };
}

const timeOf = (ts) => { const d = new Date(ts); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); };
// tool_calls arguments are raw JSON strings; parse before summarizing.
const argsOf = (raw) => {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return null;
  }
};
const roundsOf = (events) => { const rs = []; for (const ev of events) { if (ev.type === 'user' || !rs.length) rs.push([]); rs[rs.length - 1].push(ev); } return rs; };

export async function startRepl({ input = process.stdin, output = process.stdout } = {}) {
  const out = output;
  const isTTY = Boolean(out.isTTY);
  const cwd = process.cwd();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    out.write(chalk.red('\n' + err.message + '\n\n'));
    process.exitCode = 1;
    return;
  }

  const agent = new Agent({ config, cwd, workspaceDir: path.join(cwd, 'workspace'), notebookDir: path.join(cwd, 'notebook'), memoryDir: path.join(cwd, 'memory'), miniDir: path.join(cwd, '.mini') });
  const session = await agent.init();
  const today = await agent.prepare();
  const state = { running: false, controller: null, closed: false, closing: false, lastCtrlC: 0, steps: 0, runStart: 0, gap: false };
  let awaiting = null; // 正在等用户回答的工具审批
  let picker = null; // 正在选择模型：{ query }
  const queue = [];
  const rl = readline.createInterface({ input, output: out, prompt: '', historySize: 500 });
  const rounds = () => roundsOf(agent.session.events).filter((r) => r.some((e) => e.type === 'user'));

  // Spinner: redraw only its own line; skip when not a TTY or while typing.
  let spinT = null, spinF = 0, spinOn = false, spinDirty = false;
  const spinClear = () => {
    if (spinT) { clearInterval(spinT); spinT = null; }
    if (spinDirty) { out.write('\r\x1b[2K'); spinDirty = false; }
  };
  const spin = {
    clear: spinClear,
    stop() { spinClear(); if (spinOn) { spinOn = false; if (isTTY) out.write('\x1b[?25h'); } },
    start(label) {
      spinClear(); spinOn = true; spinF = 0;
      if (!isTTY || rl.line) return;
      const t0 = Date.now();
      out.write('\x1b[?25l');
      spinT = setInterval(() => {
        if (rl.line) return spinClear();
        const sec = Math.floor((Date.now() - t0) / 1000);
        out.write('\r\x1b[2K' + chalk.cyan(FRAMES[spinF++ % FRAMES.length]) + ' ' + chalk.dim(label) + (sec ? chalk.dim(' ' + sec + 's') : ''));
        spinDirty = true;
      }, 90);
    },
  };

  // All dynamic output goes through here: yield the spinner first, then restore
  // the input line when the user is typing.
  const write = (text) => {
    spin.clear();
    const typing = Boolean(rl.line);
    if (typing) out.write('\r\x1b[2K');
    out.write(text);
    if (typing) out.write(rl.getPrompt() + rl.line);
  };
  const renderer = createLineRenderer((text) => write('  ' + text));

  // ── Agent 事件 ──────────────────────────────────────────────
  agent.on('thinking', () => { renderer.reset(); spin.start('思考中'); });
  agent.on('delta', ({ type, delta }) => {
    if (type !== 'text') return;
    spin.clear();
    if (state.gap) { write('\n'); state.gap = false; }
    renderer.push(delta);
  });
  agent.on('reply', ({ message, hasTools }) => {
    spin.stop(); renderer.flush();
    if (message.content.trim()) write('\n');
    else if (!hasTools) write(chalk.dim('  （模型没有返回内容）\n'));
  });
  agent.on('tool', ({ name, args }) => {
    spin.stop();
    const brief = briefOf(args, 80);
    write(chalk.dim('  │ ') + chalk.cyan(ICON[name] || '•') + ' ' + chalk.bold(name) + (brief ? '  ' + chalk.dim(brief) : '') + '\n');
    if (name !== 'finish') { state.steps++; spin.start('执行中'); }
  });
  agent.on('tool_result', ({ result }) => {
    spin.stop();
    state.gap = true;
    write(chalk.dim('  │ ') + (result.ok ? chalk.green('✓') : chalk.red('✗')) + ' ' + chalk.dim(result.meta || '') + '\n');
    const lines = String(result.output || '').split('\n').filter((l) => l.trim() !== '');
    for (const l of lines.slice(0, 3)) write(chalk.dim('  │   ' + l) + '\n');
    if (lines.length > 3) write(chalk.dim('  │   … 还有 ' + (lines.length - 3) + ' 行\n'));
  });
  agent.on('notice', (m) => { spin.stop(); write(chalk.yellow('  ' + m + '\n')); });
  // confirm mode: ask on the same input line; the answer is not a new message.
  agent.on('approve', (info) => {
    spin.stop();
    awaiting = info;
    const brief = briefOf(info.args, 90);
    write('\n' + chalk.yellow('  ? ') + chalk.bold(info.name) + (brief ? '  ' + chalk.dim(brief) : '') + '\n');
    if (isTTY) {
      rl.setPrompt(chalk.dim('    允许执行吗？(y/N) '));
      rl.prompt(true);
    } else {
      write(chalk.dim('    允许执行吗？(y/N) '));
    }
  });
  agent.on('end', ({ done, summary, limited, auto, memory }) => {
    awaiting = null;
    spin.stop();
    // One summary line per run: steps and elapsed time.
    const sec = Math.max(0, Math.round((Date.now() - (state.runStart || Date.now())) / 1000));
    const took = sec < 60 ? sec + 's' : Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
    const tally = chalk.dim(' · ' + (state.steps ? state.steps + ' 步 · ' : '') + took);
    if (!done) {
      if (limited) write(chalk.yellow('  已到步数上限（' + agent.maxSteps + '），需要的话让我继续。') + tally + '\n\n');
      if (summary) {
        write(chalk.yellow('  ⚠ 没走 finish，先交出已有结果：') + '\n\n');
        renderer.reset(); renderer.push(summary + '\n'); renderer.flush();
      }
      write('\n');
      return;
    }
    write('\n' + chalk.green(auto ? '  ✔ 完成（没走 finish，最后一段正文当结论）' : '  ✔ 完成') + tally + '\n');
    renderer.reset(); renderer.push(summary + '\n'); renderer.flush();
    if (limited) write(chalk.yellow('    已到步数上限（' + agent.maxSteps + '），这只是它交出的阶段结果\n'));
    if (memory && memory.added) write(chalk.dim('    记忆 +' + memory.added + ' 条' + (memory.skipped ? '，跳过重复 ' + memory.skipped + ' 条' : '') + '\n'));
    else if (memory && memory.error) write(chalk.yellow('    记忆没写进去：' + memory.error + '（细节搬 topics/，索引只留指针再写）\n'));
    else if (memory && memory.skipped) write(chalk.dim('    记忆已记过这 ' + memory.skipped + ' 条，没重复写\n'));
    write('\n');
  });
  agent.on('aborted', () => { awaiting = null; spin.stop(); renderer.reset(); write(chalk.yellow('  已中断\n')); });
  agent.on('error', (err) => { awaiting = null; spin.stop(); renderer.reset(); write(chalk.red('  出错：' + err.message + '\n')); });

  // ── 命令 ────────────────────────────────────────────────────
  const listSessions = async () => (await agent.listSessions()).map((s, i) => ({ ...s, index: i + 1 }));
  function pick(list, arg) {
    const a = String(arg || '').trim();
    if (/^\d+$/.test(a)) return list.filter((s) => s.index === Number(a));
    const exact = list.filter((s) => s.id === a);
    return exact.length ? exact : list.filter((s) => s.id.startsWith(a) || s.id.endsWith(a));
  }
  const say = (color, label, text) => write(color(label + '│ ') + oneLine(text, 200) + '\n');

  // ── 模型与服务商 ────────────────────────────────────────────
  function flatModels() {
    const flat = [];
    for (const provider of catalog(agent.miniDir).providers) {
      for (const model of provider.models) flat.push({ provider, model });
    }
    return flat;
  }

  function resolveModels(flat, ref) {
    const a = String(ref || '').trim();
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= flat.length) return [flat[n - 1]];
    const slash = a.indexOf('/');
    const providerName = slash > 0 ? a.slice(0, slash) : '';
    const modelName = slash > 0 ? a.slice(slash + 1) : a;
    const exact = flat.filter(
      (it) => it.model.name === modelName && (!providerName || it.provider.name === providerName || it.provider.id === providerName)
    );
    if (exact.length || !modelName) return exact;
    const q = modelName.toLowerCase();
    return flat.filter((it) => it.model.name.toLowerCase().includes(q));
  }

  function resolveProviders(ref) {
    const list = catalog(agent.miniDir).providers;
    const a = String(ref || '').trim();
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= list.length) return [list[n - 1]];
    return list.filter((p) => p.name === a || p.id === a);
  }

  /** Keep agent.config in step with the registry after add / delete / edit. */
  async function ensureCurrentModel() {
    const reg = catalog(agent.miniDir);
    if (!reg.current) {
      write(chalk.yellow('  现在没有可用模型了，先 /provider add 或 /model add\n'));
      return false;
    }
    if (reg.current.provider === agent.config.providerId && reg.current.model === agent.config.model) return true;
    const r = await agent.setModel(reg.current.model, reg.current.provider);
    if (r.ok) write(chalk.dim('  已切到 ' + reg.current.model + '\n'));
    return r.ok;
  }

  /** Apply edited endpoint values when the changed provider is the active one. */
  function applyProvider(provider) {
    if (agent.config.source === 'env' || agent.config.providerId !== provider.id) return;
    agent.config.baseURL = provider.baseURL;
    agent.config.apiKey = provider.apiKey;
    agent.config.providerName = provider.name;
  }

  function renderModels() {
    const flat = flatModels();
    if (!flat.length) {
      return write(chalk.dim('  还没有模型。用 /model add <id>，或到网页「设置 → 模型」添加。\n'));
    }
    write('\n' + chalk.bold('  模型') + '\n');
    write(chalk.dim('  /model 打开选择 · /model <关键字> 直接筛 · add <id> · del <编号>') + '\n');
    const tok = (n) => (n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));
    const LIMIT = 20;
    let shown = 0;
    let group = '';
    for (let i = 0; i < flat.length && shown < LIMIT; i++) {
      const it = flat[i];
      const active = it.provider.id === agent.config.providerId && it.model.name === agent.config.model;
      if (it.provider.id !== group) {
        group = it.provider.id;
        write('  ' + chalk.dim(it.provider.name) + (group === agent.config.providerId ? chalk.green('  ● 当前') : '') + '\n');
      }
      const bits = [];
      if (it.model.context) bits.push(tok(it.model.context) + ' 窗口');
      if (it.model.output) bits.push(tok(it.model.output) + ' 输出');
      if (it.model.toolCall === false) bits.push('无工具');
      if (it.model.vision === false) bits.push('无视觉');
      write(
        '    ' + chalk.dim('[' + (i + 1) + '] ') + (active ? chalk.green('● ') : '  ') + chalk.cyan(it.model.name) +
          (bits.length ? chalk.dim('  ' + bits.join(' · ')) : '') + '\n'
      );
      shown++;
    }
    if (flat.length > shown) write(chalk.dim('    … 还有 ' + (flat.length - shown) + ' 个，用 /model <关键字> 过滤\n'));
    return write(chalk.dim('  服务商用 /provider 管理 · /model add /model del\n\n'));
  }

  function addModel(spec) {
    const reg = catalog(agent.miniDir);
    let provider = reg.providers.find((p) => p.id === agent.config.providerId) || reg.providers[0];
    let name = String(spec || '').trim();
    const slash = name.indexOf('/');
    if (slash > 0) {
      const found = reg.providers.find((p) => p.name === name.slice(0, slash) || p.id === name.slice(0, slash));
      if (found) {
        provider = found;
        name = name.slice(slash + 1);
      }
    }
    if (!provider) return write(chalk.yellow('  还没有服务商。先 /provider add <名称> <地址> [密钥]\n'));
    if (!name) return write(chalk.yellow('  用法：/model add <模型 id>，或 /model add <服务商>/<模型 id>\n'));
    const r = saveModelEntry(agent.miniDir, provider.id, { name });
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    return write(chalk.green('  已添加 ') + provider.name + ' · ' + name + '\n');
  }

  async function delModel(ref) {
    if (!String(ref || '').trim()) return write(chalk.yellow('  用法：/model del <编号 | 模型名>\n'));
    const flat = flatModels();
    const hits = resolveModels(flat, ref);
    if (!hits.length) return write(chalk.yellow('  没有这个模型：' + (ref || '') + '\n'));
    if (hits.length > 1) {
      write(chalk.yellow('  匹配到 ' + hits.length + ' 个，写编号或更精确的名字：\n'));
      for (const it of hits.slice(0, 15)) write(chalk.dim('    [' + (flat.indexOf(it) + 1) + '] ' + it.provider.name + '/' + it.model.name + '\n'));
      if (hits.length > 15) write(chalk.dim('    … 共 ' + hits.length + ' 个\n'));
      return;
    }
    const hit = hits[0];
    const r = deleteModelEntry(agent.miniDir, hit.provider.id, hit.model.name);
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    await ensureCurrentModel();
    return write(chalk.green('  已删除 ') + hit.provider.name + ' · ' + hit.model.name + '\n');
  }

  function renderProviders() {
    const reg = catalog(agent.miniDir);
    if (!reg.providers.length) {
      return write(chalk.dim('  还没有服务商。/provider add <名称> <地址> [密钥]\n'));
    }
    write('\n' + chalk.bold('  服务商') + chalk.dim('   /provider test|fetch|del <编号> · set <编号> name= url= key=') + '\n');
    reg.providers.forEach((p, i) => {
      const on = p.id === agent.config.providerId;
      write(
        '  ' + chalk.dim('[' + (i + 1) + '] ') + (on ? chalk.green('● ') : '  ') + chalk.cyan(p.name) +
          chalk.dim('  ' + p.baseURL) + '\n' +
          '      ' + chalk.dim((p.apiKey ? '有密钥' : '无密钥') + ' · ' + p.models.length + ' 个模型' + (on ? ' · 正在用' : '')) + '\n'
      );
    });
    return write('\n');
  }

  function addProvider(args) {
    const [name, baseURL, apiKey] = String(args || '').trim().split(/\s+/);
    if (!name || !baseURL) return write(chalk.yellow('  用法：/provider add <名称> <地址> [密钥]\n'));
    const r = saveProvider(agent.miniDir, { name, baseURL, apiKey: apiKey || '' });
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    const idx = catalog(agent.miniDir).providers.findIndex((p) => p.id === r.provider.id) + 1;
    return write(chalk.green('  已添加服务商 ') + r.provider.name + chalk.dim(' · /provider fetch ' + idx + ' 拉模型\n'));
  }

  async function setProvider(args) {
    const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return write(chalk.yellow('  用法：/provider set <编号> name= url= key=\n'));
    const ref = parts.shift();
    const hits = resolveProviders(ref);
    if (hits.length !== 1) {
      return write(chalk.yellow(hits.length ? '  编号或名称更精确些\n' : '  没有这个服务商：' + (ref || '') + '\n'));
    }
    const p = hits[0];
    const patch = {};
    for (const tok of parts) {
      const eq = tok.indexOf('=');
      if (eq < 0) continue;
      const key = tok.slice(0, eq).toLowerCase();
      const value = tok.slice(eq + 1);
      if (key === 'name') patch.name = value;
      else if (key === 'url' || key === 'baseurl') patch.baseURL = value;
      else if (key === 'key' || key === 'apikey') patch.apiKey = value;
    }
    if (!Object.keys(patch).length) return write(chalk.yellow('  用法：/provider set <编号> name= url= key=\n'));
    const r = saveProvider(agent.miniDir, { id: p.id, name: p.name, baseURL: p.baseURL, ...patch });
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    applyProvider(r.provider);
    await ensureCurrentModel();
    return write(chalk.green('  已更新服务商 ') + r.provider.name + '\n');
  }

  async function delProvider(ref) {
    if (!String(ref || '').trim()) return write(chalk.yellow('  用法：/provider del <编号 | 名称>\n'));
    const hits = resolveProviders(ref);
    if (hits.length !== 1) {
      return write(chalk.yellow(hits.length ? '  编号或名称更精确些\n' : '  没有这个服务商：' + (ref || '') + '\n'));
    }
    const p = hits[0];
    const r = deleteProvider(agent.miniDir, p.id);
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    await ensureCurrentModel();
    return write(chalk.green('  已删除服务商 ') + p.name + '\n');
  }

  async function testProvider(ref) {
    if (!String(ref || '').trim()) return write(chalk.yellow('  用法：/provider test <编号 | 名称>\n'));
    const hits = resolveProviders(ref);
    if (hits.length !== 1) {
      return write(chalk.yellow(hits.length ? '  编号或名称更精确些\n' : '  没有这个服务商：' + (ref || '') + '\n'));
    }
    const p = hits[0];
    write(chalk.dim('  测试 ' + p.baseURL + ' …\n'));
    try {
      const r = await listRemoteModels(p.baseURL, p.apiKey);
      return write(chalk.green('  连接正常') + chalk.dim(' · ' + r.names.length + ' 个模型 · ' + r.ms + 'ms\n'));
    } catch (err) {
      return write(chalk.red('  连接失败：' + (err?.message || String(err)) + '\n'));
    }
  }

  async function fetchProvider(ref) {
    if (!String(ref || '').trim()) return write(chalk.yellow('  用法：/provider fetch <编号 | 名称>\n'));
    const hits = resolveProviders(ref);
    if (hits.length !== 1) {
      return write(chalk.yellow(hits.length ? '  编号或名称更精确些\n' : '  没有这个服务商：' + (ref || '') + '\n'));
    }
    const p = hits[0];
    write(chalk.dim('  拉取 ' + p.baseURL + ' …\n'));
    try {
      const r = await listRemoteModels(p.baseURL, p.apiKey);
      const added = addModels(agent.miniDir, p.id, r.names);
      if (!added.ok) return write(chalk.yellow('  ' + added.reason + '\n'));
      await ensureCurrentModel();
      return write(
        chalk.green('  新增 ' + added.added + ' 个模型') +
          chalk.dim(' · 接口共 ' + r.names.length + ' 个 · 现有 ' + added.total + ' 个\n')
      );
    } catch (err) {
      return write(chalk.red('  拉取失败：' + (err?.message || String(err)) + '\n'));
    }
  }

  // ── 设置 ────────────────────────────────────────────────────
  function renderSettings() {
    const eff = limits(agent.miniDir);
    write('\n' + chalk.bold('  设置') + chalk.dim('   /set 键=值 改一项 · /set reset 键 回默认') + '\n');
    for (const [key, label] of SETTINGS_UI) {
      const rule = RULES[key];
      const range = rule ? rule.min + '~' + rule.max : key === 'visionModel' ? '文本' : 'on / off';
      const src = eff.sources[key] || 'default';
      const tag = src === 'env' ? chalk.yellow('环境变量') : src === 'file' ? chalk.cyan('已改') : chalk.dim('默认');
      write(
        '  ' +
          chalk.cyan(key + '=' + fmtValue(eff[key])) +
          chalk.dim(' · ' + label + ' · ' + range + ' · ') +
          tag +
          '\n'
      );
    }
    return write('\n');
  }

  function handleSet(arg) {
    const text = String(arg || '').trim();
    if (!text) return renderSettings();
    const reset = /^reset\b/i.test(text);
    const body = reset ? text.replace(/^reset\b/i, '').trim() : text;
    const eq = body.indexOf('=');
    if (!reset && eq < 0) return write(chalk.yellow('  用法：/set 键=值（/set 看全部，/set reset 键 回默认）\n'));
    const key = (reset ? body : body.slice(0, eq)).trim();
    if (!SETTINGS_UI.some(([k]) => k === key)) {
      return write(chalk.yellow('  没有这项：' + (key || '（空）') + '\n') + chalk.dim('  可改：' + SETTINGS_UI.map(([k]) => k).join(' ') + '\n'));
    }
    let value;
    if (reset) value = DEFAULTS[key];
    else {
      const parsed = parseSetting(key, body.slice(eq + 1));
      if (parsed.error) return write(chalk.yellow('  ' + parsed.error + '\n'));
      value = parsed.value;
    }
    const r = saveSettings(agent.miniDir, { [key]: value });
    if (!r.ok) return write(chalk.yellow('  没存上：' + r.reason + '\n'));
    agent.applySettings(); // 步数上限、过滤开关、工具集当场更新，不用等下一轮开头
    const eff = limits(agent.miniDir);
    write(chalk.green('  已设 ') + key + ' = ' + fmtValue(value) + (reset ? chalk.dim('（回默认）') : '') + '\n');
    if (eff.sources[key] === 'env') write(chalk.yellow('  这一项被环境变量钉住，实际仍按 ' + fmtValue(eff[key]) + ' 生效\n'));
    return write(chalk.dim('  下一轮开始生效\n'));
  }

  function renderRounds(list, offset) {
    for (const [i, round] of list.entries()) {
      write(chalk.dim('  ── 第 ' + (offset + i + 1) + ' 轮 · ' + timeOf(round[0]?.ts) + ' ──\n'));
      for (const ev of round) {
        if (ev.type === 'user') say(chalk.cyan, '  你  ', ev.content);
        else if (ev.type === 'assistant') {
          const m = ev.message || {};
          if (String(m.content || '').trim()) say(chalk.gray, '  助手', m.content);
          for (const c of m.tool_calls || []) {
            const brief = briefOf(argsOf(c.function?.arguments), 50);
            write(chalk.dim('  调用│ ') + (ICON[c.function?.name] || '•') + ' ' + (c.function?.name || '?') + (brief ? chalk.dim('  ' + brief) : '') + '\n');
          }
        }
      }
    }
  }

  async function handleCommand(text) {
    const cmd = text.split(/\s+/)[0];
    const arg = text.slice(cmd.length).trim();
    if (cmd === '/exit' || cmd === '/quit') return shutdown();
    if (cmd === '/new') {
      await agent.newSession();
      return write(chalk.dim('  已开新会话，旧的还在，用 /sessions 找。\n'));
    }
    if (cmd === '/sessions') {
      const list = await listSessions();
      if (!list.length) return write(chalk.dim('  还没有会话。\n'));
      write('\n' + chalk.bold('  会话') + chalk.dim('  /resume <编号> 切换') + '\n');
      for (const s of list) write('  ' + (s.id === agent.session.id ? chalk.green('●') + ' ' : '  ') + chalk.dim('[' + s.index + '] ') + chalk.cyan(s.id.length > 12 ? s.id.slice(11, 23) : s.id) + '  ' + (s.title ? oneLine(s.title, 26) : chalk.dim('（无标题）')) + chalk.dim('  ' + s.count + ' 条 · ' + timeOf(s.updatedAt)) + '\n');
      return write('\n');
    }
    if (cmd === '/history') {
      const all = rounds();
      if (!all.length) return write(chalk.dim('  这个会话还没有对话。\n'));
      const slice = all.slice(-Math.min(50, Math.max(1, Number(arg) || 6)));
      write(chalk.dim('  ' + (slice.length < all.length ? '最近 ' + slice.length + ' / 共 ' + all.length + ' 轮' : '共 ' + all.length + ' 轮') + '\n'));
      return renderRounds(slice, all.length - slice.length);
    }
    if (cmd === '/resume') {
      if (!arg) return write(chalk.yellow('  用法：/resume <编号 | id 后缀 | id>\n'));
      const hits = pick(await listSessions(), arg);
      if (!hits.length) return write(chalk.yellow('  没有这个会话：' + arg + '\n'));
      if (hits.length > 1) {
        write(chalk.yellow('  匹配到 ' + hits.length + ' 个会话，写得更精确些：\n'));
        for (const h of hits) write(chalk.dim('    [' + h.index + '] ' + h.id + '  ' + (h.title || '') + '\n'));
        return;
      }
      const r = await agent.resume(hits[0].id);
      if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
      write(chalk.dim('  已恢复到 [' + hits[0].index + '] ' + r.id + ' · ' + rounds().length + ' 轮' + (r.title ? ' · ' + r.title : '') + '\n'));
      const all = rounds();
      renderRounds(all.slice(-3), Math.max(0, all.length - 3));
      return write('\n');
    }
    if (cmd === '/model') {
      const flat = flatModels();
      if (!flat.length) return write(chalk.dim('  还没有模型。用 /model add <id>，或到网页「设置 → 模型」添加。\n'));
      if (!arg) return openPicker('');
      const sub = arg.split(/\s+/)[0].toLowerCase();
      if (sub === 'add') return addModel(arg.slice(3).trim());
      if (sub === 'del' || sub === 'rm') return delModel(arg.slice(sub.length).trim());
      if (sub === 'list' || sub === 'ls') return renderModels();
      const hits = resolveModels(flat, arg);
      if (!hits.length) return write(chalk.yellow('  没有这个模型：' + arg + '\n'));
      if (hits.length === 1) return switchToModel(hits[0]);
      return openPicker(arg);
    }
    if (cmd === '/provider') {
      if (!arg) return renderProviders();
      const sub = arg.split(/\s+/)[0].toLowerCase();
      const rest = arg.slice(sub.length).trim();
      if (sub === 'add') return addProvider(rest);
      if (sub === 'set') return setProvider(rest);
      if (sub === 'del' || sub === 'rm') return delProvider(rest);
      if (sub === 'test') return testProvider(rest);
      if (sub === 'fetch') return fetchProvider(rest);
      if (sub === 'list' || sub === 'ls') return renderProviders();
      return write(chalk.yellow('  /provider [add|set|del|test|fetch] …\n'));
    }
    if (cmd === '/set') return handleSet(arg);
    const guess = COMMANDS.find((k) => k.startsWith(cmd));
    write(chalk.yellow('  未知命令：' + cmd + (guess ? '，你是不是想输入 ' + guess + '？' : '') + '\n') + chalk.dim('  可用：' + COMMANDS.join(' · ') + '\n'));
  }

  // ── 输入 ────────────────────────────────────────────────────
  const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

  /** Copy a file into the session directory under a free name. */
  async function copyInto(src, dir) {
    const base = path.basename(src);
    if (path.resolve(path.dirname(src)) === path.resolve(dir)) return base;
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length) || 'image';
    await fs.mkdir(dir, { recursive: true });
    for (let i = 0; i < 1000; i++) {
      const name = i ? stem + '-' + i + ext : base;
      if (!(await exists(path.join(dir, name)))) {
        await fs.copyFile(src, path.join(dir, name));
        return name;
      }
    }
    return '';
  }

  /**
   * A line holding nothing but an image path becomes an attachment: pasting a
   * screenshot into the terminal hands over its path, not the pixels.
   */
  async function collectImages(text, dir) {
    const keep = [];
    const images = [];
    for (const raw of text.split('\n')) {
      const cand = raw
        .trim()
        .replace(/^\[图片\]\s*/, '')
        .replace(/^["']|["']$/g, '')
        .trim();
      if (!IMAGE_EXT.test(cand)) {
        keep.push(raw);
        continue;
      }
      let src = '';
      for (const base of [dir, process.cwd()]) {
        const p = path.isAbsolute(cand) ? cand : path.resolve(base, cand);
        if (await exists(p)) {
          src = p;
          break;
        }
      }
      const name = src ? await copyInto(src, dir) : '';
      if (name) images.push({ name });
      else keep.push(raw);
    }
    return { text: keep.join('\n').trim(), images };
  }

  /** Keep the terminal tab in step with the active model. */
  function setTitle() {
    if (!isTTY) return;
    out.write('\x1b]0;bareloop · ' + (agent.config.model || '') + '\x07');
  }

  function shortModel(name) {
    const s = String(name || '');
    return s.length <= 42 ? s : s.slice(0, 20) + '…' + s.slice(-20);
  }

  function renderPicker(flat, query) {
    const hits = query ? resolveModels(flat, query) : flat;
    const LIMIT = 12;
    write('\n' + chalk.bold('  选择模型') + chalk.dim('   编号直接切 · 关键字继续筛 · 回车取消') + '\n');
    if (!hits.length) {
      write(chalk.yellow('  没有匹配的模型\n'));
      return;
    }
    let group = '';
    for (const it of hits.slice(0, LIMIT)) {
      const idx = flat.indexOf(it) + 1;
      if (it.provider.id !== group) {
        group = it.provider.id;
        write('  ' + chalk.dim(it.provider.name) + '\n');
      }
      const on = it.provider.id === agent.config.providerId && it.model.name === agent.config.model;
      write('    ' + chalk.dim('[' + idx + '] ') + (on ? chalk.green('● ') : '  ') + chalk.cyan(it.model.name) + '\n');
    }
    if (hits.length > LIMIT) write(chalk.dim('    … 还有 ' + (hits.length - LIMIT) + ' 个，继续输入关键字\n'));
  }

  function openPicker(query) {
    const flat = flatModels();
    if (!flat.length) {
      write(chalk.dim('  还没有模型。用 /model add <id>，或到网页「设置 → 模型」添加。\n'));
      return;
    }
    picker = { query: String(query || '') };
    renderPicker(flat, picker.query);
  }

  async function switchToModel(hit) {
    if (hit.provider.id === agent.config.providerId && hit.model.name === agent.config.model) {
      return write(chalk.dim('  已经在用 ' + hit.model.name + '\n'));
    }
    const r = await agent.setModel(hit.model.name, hit.provider.id);
    if (!r.ok) return write(chalk.yellow('  ' + r.reason + '\n'));
    setTitle();
    return write(chalk.dim('  已切到 ' + hit.provider.name + ' · ' + hit.model.name + '\n'));
  }

  const promptText = () => {
    if (picker) {
      return '  ' + chalk.dim('模型') + (picker.query ? ' ' + chalk.cyan(picker.query) : '') + chalk.cyan.bold(' › ');
    }
    return '  ' + chalk.dim(shortModel(agent.config.model)) + ' ' + chalk.cyan.bold('› ');
  };

  function backToPrompt() {
    state.running = false; state.controller = null;
    if (state.closed) return;
    if (state.closing) return shutdown();
    if (queue.length) return dispatch(queue.shift());
    rl.setPrompt(promptText()); rl.prompt(true);
  }
  async function handleLine(raw) {
    const text = raw.trim();

    /* A pending approval owns the input line; drop any open picker. */
    if (awaiting) {
      picker = null;
      const ok = /^(y|yes|是|好|允许|ok)$/i.test(text);
      agent.answerApproval(awaiting.id, ok);
      awaiting = null;
      write(ok ? chalk.green('    已允许\n') : chalk.red('    已拒绝\n'));
      if (ok) spin.start('执行中');
      else { rl.setPrompt(promptText()); rl.prompt(true); }
      return;
    }

    /* Model picker: a number switches, a keyword filters, empty cancels. */
    if (picker) {
      if (!text) {
        picker = null;
        write(chalk.dim('  已取消\n'));
        return backToPrompt();
      }
      const flat = flatModels();
      if (/^\d+$/.test(text)) {
        const hit = flat[Number(text) - 1];
        if (!hit) {
          write(chalk.yellow('  没有这个编号\n'));
          renderPicker(flat, picker.query);
          return backToPrompt();
        }
        picker = null;
        if (isTTY) write('\n');
        await switchToModel(hit);
        return backToPrompt();
      }
      if (text.startsWith('/')) {
        picker = null;
        if (isTTY) write('\n');
        await handleCommand(text);
        return backToPrompt();
      }
      const hits = resolveModels(flat, text);
      if (hits.length === 1) {
        picker = null;
        if (isTTY) write('\n');
        await switchToModel(hits[0]);
        return backToPrompt();
      }
      picker.query = text;
      renderPicker(flat, text);
      return backToPrompt();
    }

    if (!text) return backToPrompt();
    if (isTTY) write('\n');
    if (text.startsWith('/')) { await handleCommand(text); return backToPrompt(); }
    if (state.running) {
      queue.push(text);
      return write(chalk.dim('  已排队，当前目标结束后发送：' + oneLine(text, 40) + '\n'));
    }
    const job = await collectImages(text, agent.workDir);
    if (!job.text && !job.images.length) return backToPrompt();
    if (job.images.length) write(chalk.dim('  附上 ' + job.images.length + ' 张图片\n'));
    state.running = true;
    state.steps = 0;
    state.runStart = Date.now();
    state.controller = new AbortController();
    try {
      await agent.run(job.text, { signal: state.controller.signal, images: job.images });
    } finally {
      backToPrompt();
    }
  }
  function dispatch(line) {
    handleLine(line).catch((err) => {
      spin.stop();
      write(chalk.red('  出错：' + (err && err.message ? err.message : String(err)) + '\n'));
      backToPrompt();
    });
  }
  rl.on('line', (line) => dispatch(line));
  rl.on('SIGINT', () => {
    if (state.running && state.controller) return state.controller.abort();
    const now = Date.now();
    if (now - state.lastCtrlC < 2000) return shutdown();
    state.lastCtrlC = now;
    write(chalk.dim('\n  再按一次 Ctrl+C 退出，或输入 /exit\n'));
    backToPrompt();
  });
  async function shutdown() {
    if (state.closed) return;
    if (state.running) { state.closing = true; return; }
    state.closed = true;
    spin.stop();
    out.write(chalk.dim('\n  再见。\n'));
    rl.close();
    input.pause();
    out.write('', () => process.exit(0));
  }
  rl.on('close', () => shutdown());

  // ── 启动 ────────────────────────────────────────────────────
  // Display paths relative to the launch directory.
  const rel = (p) => {
    const s = String(p || '');
    return s.startsWith(cwd + path.sep) ? s.slice(cwd.length + 1) : s;
  };
  out.write('\n' + chalk.bold.cyan('  bareloop') + '\n');
  out.write(chalk.dim('  ' + '─'.repeat(46)) + '\n');
  out.write(chalk.dim('  目录  ') + rel(today.dir) + '\n');
  out.write(chalk.dim('  笔记  ') + rel(agent.notebookFile || path.join(cwd, 'notebook')) + '\n');
  out.write(
    chalk.dim('  会话  ') +
      (session.restored
        ? '已恢复 · ' + rounds().length + ' 轮 · ' + (session.id.length > 23 ? session.id.slice(11, 23) : session.id) + (session.title ? ' · ' + oneLine(session.title, 20) : '')
        : '新会话') +
      '\n'
  );
  if (session.legacy && session.legacy.converted) out.write(chalk.dim('  迁移  ') + '已把 ' + session.legacy.converted + ' 个旧格式会话转成追加日志' + '\n');
  out.write(chalk.dim('  命令  ') + COMMANDS.join(' ') + chalk.dim(' · Ctrl+C 中断') + '\n\n');
  setTitle();
  rl.setPrompt(promptText());
  rl.prompt();
}

// ── src/index.js ──
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const setup = await runSetup();
  if (!setup.ok) {
    process.exitCode = 1;
  } else {
    startRepl().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
  }
}
