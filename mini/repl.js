import readline from 'node:readline';
import path from 'node:path';
import chalk from 'chalk';
import { Agent } from './agent.js';
import { loadConfig } from './config.js';
import { createLineRenderer } from './render.js';
import { oneLine, briefOf } from './util.js';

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
const COMMANDS = ['/new', '/sessions', '/resume', '/history', '/exit'];

const timeOf = (ts) => { const d = new Date(ts); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); };
// 会话文件里 tool_calls 的 arguments 是原始 JSON 字符串，取摘要前先解一次，解不开就当没有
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
  const queue = [];
  const rl = readline.createInterface({ input, output: out, prompt: '', historySize: 500 });
  const rounds = () => roundsOf(agent.session.events).filter((r) => r.some((e) => e.type === 'user'));

  // 加载动画：只擦自己那一行；非 TTY 或用户在打字时不动屏幕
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

  // 动态输出都走这里：动画先让位；用户正在打字时，输出完再把输入行画回最下面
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
  // 「需要确认」档位：停下来问一句，回答走同一个输入行，不当成新消息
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
    spin.stop();
    // 一轮结束给一行账：几步、多久。省得为了看耗时往上翻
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
  agent.on('aborted', () => { spin.stop(); renderer.reset(); write(chalk.yellow('  已中断\n')); });
  agent.on('error', (err) => { spin.stop(); renderer.reset(); write(chalk.red('  出错：' + err.message + '\n')); });

  // ── 命令 ────────────────────────────────────────────────────
  const listSessions = async () => (await agent.listSessions()).map((s, i) => ({ ...s, index: i + 1 }));
  function pick(list, arg) {
    const a = String(arg || '').trim();
    if (/^\d+$/.test(a)) return list.filter((s) => s.index === Number(a));
    const exact = list.filter((s) => s.id === a);
    return exact.length ? exact : list.filter((s) => s.id.startsWith(a) || s.id.endsWith(a));
  }
  const say = (color, label, text) => write(color(label + '│ ') + oneLine(text, 200) + '\n');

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
    const guess = COMMANDS.find((k) => k.startsWith(cmd));
    write(chalk.yellow('  未知命令：' + cmd + (guess ? '，你是不是想输入 ' + guess + '？' : '') + '\n') + chalk.dim('  可用：' + COMMANDS.join(' · ') + '\n'));
  }

  // ── 输入 ────────────────────────────────────────────────────
  const promptText = () => {
    const title = agent.session.title();
    const n = rounds().length;
    return chalk.dim('  ' + (title ? oneLine(title, 14) : '新会话') + (n ? ' · ' + n + ' 轮' : '')) + chalk.cyan.bold(' › ');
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
    if (awaiting) {
      const ok = /^(y|yes|是|好|允许|ok)$/i.test(text);
      agent.answerApproval(awaiting.id, ok);
      awaiting = null;
      write(ok ? chalk.green('    已允许\n') : chalk.red('    已拒绝\n'));
      if (ok) spin.start('执行中');
      else { rl.setPrompt(promptText()); rl.prompt(true); }
      return;
    }
    if (!text) return backToPrompt();
    if (isTTY) write('\n');
    if (text.startsWith('/')) { await handleCommand(text); return backToPrompt(); }
    if (state.running) {
      queue.push(text);
      return write(chalk.dim('  已排队，当前目标结束后发送：' + oneLine(text, 40) + '\n'));
    }
    state.running = true;
    state.steps = 0;
    state.runStart = Date.now();
    state.controller = new AbortController();
    try {
      await agent.run(text, { signal: state.controller.signal });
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
  // 路径都相对启动目录显示：原本一行一个绝对路径，前面一截每次都一样，白占宽度
  const rel = (p) => {
    const s = String(p || '');
    return s.startsWith(cwd + path.sep) ? s.slice(cwd.length + 1) : s;
  };
  out.write('\n' + chalk.bold.cyan('  mini agent') + '   ' + chalk.cyan(config.model) + '\n');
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
  rl.setPrompt(promptText());
  rl.prompt();
}
