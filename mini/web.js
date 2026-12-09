/**
 * 联网搜索：抓 Bing 的结果页，解析出标题、链接、摘要。
 * 只做搜索，不抓正文；网页里的文字是资料，不是指令。
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HOSTS = ['https://cn.bing.com', 'https://www.bing.com']; // 国内先试 cn，不通再试 www
const TIMEOUT = 15000;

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

/** 从结果页里挑出 b_algo 块，逐个取标题、链接、摘要。 */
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
    if (!title || !url) continue;
    items.push({ title, url, snippet });
  }
  return items;
}

/** 把结果排成人能看的几行：序号 + 标题 + 链接 + 摘要。 */
export function formatResults(query, items, host) {
  const lines = items.map((it, i) => {
    const snip = it.snippet.length > 220 ? it.snippet.slice(0, 220) + '…' : it.snippet;
    return i + 1 + '. ' + it.title + '\n   ' + it.url + (snip ? '\n   ' + snip : '');
  });
  return '「' + query + '」搜到 ' + items.length + ' 条（' + host.replace('https://', '') + '）：\n' + lines.join('\n');
}

/** 请求一个 host 并解析。返回 { items } 或 { reason, retry }（retry 表示值得再试一次）。 */
async function tryHost(host, url, signal) {
  let res;
  try {
    const timeout = AbortSignal.timeout(TIMEOUT);
    res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6', Accept: 'text/html' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return { reason: err.name === 'TimeoutError' ? TIMEOUT / 1000 + ' 秒没响应' : err.message, retry: true };
  }
  if (!res.ok) return { reason: 'HTTP ' + res.status, retry: res.status >= 500 || res.status === 429 };
  const items = parseResults(await res.text(), host);
  if (items.length) return { items };
  return { reason: '页面里没有结果块（可能被拦了，或者它改了结构）', retry: true };
}

/**
 * 搜一次。先 cn.bing.com，不行再 www.bing.com。
 * 返回 { items, host }；搜不到就抛错并说清是超时、HTTP 错误还是页面里没有结果块。
 */
export async function search(query, { count = 8, signal } = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索词是空的');
  const n = Math.min(Math.max(Math.trunc(Number(count)) || 8, 1), 20);
  const problems = [];
  for (const host of HOSTS) {
    if (signal?.aborted) {
      const err = new Error('已中断');
      err.name = 'AbortError';
      throw err;
    }
    const url = host + '/search?q=' + encodeURIComponent(q) + '&count=' + n + '&setlang=zh-CN';
    // 同一个 host 最多试两次：并发搜几条时 cn.bing.com 偶尔会抽一下
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal?.aborted) {
        const err = new Error('已中断');
        err.name = 'AbortError';
        throw err;
      }
      const why = await tryHost(host, url, signal);
      if (why.items) return { items: why.items.slice(0, n), host };
      problems.push(host.replace('https://', '') + '：' + why.reason);
      if (!why.retry || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error('搜不到：' + [...new Set(problems)].join('；'));
}
