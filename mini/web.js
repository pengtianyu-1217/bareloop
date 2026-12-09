/**
 * 联网搜索：走 Bing 的 RSS 输出（format=rss）为主，HTML 结果页兜底。
 * 只做搜索，不抓正文；返回结构化条目，上下文里放多少由 tools.js 决定。
 *
 * 几条实测结论决定了这里的写法：
 * - RSS 比 HTML 稳得多：4KB 对 108KB，p50 122ms、p90 215ms，且不依赖 class="b_algo" 这种版式特征。
 * - Bing 会随机返回 200 + 空 body（低频约 3%，突发并发时更常见），必须当瞬时错误重试，
 *   不能当成"版式变了"。
 * - 并发到 3 个是稳的，6 个差不多一半被吞，所以闸门卡在 3。
 * - first=1 和 first=11 返回同一批结果，翻页没用；广度靠多个查询并发，不靠翻页。
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HOSTS = ['https://cn.bing.com', 'https://www.bing.com'];
const TIMEOUT_MS = 3000; // 3 秒拿不到的，基本也拿不到，别把时间耗在等
const DEADLINE_MS = 8000; // 一次搜索的总预算，含重试和排队
const MAX_ATTEMPTS = 4;
const MAX_CONCURRENT = 3;
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX = 200;
export const MAX_ITEMS = 10; // Bing 一次就给这么多，翻页也拿不到更多

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', laquo: '«', raquo: '»', copy: '©', reg: '®',
  times: '×', divide: '÷', deg: '°', plusmn: '±', bull: '•', prime: '′', permil: '‰',
};

/** 解 HTML 实体：命名实体 + 十进制/十六进制数字实体。 */
function decode(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
    const hit = ENTITIES[body.toLowerCase()];
    return hit === undefined ? whole : hit;
  });
}

/** 去标签、解实体、压空白。 */
function plain(s) {
  return decode(String(s).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Bing 有时把真实地址藏在 /ck/a?...&u=a1<base64url> 里，这里还原。 */
function realUrl(href) {
  const m = /[?&]u=a1([^&]+)/.exec(href);
  if (!m) return href;
  try {
    const raw = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = raw.length % 4 ? '='.repeat(4 - (raw.length % 4)) : '';
    const url = Buffer.from(raw + pad, 'base64').toString('utf8');
    return /^https?:\/\//i.test(url) ? url : href;
  } catch {
    return href;
  }
}

function stripCdata(s) {
  return String(s).replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');
}

/** 从 <item> 块里取一个字段。 */
function field(block, tag) {
  const m = new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(block);
  return m ? stripCdata(m[1]).trim() : '';
}

/** 解析 RSS：标题、链接、摘要、时间。字段缺失的就空着。 */
export function parseRss(xml) {
  const items = [];
  const blocks = String(xml).split(/<item[\s>]/i).slice(1);
  for (const block of blocks) {
    const title = plain(field(block, 'title'));
    const url = decode(field(block, 'link'));
    const snippet = plain(field(block, 'description'));
    const date = plain(field(block, 'pubDate'));
    if (!title || !/^https?:\/\//i.test(url)) continue;
    items.push({ title, url, snippet, date });
  }
  return items;
}

/** 从 HTML 结果页里挑出 b_algo 块，逐个取标题、链接、摘要。RSS 没生效时兜底用。 */
export function parseResults(html, host) {
  const items = [];
  const blocks = String(html).split('class="b_algo"').slice(1);
  for (const block of blocks) {
    const a = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const title = plain(a[2]);
    let url = decode(a[1]);
    if (url.startsWith('/')) url = host + url;
    url = realUrl(url);
    const p =
      /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = p ? plain(p[1]) : '';
    const d = /<span[^>]*class="[^"]*news_dt[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
    if (!title || !url) continue;
    items.push({ title, url, snippet, date: d ? plain(d[1]) : '' });
  }
  return items;
}

const PAGE_TIMEOUT = 10000;
const PAGE_MAX_BYTES = 3 << 20; // 超过 3MB 的部分不解析，网页正文用不着

/** 从 content-type 或页面头部的 meta 里找编码；找不到按 utf-8。 */
function charsetOf(contentType, head) {
  const fromHeader = /charset=([\w-]+)/i.exec(String(contentType || ''));
  if (fromHeader) return fromHeader[1].toLowerCase();
  const sniff = String(head.subarray(0, 4096).toString('latin1'));
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff) || /charset=([\w-]+)/i.exec(sniff);
  return fromMeta ? fromMeta[1].toLowerCase() : 'utf-8';
}

/** HTML 转纯文本：去掉脚本样式和注释，块级标签换行，压掉多余空白。 */
function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decode(s).replace(/[ \t\u00a0]+/g, ' ');
  return s.replace(/\n\s*\n+/g, '\n\n').trim();
}

/**
 * 取一个已知网址的正文。编码按 content-type / meta 判断（GBK 页面也不会变乱码），
 * HTML 转成纯文本，最多返回 max 个字符。抓网页走这里，别用 PowerShell 的 Invoke-WebRequest。
 */
export async function fetchPage(url, { signal, max = 6000 } = {}) {
  const timeout = AbortSignal.timeout(PAGE_TIMEOUT);
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
    },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'follow',
  });
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const slice = buf.subarray(0, PAGE_MAX_BYTES);
  const charset = charsetOf(res.headers.get('content-type'), slice);
  let body;
  try {
    body = new TextDecoder(charset).decode(slice);
  } catch {
    body = new TextDecoder('utf-8').decode(slice); // 这个编码 Node 不认，按 utf-8 硬解
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
  const title = titleMatch ? decode(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const text = htmlToText(body);
  const capped = text.length > max ? text.slice(0, max) + '\n…（正文共 ' + text.length + ' 字，已截断）' : text;
  return { text: capped, title, bytes: Math.round(buf.length / 1024), chars: text.length, url: res.url, charset };
}

// ── 并发闸门：同一时刻最多 MAX_CONCURRENT 个请求打到 Bing ──
let active = 0;
const waiting = [];
function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next(); // 名额直接转交，active 不变
  else active--;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 查询缓存：同一个词十秒内再搜就直接给，不再打网络 ──
const cache = new Map();
function cacheKey(q) {
  return q.toLowerCase().replace(/\s+/g, ' ').trim();
}
function cacheGet(q) {
  const hit = cache.get(cacheKey(q));
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) {
    cache.delete(cacheKey(q));
    return null;
  }
  cache.delete(cacheKey(q)); // 挪到队尾，保持 LRU
  cache.set(cacheKey(q), hit);
  return hit.items;
}
function cachePut(q, items) {
  const key = cacheKey(q);
  cache.delete(key);
  cache.set(key, { items, at: Date.now() });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/** 请求一次，返回条目数组。空 body 返回空数组，让上层重试。 */
async function fetchOnce(host, q, want, signal) {
  const url = host + '/search?q=' + encodeURIComponent(q) + '&format=rss&count=' + want + '&setlang=zh-CN';
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
      Accept: 'application/rss+xml,application/xml,text/xml,text/html;q=0.9',
    },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  const body = await res.text();
  if (!body.trim()) return []; // 200 + 空 body：Bing 随机吞结果，交给重试
  if (/<item[\s>]/i.test(body)) return parseRss(body);
  if (/b_algo/i.test(body)) return parseResults(body, host); // RSS 没生效，退回解析 HTML
  return [];
}

