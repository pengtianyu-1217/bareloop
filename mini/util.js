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
