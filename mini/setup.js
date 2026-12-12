import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { readProviderOverride, saveProviderOverride } from './config.js';

/**
 * 首次配置引导：还没有 .mini/provider.json 时，在启动程序里问齐服务地址、密钥、模型名，
 * 写进 .mini/provider.json。以后直接进；要改配置再跑一次 bareloop setup。
 *
 * 放在 Node 里而不是启动器里：读写 provider.json、解 config.yaml、校验地址，config.js 本来就有。
 * 启动器只负责「没有配置就先跑这个脚本」，不再自己抄一份问答。
 */

const PROVIDER_DEFAULT = 'commandcode';

function miniDirOf(dir) {
  return dir || path.join(process.cwd(), '.mini');
}

/** 本机 MiniMax 配置文件；MINI_CONFIG 可以改。 */
function configFile() {
  return process.env.MINI_CONFIG || path.join(os.homedir(), '.minimax', 'config.yaml');
}

/** 三个环境变量都设了就够用，不必再写文件、也不必问。 */
export function fromEnv() {
  const e = process.env;
  const v = [e.MINI_BASE_URL, e.MINI_API_KEY, e.MINI_MODEL].map((s) => String(s || '').trim());
  return v.every(Boolean) ? { baseURL: v[0], apiKey: v[1], model: v[2] } : null;
}

/**
 * 探测本机配置里那一段，只当问答的默认值用。
 * 读不到、读坏了都返回空对象——引导不靠它，靠用户自己填。
 */
export function detect() {
  const file = configFile();
  let cfg;
  try {
    cfg = YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  const name = process.env.MINI_PROVIDER || PROVIDER_DEFAULT;
  const provider = cfg?.custom_provider?.[name] || cfg?.provider?.[name];
  if (!provider) return {};
  const models = Object.entries(provider.models || {}).filter(([, m]) => m?.enabled !== false);
  return {
    baseURL: String(provider.options?.baseURL || '').trim(),
    apiKey: String(provider.options?.apiKey || '').trim(),
    model: ((models.find(([, m]) => m?.tool_call === true) || models[0] || [])[0]) || '',
    from: file,
  };
}

/**
 * 自己读行，不用 readline：终端里密钥要只回星号，而 readline 的重绘绕过了
 * _writeToOutput 那个钩子，密钥会明文出现在屏幕上（实测 Node 24）。
 * 这里按字符处理：回车交行、退格擦一个星号、其余控制字符忽略。
 * 管道和没有控制台的情况走同一套逻辑，`\n` 也是行尾。
 */
function createReader(input, output) {
  try {
    input.setEncoding?.('utf8');
  } catch {
    /* 管道流不一定有 */
  }
  const raw = Boolean(input.isTTY && typeof input.setRawMode === 'function');
  if (raw) {
    try {
      input.setRawMode(true);
    } catch {
      /* 拿不到原始模式就退化成普通读 */
    }
  }

  const queue = [];
  let waiting = null;
  let ended = false;
  let buf = '';
  let mask = false;
  let esc = false; // 方向键一类发过来的是转义序列，整个吃掉，别当字符收下
  let skipLF = false; // 管道里的 \r\n 只算一次回车

  const emit = (line) => {
    if (waiting) {
      const done = waiting;
      waiting = null;
      done(line);
    } else {
      queue.push(line);
    }
  };

  // 只在「真的在等这一问」时才回显：提前到达的输入（粘贴、连发）不回显，
  // 否则一段粘贴进来的密钥会在提问之前就明文打在屏幕上。
  const echo = (s) => {
    if (waiting) output.write(s);
  };

  const onData = (chunk) => {
    for (const ch of String(chunk)) {
      if (esc) {
        if (ch >= '@' && ch <= '~') esc = false;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\n' && skipLF) {
          skipLF = false;
          continue;
        }
        skipLF = ch === '\r';
        echo('\n');
        const line = buf.trim();
        buf = '';
        emit(line);
        continue;
      }
      skipLF = false;
      if (ch === '\x1b') {
        esc = true;
        continue;
      }
      if (ch === '\x03') {
        // Ctrl+C：终端在原始模式下收不到默认中断，这里自己走
        output.write('\n');
        process.exit(130);
      }
      if (ch === '\x7f' || ch === '\b') {
        if (buf.length) {
          buf = buf.slice(0, -1);
          echo('\b \b'); // 擦掉刚才那个字符或星号
        }
        continue;
      }
      // 控制字符，以及 PowerShell 之类管道里混进来的 BOM / 零宽空格：都不是用户敲的
      if (ch < ' ' || ch === '\uFEFF' || ch === '\u200B') continue;
      buf += ch;
      echo(mask ? '*' : ch);
    }
  };

  input.on('data', onData);
  input.on('end', () => {
    ended = true;
    output.write('\n');
    if (buf) {
      const line = buf.trim();
      buf = '';
      emit(line);
    }
    if (waiting) {
      const done = waiting;
      waiting = null;
      done('');
    }
  });
  input.resume?.();

  return {
    /**
     * 问一行。提示语在「布防之后」才打印：否则用户看到提示就敲下去的那几个键
     * 会早于 waiting 落地，被当成提前输入吞掉（终端里表现成打了没反应）。
     */
    line({ mask: m = false, prompt = '' } = {}) {
      mask = m;
      const done = (v) => {
        mask = false;
        return v == null ? '' : String(v);
      };
      // 提前到达的答案没有回车可以回显，这里自己补一个换行，转录才不会挤成一行
      if (queue.length) {
        output.write(prompt + '\n');
        return Promise.resolve(done(queue.shift()));
      }
      if (ended) {
        output.write(prompt + '\n');
        return Promise.resolve(done(''));
      }
      return new Promise((resolve) => {
        waiting = (v) => {
          waiting = null;
          resolve(done(v));
        };
        output.write(prompt);
      });
    },
    ended() {
      return ended;
    },
    close() {
      input.removeListener('data', onData);
      if (raw) {
        try {
          input.setRawMode(false);
        } catch {
          /* 已经关了 */
        }
      }
      input.pause?.();
    },
  };
}