/** 同一批结果里去掉重复链接。 */
function dedupe(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const key = it.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

/**
 * 搜一次。cn 和 www 轮着试，每次最多 3 秒；空结果带抖动重试，最多 4 次。
 * 返回 { items, host, cached }；实在搜不到才抛错，并说清每次是怎么失败的。
 */
export async function search(query, { count = MAX_ITEMS, signal } = {}) {
  const q = String(query || '').trim().replace(/\s+/g, ' ');
  if (!q) throw new Error('搜索词是空的');
  const want = Math.min(Math.max(Math.trunc(Number(count)) || MAX_ITEMS, 1), MAX_ITEMS);

  const hit = cacheGet(q);
  if (hit) return { items: hit.slice(0, want), host: '缓存', cached: true };

  const problems = [];
  const started = Date.now();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) {
      const err = new Error('已中断');
      err.name = 'AbortError';
      throw err;
    }
    if (attempt > 0 && Date.now() - started > DEADLINE_MS) break;
    const host = HOSTS[attempt % HOSTS.length];
    const short = host.replace('https://', '');
    try {
      await acquire();
      let items;
      try {
        items = await fetchOnce(host, q, want, signal);
      } finally {
        release();
      }
      items = dedupe(items);
      if (items.length) {
        const out = items.slice(0, want);
        cachePut(q, out);
        return { items: out, host, cached: false };
      }
      problems.push(short + '：返回空页面');
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        const e = new Error('已中断');
        e.name = 'AbortError';
        throw e;
      }
      problems.push(short + '：' + (err?.name === 'TimeoutError' ? TIMEOUT_MS + ' 毫秒没响应' : err.message));
    }
    if (attempt < MAX_ATTEMPTS - 1) await sleep(150 + Math.random() * 250);
  }
  throw new Error('搜不到：' + [...new Set(problems)].join('；'));
}
