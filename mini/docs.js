/**
 * 文件读取：把 docx / xlsx / pptx / pdf 这类二进制文档还原成可读文本。
 * 零依赖：OOXML 就是 zip + xml，zip 用 node:zlib 自己解。
 * 目的只有一个：用户传上来一份文件，内核直接读得懂，不用每次现写解析脚本。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import fsSync from 'node:fs';
import { execFile } from 'node:child_process';
import { decodeBuffer } from './util.js';
import { IS_WIN, spawnEnv } from './platform.js';

const MAX_BYTES = 48 * 1024 * 1024; // 超过就不读了，读进来也是浪费时间
const MAX_ROWS = 300; // 每个 sheet 最多输出多少行
const MAX_COLS = 40;

// ── zip ──────────────────────────────────────────────────────

const EOCD = 0x06054b50;
const CEN = 0x02014b50;

/** 读 zip 的中央目录。docx/xlsx/pptx 都是这个结构。 */
export function unzip(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip / OOXML 文件');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== CEN) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    // 老压缩工具按本地代码页（中文 Windows 就是 GBK）存文件名，按 UTF-8 解会整串乱码
    const name = decodeBuffer(buf.subarray(off + 46, off + 46 + nameLen)).text;
    // 本地头里的名字/扩展域长度不一定和中央目录一致，必须按本地头算数据起点
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    if (!name.endsWith('/')) {
      const raw = buf.subarray(start, start + csize);
      try {
        files.set(name, method === 0 ? raw : zlib.inflateRawSync(raw));
      } catch {
        files.set(name, raw);
      }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// ── 通用小工具 ────────────────────────────────────────────────

function unxml(s) {
  return String(s).replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, g) => {
    if (g === 'lt') return '<';
    if (g === 'gt') return '>';
    if (g === 'amp') return '&';
    if (g === 'quot') return '"';
    if (g === 'apos') return "'";
    const n = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });
}

function tidy(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const isZip = (buf) => buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
const isOle = (buf) => buf.length > 8 && buf.readUInt32LE(0) === 0xe011cfd0;

/**
 * 文本解码：优先 UTF-8，出现替换符就按 GB18030 再试一次。
 * 实现已经并到 util.decodeBuffer，读文件、读子进程输出、读网页共用一套判定，
 * 免得同一个 GBK 文件在 read_file 里正常、在 grep 里乱码。
 */
export function decodeText(buf) {
  return decodeBuffer(buf).text;
}

// ── docx ─────────────────────────────────────────────────────

function paraStyle(style, text) {
  const s = String(style || '');
  // Word 自带标题样式在 xml 里是数字 id（1 = 标题 1），自定义样式才是名字
  const h = /^(?:Heading|heading|标题)\s*(\d)/.exec(s) || (/^\d$/.test(s) ? [s, s] : null);
  if (h) return '#'.repeat(Math.min(6, Number(h[1]) || 1)) + ' ' + text;
  if (/ListParagraph|List/i.test(style || '')) return '- ' + text;
  if (/Quote|引用/.test(style || '')) return '> ' + text;
  return text;
}

export function docxToText(buf) {
  const files = unzip(buf);
  const doc = files.get('word/document.xml');
  if (!doc) throw new Error('docx 里找不到 word/document.xml');
  const xml = doc.toString('utf8');
  const body = xml.slice(xml.indexOf('<w:body'));
  const out = [];
  let bufText = '';
  let inText = false;
  let style = '';
  let inCell = false;
  let cell = [];
  let row = [];
  let tableHead = false;

  for (const t of body.match(/<[^>]+>|[^<]+/g) || []) {
    if (t[0] !== '<') {
      if (inText) bufText += unxml(t);
      continue;
    }
    const m = /^<(\/?)([A-Za-z0-9:_-]+)/.exec(t);
    if (!m) continue;
    const close = m[1] === '/';
    const name = m[2];

    if (name === 'w:t') {
      inText = !close;
    } else if (name === 'w:pStyle' && !close) {
      const v = /w:val="([^"]*)"/.exec(t);
      if (v) style = v[1];
    } else if (name === 'w:tab') {
      bufText += '\t';
    } else if (name === 'w:br' || name === 'w:cr') {
      bufText += '\n';
    } else if (name === 'w:p' && close) {
      const line = paraStyle(style, tidy(bufText));
      bufText = '';
      style = '';
      if (!line) continue;
      if (inCell) cell.push(line);
      else out.push(line);
    } else if (name === 'w:tbl') {
      if (close) {
        tableHead = false;
        out.push('');
      } else if (out.length && out[out.length - 1] !== '') {
        out.push('');
      }
    } else if (name === 'w:tr') {
      if (close && row.length) {
        out.push('| ' + row.join(' | ') + ' |');
        if (!tableHead) {
          out.push('|' + row.map(() => '---').join('|') + '|');
          tableHead = true;
        }
      }
      row = [];
    } else if (name === 'w:tc') {
      if (close) {
        inCell = false;
        row.push(cell.join(' ').replace(/\|/g, '\\|').trim());
        cell = [];
      } else {
        inCell = true;
        cell = [];
      }
    }
  }
  return tidy(out.join('\n'));
}

