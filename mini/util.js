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
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(String(id || ''));
  const fallback = String(id || 'session').replace(/[^\w-]/g, '-');
  if (!m) return fallback;
  const at = new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + '.' + m[7] + 'Z');
  if (Number.isNaN(at.getTime())) return fallback;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    at.getFullYear() + '-' + p(at.getMonth() + 1) + '-' + p(at.getDate()) +
    '-' + p(at.getHours()) + '-' + p(at.getMinutes()) + '-' + p(at.getSeconds()) +
    '-' + p(at.getMilliseconds(), 3)
  );
}
