/**
 * Shared utilities: text summaries, date/session stamps, encoding detection,
 * line endings, filesystem access and path containment.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CASE_INSENSITIVE_FS } from './config.js';

/** Collapse whitespace, trim, and truncate with an ellipsis. */
export function oneLine(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** First line of a tool's primary argument, used for progress labels. */
export function briefOf(args, max = 120) {
  const raw = args && (args.command ?? args.path ?? args.name);
  return String(raw == null ? '' : raw).split('\n')[0].slice(0, max);
}

/** Local date in YYYY-MM-DD. */
export function dayString(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * Convert a session id (ISO time with punctuation replaced) to a local
 * timestamp used in notebook and work-directory names. Returns a filesystem
 * safe fallback for ids that do not match the expected shape.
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
  return m[8] ? stamp + '-' + m[8] : stamp;
}

/**
 * Drop an incomplete UTF-8 sequence at the end of a buffer. Reading a file in
 * fixed-size windows can split a multi-byte character; without this the
 * replacement character would make valid UTF-8 look like GBK.
 */
function trimIncompleteUtf8(buf) {
  let k = 0;
  while (k < 3 && k < buf.length && (buf[buf.length - 1 - k] & 0xc0) === 0x80) k++;
  if (k >= buf.length) return buf;
  const lead = buf[buf.length - 1 - k];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > k + 1 ? buf.subarray(0, buf.length - 1 - k) : buf;
}

let gbkDecoder = null;

/** Decode bytes as UTF-8, falling back to GB18030 and then latin1. */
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
    const count = (s) => (s.match(/\uFFFD/g) || []).length;
    return count(gbk) < count(utf8) ? { text: gbk, encoding: 'gb18030' } : { text: utf8, encoding: 'utf-8' };
  } catch {
    return { text: utf8, encoding: 'utf-8' };
  }
}

/** The line ending used by a text: CRLF when present, otherwise LF. */
export function eolOf(text) {
  return String(text).includes('\r\n') ? '\r\n' : '\n';
}

/** Normalize text to a specific line ending. */
export function withEol(text, eol) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n/g, eol);
}

/** True when the path exists; any error means it does not. */
export const exists = (p) => fs.access(p).then(() => true, () => false);

/** True when the buffer starts with a UTF-8 BOM. */
function hasBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/** Read a text file, returning the decoded text, encoding and BOM state. */
export async function readTextFile(file) {
  const buf = await fs.readFile(file);
  const bom = hasBom(buf);
  const { text, encoding } = decodeBuffer(buf);
  return { text, encoding, bom };
}

/** Write text, restoring the BOM only when the original file had one. */
export async function writeTextFile(file, text, { bom = false } = {}) {
  await fs.writeFile(file, (bom ? '\uFEFF' : '') + text, 'utf8');
}

/** Write via a temporary sibling and rename, so readers never see a partial file. */
export async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
}

/**
 * Resolve `target` against `base` and return the absolute path only when it
 * stays inside `base`. Returns null for traversal or an outside path. The
 * comparison follows the filesystem's case sensitivity.
 */
export function resolveInside(base, target, { allowSelf = false } = {}) {
  const root = path.resolve(base);
  const full = path.resolve(root, String(target == null ? '' : target));
  const a = CASE_INSENSITIVE_FS ? root.toLowerCase() : root;
  const b = CASE_INSENSITIVE_FS ? full.toLowerCase() : full;
  if (b === a) return allowSelf ? full : null;
  return b.startsWith(a + path.sep) ? full : null;
}