// ── xlsx ─────────────────────────────────────────────────────

function sharedStrings(xml) {
  if (!xml) return [];
  const s = xml.toString('utf8');
  const out = [];
  for (const si of s.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    let t = '';
    for (const r of si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)) t += unxml(r[1]);
    out.push(t);
  }
  return out;
}

function sheetList(files) {
  const wb = files.get('xl/workbook.xml')?.toString('utf8') || '';
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';
  const relMap = new Map();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /Id="([^"]+)"/.exec(m[0])?.[1];
    const target = /Target="([^"]+)"/.exec(m[0])?.[1];
    if (id && target) relMap.set(id, target);
  }
  const list = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /name="([^"]*)"/.exec(m[0])?.[1] || 'Sheet';
    const rid = /r:id="([^"]+)"/.exec(m[0])?.[1] || '';
    let target = relMap.get(rid) || '';
    if (!target) continue;
    const file = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    list.push({ name: unxml(name), file });
  }
  if (!list.length) {
    const found = [...files.keys()]
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
    found.forEach((f, i) => list.push({ name: 'Sheet' + (i + 1), file: f }));
  }
  return list;
}

function colIndex(letters) {
  let n = 0;
  for (const ch of String(letters || '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n ? n - 1 : -1;
}

function sheetLines(xml, shared) {
  const lines = [];
  let truncated = false;
  for (const r of xml.match(/<row\b[^>]*>[\s\S]*?<\/row>|<row\b[^>]*\/>/g) || []) {
    if (lines.length >= MAX_ROWS) {
      truncated = true;
      break;
    }
    const no = /r="(\d+)"/.exec(r)?.[1] || String(lines.length + 1);
    const cols = [];
    for (const c of r.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = c[1];
      const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] || '';
      const type = /t="([^"]+)"/.exec(attrs)?.[1] || 'n';
      const v = /<v[^>]*>([\s\S]*?)<\/v>/.exec(c[2])?.[1];
      const is = /<is>([\s\S]*?)<\/is>/.exec(c[2])?.[1] || '';
      let val = '';
      if (type === 's') val = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') {
        for (const t of is.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)) val += unxml(t[1]);
      } else if (v != null) val = unxml(v);
      const idx = colIndex(ref);
      if (idx >= 0) cols[idx] = String(val).replace(/\s+/g, ' ').trim();
    }
    let cells = cols.map((c) => c ?? '');
    if (cells.length > MAX_COLS) cells = cells.slice(0, MAX_COLS);
    lines.push(no + ': ' + cells.join('\t'));
  }
  return { lines, truncated };
}

export function xlsxToText(buf) {
  const files = unzip(buf);
  const shared = sharedStrings(files.get('xl/sharedStrings.xml'));
  const out = [];
  for (const { name, file } of sheetList(files)) {
    const x = files.get(file);
    if (!x) continue;
    const { lines, truncated } = sheetLines(x.toString('utf8'), shared);
    out.push('## ' + name + '（' + lines.length + ' 行' + (truncated ? '以上，已截断' : '') + '）');
    out.push('每行开头是 Excel 的行号，列之间用 Tab 分隔（按列字母对齐，空格补位）');
    out.push(lines.join('\n'));
    out.push('');
  }
  return tidy(out.join('\n'));
}

