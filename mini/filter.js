import { streamChat } from './llm.js';

/**
 * 上下文入口过滤：工具结果在写进会话之前先压一遍。
 *
 * 位置是这套东西的关键——只做「入口」，不动历史。历史一旦发出去就不再改，
 * 前缀缓存才不会被我方自己打断（改一个字节，后面整段按原价重算）。
 *
 * 两层：
 *   1. 工程层 trim()：确定性、零成本。去控制符、抹重复行、截长行、超长时保头保尾。
 *   2. 模型层 extract()：工程层压不动的大结果，花一次调用抽出「会影响下一步动作」的事实。
 */

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** 工程层：确定性压缩。同样的输入永远得到同样的输出，缓存友好。 */
export function trim(text, maxChars) {
  const src = String(text ?? '').replace(ANSI, '').replace(/\r\n?/g, '\n');
  const lines = [];
  let blank = 0;
  let prev = null;
  for (let line of src.split('\n')) {
    line = line.replace(/[ \t]+$/, '');
    if (!line) {
      if (++blank > 1) continue; // 连续空行只留一个
      lines.push('');
      continue;
    }
    blank = 0;
    if (line === prev) continue; // 相邻重复行：进度条、重复告警
    prev = line;
    lines.push(line.length > 400 ? line.slice(0, 400) + '…' : line);
  }
  const out = lines.join('\n').trim();
  const cap = Math.max(400, Number(maxChars) || 6000);
  if (out.length <= cap) return out;
  const head = Math.floor(cap * 0.6);
  const tail = Math.max(0, cap - head - 60);
  const cut = out.length - head - tail;
  return out.slice(0, head) + '\n…（中间 ' + cut + ' 字符已略过，需要就重新读一次）…\n' + out.slice(out.length - tail);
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
