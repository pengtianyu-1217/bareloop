import { streamChat } from './llm.js';

/**
 * 上下文入口过滤：工具结果在写进会话之前先压一遍。
 *
 * 位置是这套东西的关键——只做「入口」，不动历史。历史一旦发出去就不再改，
 * 前缀缓存才不会被我方自己打断（改一个字节，后面整段按原价重算）。
 *
 * 三层：
 *   1. 行级整理：去控制符、折叠空行、相邻重复行只记次数、超长行保头保尾。
 *   2. 超预算时按「首 / 关键行 / 末」三段保留，并写明省略了多少行。
 *   3. 模型层 extract()：工程层压不动的大结果，花一次调用抽出「会影响下一步动作」的事实。
 *
 * 为什么不是单纯截断：实测 netstat 查 UDP 443 那次，一段只有几行关键信息、其余是表头的结果
 * 被整段压掉，模型据此误判「参数没生效」，多绕两轮。判断依据那行必须留下，
 * 而且要说清还丢了什么——模型才知道该不该去读完整输出。
 */

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
// 「这一行可能是判断依据」的判据。宁可多留几行，也不要整段丢掉结论。
const KEY_LINE = /(error|fail|失败|错误|拒绝|denied|refus|timeout|timed out|超时|not found|找不到|no such|cannot|无法|unreachable|reset|closed|blocked|warning|警告|退出码|exit code|\bport\b|端口)/i;
// 第二档：地址、端口和连接状态。netstat 查 UDP 443 那次被压掉的正是这种行——
// 它不带 error，也没有 port 字样，却是当时唯一的判断依据。第二档只在第一档取完
// 预算之后才用，免得一堆带时间戳的普通行把真正的报错挤出去。
const ADDR_LINE = /(\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|\]:\d{1,5}\b|\b(?:LISTEN|LISTENING|ESTABLISHED|TIME_WAIT|SYN_SENT|CLOSE_WAIT|UDP|TCP)\b)/i;
const LINE_LIMIT = 400; // 单行超过这么长就保头保尾：错误信息常在行尾
const SHARES = [0.3, 0.35, 0.35]; // 首 / 关键 / 末 的字符预算比例

function renderLine(row, tally) {
  let line = row.t;
  if (line.length > LINE_LIMIT) {
    line = line.slice(0, 300) + '…' + line.slice(-80);
    tally.long += 1; // 这种行也是丢内容，得在说明里交代
  }
  if (row.n > 1) line += '（×' + row.n + '）';
  return line;
}

/**
 * 工程层：确定性压缩。同样的输入永远得到同样的输出，缓存友好。
 * 返回 { text, meta }：meta 为 null 表示一个字都没丢。
 */