// ── pptx ─────────────────────────────────────────────────────

export function pptxToText(buf) {
  const files = unzip(buf);
  const slides = [...files.keys()]
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
  const out = [];
  slides.forEach((n, i) => {
    const xml = files.get(n).toString('utf8');
    const lines = [];
    for (const p of xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)) {
      let t = '';
      for (const r of p[1].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)) t += unxml(r[1]);
      if (t.trim()) lines.push(t.trim());
    }
    out.push('## 第 ' + (i + 1) + ' 页');
    out.push(lines.length ? lines.join('\n') : '（这一页没有文字，可能是图片）');
  });
  return tidy(out.join('\n'));
}

// ── pdf ──────────────────────────────────────────────────────

function pdfUnescape(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (m, g) => {
    const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
    if (map[g]) return map[g];
    return String.fromCharCode(parseInt(g, 8));
  });
}

/** 从内容流里只抠 Tj / TJ / ' / " 真正显示出来的串，别把 Lang(zh-CN) 这类元数据当地址。 */
function contentText(s) {
  const out = [];
  let pending = '';
  let arrayDepth = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '(') {
      let depth = 1;
      let j = i + 1;
      let val = '';
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (c === '\\') {
          val += c + (s[j + 1] ?? '');
          j += 2;
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
          depth--;
          if (!depth) break;
        }
        val += c;
        j++;
      }
      pending += pdfUnescape(val);
      i = j + 1;
      continue;
    }
    if (ch === '<' && s[i + 1] !== '<') {
      const end = s.indexOf('>', i);
      if (end > 0) {
        const hex = s.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, '');
        for (let k = 0; k + 1 < hex.length; k += 2) pending += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      arrayDepth++;
      i++;
      continue;
    }
    if (ch === ']') {
      arrayDepth = Math.max(0, arrayDepth - 1);
      i++;
      continue;
    }
    const rest = s.slice(i);
    let m = /^(Tj|TJ|'|")/.exec(rest);
    if (m) {
      if (pending) {
        out.push(pending);
        pending = '';
      }
      if (m[1] === "'" || m[1] === '"') out.push('\n');
      i += m[1].length;
      continue;
    }
    m = /^(Td|TD|T\*)/.exec(rest);
    if (m) {
      if (pending) {
        out.push(pending);
        pending = '';
      }
      out.push('\n');
      i += m[1].length;
      continue;
    }
    if (arrayDepth > 0 && /^[-+]?\d*\.?\d+/.test(rest)) {
      const num = parseFloat(/^[-+]?\d*\.?\d+/.exec(rest)[0]);
      if (num < -150) pending += ' ';
      i += /^[-+]?\d*\.?\d+/.exec(rest)[0].length;
      continue;
    }
    i++;
  }
  if (pending) out.push(pending);
  return out.join('');
}

/** 简单 PDF：解压内容流，抠出显示出来的文字。CID 字体的 PDF 会读不出字。 */
export function pdfToText(buf) {
  const raw = buf.toString('latin1');
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) continue;
    const dict = raw.slice(Math.max(0, m.index - 400), m.index);
    if (/\/Type\s*\/Metadata/.test(dict)) continue;
    let data = buf.subarray(start, end);
    if (/FlateDecode/.test(dict)) {
      try {
        data = zlib.inflateSync(data);
      } catch {
        continue;
      }
    }
    const s = data.toString('latin1');
    if (s.includes('BT') && s.includes('ET')) chunks.push(s);
  }
  const parts = [];
  for (const s of chunks) {
    const text = contentText(s);
    if (text.trim()) parts.push(text);
  }
  return tidy(parts.join('\n'));
}

/** 抠出来的字看着像乱码就判为失败，别假装读到了。 */
function looksGarbled(text) {
  const chars = [...text];
  if (!chars.length) return true;
  let bad = 0;
  for (const ch of chars) {
    const c = ch.codePointAt(0);
    if (c === 9 || c === 10 || c === 13) continue;
    if (c < 32 || (c >= 0x7f && c < 0xa0)) bad++;
  }
  const printable = chars.filter((c) => {
    const n = c.codePointAt(0);
    return n >= 32 && n !== 0xfffd;
  }).length;
  return bad / chars.length > 0.1 || printable / chars.length < 0.7;
}

