import fs from 'node:fs/promises';

/**
 * 各模块共用的几个小函数：纯函数，不碰 Agent 状态，也不依赖别的模块。
 */

/** 文件存不存在；不存在也当正常结果，不抛错。 */
export const exists = (p) => fs.access(p).then(() => true, () => false);

/** 压成一行并按字数截断，超了带省略号。 */
export function oneLine(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 一次工具调用的标识：命令、路径或名字的第一行。 */
export function briefOf(args, max = 120) {
  const raw = args && (args.command ?? args.path ?? args.name);
  return String(raw == null ? '' : raw).split('\n')[0].slice(0, max);
}

/** 本地日期，YYYY-MM-DD。 */
export function dayString(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 会话 id（ISO 时间去冒点，2026-12-10T13-35-28-676Z）转成本地时间戳，
 * YYYY-MM-DD-HH-MM-SS-mmm。一会话一本笔记本就用它当文件名，跨天续做还是同一本；
 * 精度必须和会话 id 一致（毫秒），否则同一秒里开的两个会话会共用一本笔记。
 */
export function sessionStamp(id) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-([a-z0-9]+))?$/.exec(String(id || ''));
  const fallback = String(id || 'session').replace(/[^\w-]/g, '-');
  if (!m) return fallback;
  const at = new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + '.' + m[7] + 'Z');
  if (Number.isNaN(at.getTime())) return fallback;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp =
    at.getFullYear() + '-' + p(at.getMonth() + 1) + '-' + p(at.getDate()) +
    '-' + p(at.getHours()) + '-' + p(at.getMinutes()) + '-' + p(at.getSeconds()) +
    '-' + p(at.getMilliseconds(), 3);
  // 撞过车的 id 带后缀：笔记本名也要带上，否则同毫秒的两个会话共用一本笔记
  return m[8] ? stamp + '-' + m[8] : stamp;
}

// ── 文本解码：子进程输出和文件读取共用 ─────────────────────────

let gbkDecoder = null;

/**
 * 末尾被截断的多字节序列：一次读窗口正好切在汉字中间时，UTF-8 会多出一个 U+FFFD。
 * 不先剪掉它，就会把一段正常的 UTF-8 误判成 GBK。
 */
function trimIncompleteUtf8(buf) {
  let k = 0;
  while (k < 3 && k < buf.length && (buf[buf.length - 1 - k] & 0xc0) === 0x80) k++; // 跳过续字节
  if (k >= buf.length) return buf;
  const lead = buf[buf.length - 1 - k];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > k + 1 ? buf.subarray(0, buf.length - 1 - k) : buf;
}

/**
 * 字节 → 文本：先按 UTF-8，出现替换符就按 GB18030（GBK 的超集）再解一次，
 * 两个都不成才退回 latin1（字节一一对应，至少不会丢内容）。
 * 只按 UTF-8 解会坏掉 GBK 文件：chcp 936 的工具输出解出来全是 U+FFFD，
 * 写回之后中文不可逆地损坏。
 */
export function decodeBuffer(buf, { trimTail = false } = {}) {
  let bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? '');
  if (!bytes.length) return { text: '', encoding: 'utf-8' };
  if (trimTail) bytes = trimIncompleteUtf8(bytes);
  const strip = (s) => s.replace(/^\uFEFF/, '');
  const utf8 = strip(bytes.toString('utf8'));
  if (!utf8.includes('\uFFFD')) return { text: utf8, encoding: 'utf-8' };
  try {
    gbkDecoder ||= new TextDecoder('gb18030');
    const gbk = strip(gbkDecoder.decode(bytes));
    if (!gbk.includes('\uFFFD')) return { text: gbk, encoding: 'gb18030' };
    // 两边都有残字：取残字少的那个，平手按 UTF-8
    const count = (s) => (s.match(/\uFFFD/g) || []).length;
    return count(gbk) < count(utf8) ? { text: gbk, encoding: 'gb18030' } : { text: utf8, encoding: 'utf-8' };
  } catch {
    return { text: utf8, encoding: 'utf-8' };
  }
}

/** UTF-8 BOM 记下来：读的时候去掉，写回去要原样补上，不然文件被我们改了一次就变形。 */
export function hasBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/** 读文本文件：BOM 摘掉，编码自动认，返回实际用的编码和 BOM 情况。 */
export async function readTextFile(file) {
  const buf = await fs.readFile(file);
  const bom = hasBom(buf);
  const { text, encoding } = decodeBuffer(buf);
  return { text, encoding, bom };
}

/** 写回文本：原来有 BOM 就补回去，没有就不加。换行一个字都不动。 */
export async function writeTextFile(file, text, { bom = false } = {}) {
  await fs.writeFile(file, (bom ? '\uFEFF' : '') + text, 'utf8');
}

/** 文件用的是什么换行：有 CRLF 就按 CRLF，否则 LF。 */
export function eolOf(text) {
  return String(text).includes('\r\n') ? '\r\n' : '\n';
}

/** 把一段文本的换行统一成 eol。模型给的 old/new 基本都是 LF，文件可能是 CRLF。 */
export function withEol(text, eol) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n/g, eol);
}
