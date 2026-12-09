import chalk from 'chalk';

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)\s]+\))/g;

function inline(text) {
  return text.replace(INLINE, (match, code, bold, italic, link) => {
    if (code) return chalk.yellow(code);
    if (bold) return chalk.bold(bold.slice(2, -2));
    if (italic) return chalk.italic(italic.slice(1, -1));
    const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(link);
    return chalk.underline(m[1]) + ' ' + chalk.dim('(' + m[2] + ')');
  });
}

function line(text, inFence) {
  if (/^\s*```/.test(text)) return chalk.dim(text);
  if (inFence) return chalk.gray('│ ') + chalk.gray(text);
  if (/^\s*#{1,6}\s/.test(text)) return chalk.bold.cyan(text.replace(/^(\s*)#{1,6}\s+/, '$1'));
  if (/^\s*(---|\*\*\*|___)\s*$/.test(text)) return chalk.dim('─'.repeat(40));
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(text);
  if (bullet) return bullet[1] + chalk.cyan('•') + ' ' + inline(bullet[2]);
  const ordered = /^(\s*)(\d+)\.\s+(.*)$/.exec(text);
  if (ordered) return ordered[1] + chalk.cyan(ordered[2] + '.') + ' ' + inline(ordered[3]);
  const quote = /^\s*>\s?(.*)$/.exec(text);
  if (quote) return chalk.dim('▏ ') + chalk.gray(inline(quote[1]));
  return inline(text);
}

/** 按行渲染流式文本：只在收到换行时输出，Markdown 不会被打散。 */
export function createLineRenderer(write) {
  let buf = '';
  let inFence = false;
  return {
    push(chunk) {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const text = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        write(line(text, inFence) + '\n');
        if (/^\s*```/.test(text)) inFence = !inFence;
      }
    },
    flush() {
      if (!buf) return;
      write(line(buf, inFence));
      buf = '';
    },
    reset() {
      buf = '';
      inFence = false;
    },
  };
}