export function compress(text, maxChars) {
  const raw = String(text ?? '');
  const cap = Math.max(400, Number(maxChars) || 6000);
  const src = raw.replace(ANSI, '').replace(/\r\n?/g, '\n');

  // 折叠：连续空行留一个；相邻完全相同的行只留一行并记次数（进度条、重复告警）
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
    return { text: joined, meta: tally.long ? { chars: raw.length, lines: ls.length, head: 0, key: 0, tail: 0, omitted: 0, long: tally.long } : null };
  }

  const budget = [Math.floor(cap * SHARES[0]), Math.floor(cap * SHARES[1]), Math.floor(cap * SHARES[2])];
  const head = [];
  let used = 0;
  for (let i = 0; i < ls.length; i++) {
    head.push(i);
    used += ls[i].length + 1;
    if (used >= budget[0]) break;
  }
  const headEnd = head[head.length - 1];

  const tail = [];
  used = 0;
  for (let i = ls.length - 1; i > headEnd; i--) {
    tail.unshift(i);
    used += ls[i].length + 1;
    if (used >= budget[2]) break;
  }
  const tailStart = tail.length ? tail[0] : ls.length;

  // 两档取关键行：先报错/超时，再地址/连接状态。都是确定性的顺序，缓存友好。
  const strong = [];
  const weak = [];
  for (let i = headEnd + 1; i < tailStart; i++) {
    if (KEY_LINE.test(ls[i])) strong.push(i);
    else if (ADDR_LINE.test(ls[i])) weak.push(i);
  }

  // 弱候选先按「形状」去重：数字抹成 #，同形状的只留第一行并记次数。
  // netstat 那种几百行 127.0.0.x:40xxx 会塌成一行，而 0.0.0.0:443 是另一种形状，
  // 因此活了下来——它正是当初被压掉、害模型误判「参数没生效」的那一行。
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
  const takeKey = (list) => {
    if (!list.length) return;
    let need = 0;
    for (const e of list) need += cost(e);
    const room = budget[1] - used;
    if (room <= 0) return;
    if (need <= room) {
      for (const e of list) {
        key.push(e);
        used += cost(e);
      }
      return;
    }
    // 还是装不下就等距抽，不取最早那几行：长表里要看的那一排往往不在开头，
    // 每次都取开头等于每次都看同一批无关行。
    const avg = Math.max(1, Math.round(need / list.length));
    const picks = Math.max(1, Math.floor(room / avg));
    const step = list.length / picks;
    for (let n = 0; n < picks; n++) {
      const e = list[Math.min(list.length - 1, Math.floor(n * step))];
      if (used + cost(e) > budget[1]) break;
      key.push(e);
      used += cost(e);
    }
  };
  used = 0;
  takeKey(strong.map((i) => ({ i, n: 1, suffix: '' })));
  takeKey(weakUniq);
  key.sort((a, b) => a.i - b.i); // 按原顺序摆，读起来才是上下文

  const gap = tailStart - headEnd - 1;
  const represented = key.reduce((sum, e) => sum + (e.n || 1), 0); // 被代表的行不算丢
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
  // 保底：工程层压完不能比原文还空，否则模型会以为命令没输出
  if (!out.trim()) out = ls.slice(0, 2).join('\n') || raw.slice(0, 200);
  return {
    text: out,
    meta: { chars: raw.length, lines: ls.length, head: headEnd + 1, key: key.length, tail: tail.length, omitted: Math.max(0, gap - represented), long: tally.long },
  };
}

/** 兼容旧调用：只要文本。 */
export function trim(text, maxChars) {
  return compress(text, maxChars).text;
}

/** 一句人话，说明这次丢了多少。字数要省，它每一步都要重发。 */
export function compressNote(meta) {
  if (!meta) return '';
  const kept = [];
  if (meta.head) kept.push('前 ' + meta.head + ' 行');
  if (meta.key) kept.push('关键 ' + meta.key + ' 行');
  if (meta.tail) kept.push('末 ' + meta.tail + ' 行');
  const lost = [];
  if (meta.long) lost.push(meta.long + ' 行太长只留了头尾');
  if (meta.omitted) lost.push('省略 ' + meta.omitted + ' 行');
  return '（原文 ' + meta.lines + ' 行 / ' + meta.chars + ' 字符：' + (kept.length ? '保留' + kept.join('、') : '原样保留') + (lost.length ? '；' + lost.join('，') : '') + '）';
}

export const EXTRACT_PROMPT = [
  '你在为下一步动作准备材料，不是写总结。',
  '从工具输出里只留下会影响下一步决定的东西：具体的数字、路径、报错行、命中的代码或文本行、结论性的事实。',
  '丢掉：进度条、命令回显、重复行、与当前目标无关的上下文、客套话，以及你自己的判断和解释。',
  '每行一条事实，最多 40 行。原文里没有的东西一个字都不要编。',
  '如果通篇没有会影响下一步的内容，只输出一行：无关键内容。',
].join('\n');

/** 模型层：把一段大输出抽成事实清单。失败返回 null，调用方退回工程层的结果。 */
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