/**
 * 问答并写入 .mini/provider.json。
 * 返回 { ok, skipped, path } 或 { ok: false, reason }；调用方只关心 ok。
 */
export async function runSetup({ miniDir, force = false, input = process.stdin, output = process.stdout } = {}) {
  const dir = miniDirOf(miniDir);
  const file = path.join(dir, 'provider.json');
  if (!force && readProviderOverride(dir)) return { ok: true, skipped: true, reason: '已配置', path: file };
  if (!force && fromEnv()) return { ok: true, skipped: true, reason: '环境变量', path: file };

  // 默认值优先取现在生效的那份配置，其次才是探测到的本机配置：
  // 只想改模型的人不该因为回车就把密钥换成另一把。
  const saved = readProviderOverride(dir);
  const found = detect();
  const guess = {
    baseURL: saved?.baseURL || found.baseURL || '',
    apiKey: saved?.apiKey || found.apiKey || '',
    model: saved?.model || found.model || '',
  };
  const say = (t = '') => output.write(t + '\n');

  say('');
  say('  模型服务');
  say('  ' + '─'.repeat(46));
  say('  OpenAI 兼容的 /chat/completions，模型要支持 tools 调用和流式返回。');
  if (guess.baseURL || guess.apiKey || guess.model) say('  回车采用方括号里的值。');
  else say('  三项都要手填。服务地址是供应商给的接口根，形如 https://api.example.com/v1。');
  if (saved) say('  方括号里是现在生效的配置，只改想改的那一项就行。');
  else if (found.from) say('  默认值读自 ' + found.from + '，填完会一起写进 .mini/provider.json。');
  say('');

  const ask = createReader(input, output);
  // 有默认值就放方括号里（回车采用），没有就换成填写示例，免得空着不知道填什么
  const line = async (label, hint, mask = false, example = '') => {
    const tail = hint ? ' [' + hint + ']' : example ? '（例 ' + example + '）' : '';
    return ask.line({ mask, prompt: '    ' + label + tail + ' : ' });
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const rawBase = await line('服务地址', guess.baseURL || '', false, 'https://api.example.com/v1');
      const baseURL = rawBase || guess.baseURL || '';
      const keyHint = !guess.apiKey ? '' : saved?.apiKey ? '回车沿用已存的' : '已探测到，回车沿用';
      const apiKey = (await line('密钥', keyHint, true, 'sk-...，输入不回显')) || guess.apiKey || '';
      const rawModel = await line('模型名', guess.model || '', false, '供应商文档里的模型 id');
      const model = rawModel || guess.model || '';

      if (!baseURL || !apiKey || !model) {
        say('');
        say('  三项都要填，再来一次。');
        say('');
        continue;
      }
      if (!/^https?:\/\//i.test(baseURL)) {
        say('');
        say('  服务地址要以 http:// 或 https:// 开头，再来一次。');
        say('');
        continue;
      }

      const stored = saveProviderOverride(dir, { baseURL, apiKey, model });
      if (!stored.ok) {
        say('');
        say('  没写进去：' + stored.reason);
        say('  也可以设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL 再启动。');
        say('');
        return { ok: false, reason: stored.reason };
      }

      say('');
      say('  已存 ' + file);
      say('  以后直接启动，不再问。改配置跑 bareloop setup，网页里也能在「设置 → 模型服务」改。');
      say('');
      return { ok: true, path: file, baseURL: stored.baseURL, model: stored.model };
    }

    say('  三次都没填对。');
    if (ask.ended()) say('  标准输入已经结束，这里没法问答：先在终端里跑一次 bareloop setup。');
    say('  也可以设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL 再启动。');
    say('');
    return { ok: false, reason: '问答未完成' };
  } finally {
    ask.close();
  }
}

// bareloop setup 走这里，强制重问一遍
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const r = await runSetup({ force: process.argv.includes('--force') });
  process.exitCode = r.ok ? 0 : 1;
}
