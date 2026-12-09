import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 长期记忆：一份小索引（每次注入上下文）+ topics/ 下按需读的主题文件。
 * 索引有硬上限，超了就拒绝写入，让模型先合并，而不是让它无限膨胀。
 */

export const INDEX_NAME = 'MEMORY.md';
export const MEMORY_MAX_LINES = 40;
export const MEMORY_MAX_BYTES = 2048;

const indexFile = (dir) => path.join(dir, INDEX_NAME);

function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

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

/** 追加若干条事实；超上限就整批拒绝，先合并再写。 */
export async function appendEntries(memoryDir, entries) {
  const list = (Array.isArray(entries) ? entries : []).map((e) => String(e).trim()).filter(Boolean);
  if (!list.length) return { added: 0 };
  await fs.mkdir(memoryDir, { recursive: true });
  const current = await readIndex(memoryDir);
  const head = current || '# 记忆索引';
  const next =
    head.replace(/\n+$/, '') +
    '\n' +
    list.map((e) => '- ' + e.replace(/\s*\n\s*/g, ' ') + ' （' + today() + '）').join('\n') +
    '\n';
  const over = overLimit(next);
  if (over) return { added: 0, error: over };
  await fs.writeFile(indexFile(memoryDir), next, 'utf8');
  return { added: list.length };
}
