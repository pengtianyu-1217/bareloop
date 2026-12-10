import fs from 'node:fs/promises';
import path from 'node:path';
import { dayString } from './util.js';

/**
 * 长期记忆：一份小索引（每次注入上下文）+ topics/ 下按需读的主题文件。
 * 索引是稀缺资源：每次调用都在付钱，所以有硬上限——超了就拒绝写入，
 * 逼模型先把细节搬到 topics/，索引里只留一行指针。
 *
 * 写入时做保守去重：归一化后一模一样、或一条被另一条完整包含，才算重复。
 */

export const INDEX_NAME = 'MEMORY.md';
export const MEMORY_MAX_LINES = 40;
export const MEMORY_MAX_BYTES = 2048;

const indexFile = (dir) => path.join(dir, INDEX_NAME);

export async function readIndex(memoryDir) {
  try {
    return (await fs.readFile(indexFile(memoryDir), 'utf8')).trim();
  } catch {
    return '';
  }
}

/** 超过上限就返回原因，没超返回空串。标题行不计入条数。 */
export function overLimit(text) {
  const lines = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (lines > MEMORY_MAX_LINES) return '索引已有 ' + lines + ' 条，超过上限 ' + MEMORY_MAX_LINES + ' 条';
  if (bytes > MEMORY_MAX_BYTES) return '索引已有 ' + bytes + ' 字节，超过上限 ' + MEMORY_MAX_BYTES + ' 字节';
  return '';
}

/**
 * 归一化：去掉条目末尾的日期标注、空白和标点，再小写。
 * 只用于比较，写回文件时还是原文。
 */
export function normalizeFact(text) {
  return String(text)
    .replace(/[（(]\s*\d{4}-\d{2}-\d{2}\s*[)）]\s*$/g, '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。；：、,.;:!?！？"'“”‘’()（）\[\]【】<>《》/\\|-]/g, '');
}

/** 索引里的条目（去掉标题行和列表符号），用来和待写入的事实比对。 */
export function indexEntries(text) {
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/^[-*]\s*/, ''));
}

/**
 * 两条事实算不算同一件：归一化后相等，或者一条被另一条完整包含。
 *
 * 试过更聪明的做法（字符二元组重合率），实测不可用：同一件事换两种说法只有 0.556，
 * 而两条只差一个 IP 的不同事实反而到 0.794——按阈值做模糊去重会把不同的事实静默丢掉。
 * 这里只挡确定重复的，剩下靠索引上限的压力和「不要换说法重写」的要求。
 */
export function isDuplicate(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 8 && b.length >= 8 && (a.includes(b) || b.includes(a));
}

/**
 * 追加若干条事实。已记过的（换说法也算）跳过；超上限就整批拒绝，先合并或搬到 topics/。
 * 返回 { added, skipped, error }。
 */
export async function appendEntries(memoryDir, entries) {
  const list = (Array.isArray(entries) ? entries : []).map((e) => String(e).trim()).filter(Boolean);
  if (!list.length) return { added: 0, skipped: 0 };
  await fs.mkdir(memoryDir, { recursive: true });
  const current = await readIndex(memoryDir);
  const head = current || '# 记忆索引';
  const known = indexEntries(current).map(normalizeFact).filter(Boolean);
  const fresh = [];
  let skipped = 0;
  for (const e of list) {
    const key = normalizeFact(e);
    if (!key) {
      skipped += 1;
      continue;
    }
    if (known.some((k) => isDuplicate(k, key))) {
      skipped += 1;
      continue;
    }
    known.push(key);
    fresh.push(e);
  }
  if (!fresh.length) return { added: 0, skipped };
  const next =
    head.replace(/\n+$/, '') +
    '\n' +
    fresh.map((e) => '- ' + e.replace(/\s*\n\s*/g, ' ') + ' （' + dayString() + '）').join('\n') +
    '\n';
  const over = overLimit(next);
  if (over) return { added: 0, skipped, error: over };
  await fs.writeFile(indexFile(memoryDir), next, 'utf8');
  return { added: fresh.length, skipped };
}