// ── html / 文本 ───────────────────────────────────────────────

export function htmlToText(html) {
  const body = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return tidy(unxml(body).replace(/[ \t]{2,}/g, ' '));
}

// ── Word 兜底：老 .doc，以及文字层坏掉的 PDF ─────────────────────

function runPowerShell(script, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout, windowsHide: true },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}

/**
 * .doc 转出来的文本按 路径+大小+修改时间 缓存：分段翻页时不要每次都开一次 Word（一次要五秒多）。
 */
const WORD_CACHE = new Map();

/** 用本机 Word 把 .doc 另存成 docx，再交给 docx 解析。 */
async function viaWord(file, tmpDir) {
  const st = await fs.stat(file).catch(() => null);
  const key = st ? file + '|' + st.size + '|' + st.mtimeMs : file;
  const hit = WORD_CACHE.get(key);
  if (hit) return hit;
  const out = path.join(tmpDir, 'converted-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.docx');
  const q = (s) => String(s).replace(/'/g, "''");
  const script =
    "$ErrorActionPreference='Stop'; " +
    "$w = New-Object -ComObject Word.Application; " +
    '$w.Visible = $false; $w.DisplayAlerts = 0; ' +
    'try { ' +
    "$d = $w.Documents.Open('" + q(file) + "', $false, $true, $false); " +
    "$d.SaveAs2('" + q(out) + "', 16); " +
    '$d.Close(0) } finally { $w.Quit() }';
  const r = await runPowerShell(script, 120000);
  if (r.err) {
    await fs.unlink(out).catch(() => {});
    const why = r.err.killed
      ? 'Word 转换超时（120 秒），可能留了个后台 WINWORD 进程，任务管理器里能关掉'
      : r.stderr.split('\n')[0] || r.err.message;
    throw new Error('Word 转换失败：' + why);
  }
  const buf = await fs.readFile(out);
  await fs.unlink(out).catch(() => {});
  const text = docxToText(buf);
  if (WORD_CACHE.size > 8) WORD_CACHE.clear(); // 只留最近几张，别把内存撑大
  WORD_CACHE.set(key, text);
  return text;
}

/** 把 execFile 包成 Promise：回调风格在 async 里到处嵌套，读不动。 */
function execFileP(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '');
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** LibreOffice 在哪：环境变量 SOFFICE 优先，其次几个常见安装位置。没有就返回 null。 */
function sofficeBin() {
  const cands = [
    process.env.SOFFICE,
    '/usr/bin/soffice',
    '/usr/local/bin/soffice',
    '/opt/libreoffice/program/soffice',
    '/snap/bin/soffice',
    '/snap/bin/libreoffice',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  ];
  for (const p of cands) {
    if (!p) continue;
    try {
      fsSync.accessSync(p, fsSync.constants.X_OK);
      return p;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

/**
 * .doc 在 Linux/macOS 上借 LibreOffice 转成 docx 再走纯解析。
 * Word 的 COM 只有 Windows 有；这边等价物就是 soffice --convert-to。
 */
async function viaSoffice(file, tmpDir) {
  const bin = sofficeBin();
  if (!bin) {
    throw new Error(
      '这台机器上没有能转 .doc 的工具（Windows 用本机 Word，Linux/macOS 要 libreoffice）。' +
        '装上 libreoffice（Debian/Ubuntu：apt install libreoffice-writer），或者把文件另存成 .docx——' +
        'docx 是纯解析，不需要外部程序。'
    );
  }
  const st = await fs.stat(file).catch(() => null);
  const key = st ? file + '|' + st.size + '|' + st.mtimeMs : file;
  const hit = WORD_CACHE.get(key);
  if (hit) return hit;
  // 每次转一个独立目录：同时转两份同名文件也不会互相盖掉
  const outDir = path.join(tmpDir, 'soffice-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  await fs.mkdir(outDir, { recursive: true });
  try {
    await execFileP(bin, ['--headless', '--norestore', '--convert-to', 'docx', '--outdir', outDir, file], {
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
      // 没有 HOME 时 soffice 起不来；临时目录兜一个
      env: spawnEnv({ HOME: process.env.HOME || outDir }),
    });
    const produced = path.join(outDir, path.basename(file).replace(/\.[^.]+$/, '') + '.docx');
    let buf;
    try {
      buf = await fs.readFile(produced);
    } catch {
      const got = await fs.readdir(outDir).catch(() => []);
      throw new Error('LibreOffice 没转出 docx（输出目录里是：' + (got.join('、') || '空') + '）');
    }
    const text = docxToText(buf);
    if (WORD_CACHE.size > 8) WORD_CACHE.clear();
    WORD_CACHE.set(key, text);
    return text;
  } catch (err) {
    if (err.killed) throw new Error('LibreOffice 转换超时（120 秒）');
    throw new Error('LibreOffice 转换失败：' + (String(err.stderr || '').split('\n')[0] || err.message));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** .doc 走哪条路：Windows 用 Word，其他平台用 LibreOffice。 */
function docToText(file, tmpDir) {
  return IS_WIN ? viaWord(file, tmpDir) : viaSoffice(file, tmpDir);
}

// ── 入口 ─────────────────────────────────────────────────────

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
  '.xml', '.log', '.ini', '.cfg', '.conf', '.env', '.srt', '.vtt', '.tex', '.rst', '.sql',
]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/**
 * 把文件读成文本。返回 { kind, text }；读不了就抛错并说清原因和替代办法。
 * tmpDir 是 Word 兜底时放中间文件的地方。
 */
export async function extractDocument(file, { tmpDir } = {}) {
  file = path.resolve(file); // 统一成绝对路径：Word 会把正斜杠当 URL，soffice 也只认真实路径
  const st = await fs.stat(file);
  if (!st.isFile()) throw new Error('不是文件：' + file);
  if (st.size > MAX_BYTES) {
    throw new Error('文件太大（' + (st.size / 1048576).toFixed(1) + ' MB），读之前先裁一下');
  }
  const ext = path.extname(file).toLowerCase();
  const buf = await fs.readFile(file);
  const dir = tmpDir || path.dirname(file);

  if (IMAGE_EXT.has(ext)) throw new Error('这是图片，用 read_image 看，read_doc 只处理文字类文档');
  if (ext === '.docx' || ext === '.docm') return { kind: 'docx', text: docxToText(buf) };
  if (ext === '.xlsx' || ext === '.xlsm') return { kind: 'xlsx', text: xlsxToText(buf) };
  if (ext === '.pptx') return { kind: 'pptx', text: pptxToText(buf) };
  if (ext === '.doc') {
    return { kind: 'doc', text: await docToText(file, dir) };
  }
  if (ext === '.pdf') {
    // Identity-H/V 说明字体是 CID 编码（中文 PDF 十有八九），直接抠字节一定是乱码，别浪费那一步
    const cid = /\/Encoding\s*\/Identity-[HV]/.test(buf.toString('latin1'));
    const pure = cid ? '' : pdfToText(buf);
    if (pure && !looksGarbled(pure)) return { kind: 'pdf', text: pure };
    if (pure) return { kind: 'pdf', text: pure };
    throw new Error(
      '这个 PDF 的文字层是 CID 编码（中文子集字体或扫描件），现在取不出字。用 Word / LibreOffice 打开另存成 docx 再读最省事；' +
        'Linux 上也可以用 pdftotext（poppler-utils）先转一遍。'
    );
  }
  if (ext === '.htm' || ext === '.html') return { kind: 'html', text: htmlToText(decodeText(buf)) };
  if (ext === '.zip') {
    const files = unzip(buf);
    const list = [...files.keys()].slice(0, 300);
    return {
      kind: 'zip',
      text: '压缩包里有 ' + files.size + ' 项：\n' + list.join('\n') + (files.size > list.length ? '\n…' : ''),
    };
  }
  if (TEXT_EXT.has(ext) || isOle(buf) === false) {
    const text = decodeText(buf);
    const nuls = (text.match(/\u0000/g) || []).length;
    if (nuls / Math.max(1, text.length) > 0.001) {
      throw new Error('这看着是二进制文件（' + (ext || '无扩展名') + '），read_doc 认不出来；用 shell 或告诉我它是什么格式');
    }
    return { kind: ext.replace('.', '') || 'text', text };
  }
  throw new Error('还不支持这个格式：' + (ext || '无扩展名'));
}
