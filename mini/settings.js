import fs from 'node:fs';
import path from 'node:path';

/**
 * 界面里能改的设置：存 `.mini/settings.json`。
 *
 * 三层优先级，从高到低：
 *   1. 环境变量（给脚本、部署和临时覆盖留的逃生口）
 *   2. settings.json（界面写入）
 *   3. 这里的默认值
 *
 * 只有服务端口、绑定地址、token 这类启动参数不在这里：它们要在进程起来之前定。
 * 其余运行参数都是每轮开头现读，界面改完下一轮就生效，不用重启。
 */

export const DEFAULTS = {
  // 外观（界面自己用，也存服务端：换浏览器打开还是同一套）
  theme: 'light', // light | dark
  accent: 'orange', // 预设名（orange / blue / green / violet / rose / slate）或 #rrggbb
  // 模型服务
  // （地址、密钥、模型走 .mini/provider.json，单价走 .mini/pricing.json，都是早就在的）
  // 审批
  approvalTimeout: 600, // 秒：等「允许」等这么久就当拒绝
  // 运行参数
  maxSteps: 50, // 单轮步数上限
  maxWallMin: 15, // 单轮墙钟预算（分钟）：到点不再探索，进入收尾轮
  compactTokens: 40000, // 上下文超过这个值压缩一次
  keepRounds: 8, // 压缩后保留最近几轮原文
  nudgeAfterReadonly: 8, // 连续只读几步后要求先落盘
  checkpointSteps: 12, // 连续几步没有产物就要求先给判断（上限 + 退路）
  repeatLimit: 3, // 同一个动作原样重复几次就认定它不会带来新信息
  filterOff: false, // 关掉工具结果的模型层过滤
  filterMinTokens: 2500, // 超过多少 token 才走模型层过滤
  filterMaxCalls: 2, // 每轮最多过滤几次
  // 记忆：默认关。项目过程笔记本就够用，只有跨会话的长期事实才值得进索引；
  // 而且索引嵌在 system prompt 里，写一次就把整段前缀缓存作废，代价正比于当时的上下文长度。
  memoryOn: false,
  // 看图
  visionModel: '', // 空 = 沿用 .mini/vision 或内置默认
};

/** 数值项的取值范围：界面能填，上下限留出可用空间。 */
export const RULES = {
  maxSteps: { min: 1, max: 500 },
  maxWallMin: { min: 1, max: 240 },
  compactTokens: { min: 4000, max: 1000000 },
  keepRounds: { min: 1, max: 50 },
  nudgeAfterReadonly: { min: 1, max: 100 },
  checkpointSteps: { min: 3, max: 200 },
  repeatLimit: { min: 2, max: 20 },
  approvalTimeout: { min: 10, max: 86400 },
  filterMinTokens: { min: 200, max: 200000 },
  filterMaxCalls: { min: 0, max: 10 },
};

/** 数值项对应的环境变量。approvalTimeout 环境变量是毫秒，文件里是秒。 */
const ENV = {
  maxSteps: 'MINI_MAX_STEPS',
  maxWallMin: 'MINI_MAX_WALL_MIN',
  compactTokens: 'MINI_COMPACT_TOKENS',
  keepRounds: 'MINI_KEEP_ROUNDS',
  nudgeAfterReadonly: 'MINI_NUDGE_AFTER_READONLY',
  checkpointSteps: 'MINI_CHECKPOINT_STEPS',
  repeatLimit: 'MINI_REPEAT_LIMIT',
  approvalTimeout: 'MINI_APPROVAL_TIMEOUT',
  filterMinTokens: 'MINI_FILTER_MIN_TOKENS',
  filterMaxCalls: 'MINI_FILTER_MAX_CALLS',
  visionModel: 'MINI_VISION_MODEL',
};

const PRESETS = new Set(['orange', 'blue', 'green', 'violet', 'rose', 'slate']);

export function settingsPath(miniDir) {
  return path.join(miniDir || path.join(process.cwd(), '.mini'), 'settings.json');
}

/** 数值项收进范围；收不进来就返回 null（调用方保留旧值）。 */
function clampNumber(key, raw) {
  const n = Number(raw);
  const rule = RULES[key];
  if (!rule || !Number.isFinite(n)) return null;
  const int = Math.round(n);
  if (int < rule.min || int > rule.max) return null;
  return int;
}

/** 只收认识的键；不合法的值丢掉，其余照常保存。 */
function sanitize(input, base) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  if (input.theme === 'light' || input.theme === 'dark') out.theme = input.theme;
  if (typeof input.accent === 'string') {
    const a = input.accent.trim().toLowerCase();
    if (PRESETS.has(a) || /^#[0-9a-f]{6}$/.test(a) || a === '') out.accent = a || DEFAULTS.accent;
  }
  for (const key of Object.keys(RULES)) {
    if (!(key in input)) continue;
    const v = clampNumber(key, input[key]);
    if (v != null) out[key] = v;
  }
  if ('filterOff' in input) out.filterOff = Boolean(input.filterOff);
  if ('memoryOn' in input) out.memoryOn = Boolean(input.memoryOn);
  if (typeof input.visionModel === 'string') out.visionModel = input.visionModel.trim().slice(0, 120);
  return out;
}

/** 读设置（不含环境变量覆盖）：坏文件当没写过。 */
export function readSettings(miniDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(miniDir), 'utf8'));
    return sanitize(raw, DEFAULTS);
  } catch {
    return { ...DEFAULTS };
  }
}

/**
 * 写设置：只合并传进来的键。
 * 返回 { ok, settings } 或 { ok: false, reason }。
 */
export function saveSettings(miniDir, patch) {
  const dir = miniDir || path.join(process.cwd(), '.mini');
  const before = readSettings(dir);
  const after = sanitize(patch, before);
  // 不合法的数值明确报错，避免界面显示已保存而实际没写进去
  for (const key of Object.keys(RULES)) {
    if (patch && key in patch && patch[key] !== '' && clampNumber(key, patch[key]) == null) {
      const r = RULES[key];
      return { ok: false, reason: key + ' 要在 ' + r.min + ' ~ ' + r.max + ' 之间' };
    }
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(settingsPath(dir), JSON.stringify(after, null, 2) + '\n', 'utf8');
  } catch (err) {
    return { ok: false, reason: '写不进设置：' + (err?.message || String(err)) };
  }
  return { ok: true, settings: after };
}

/**
 * 运行时取值：环境变量优先，其次 settings.json。
 * sources 告诉界面这一项现在是被环境变量钉住的，还是文件里的值。
 */
export function limits(miniDir) {
  const saved = readSettings(miniDir);
  const env = process.env;
  const sources = {};
  const pick = (key) => {
    const name = ENV[key];
    const raw = name ? env[name] : undefined;
    if (raw != null && String(raw).trim() !== '') {
      const n = key === 'approvalTimeout' ? Number(raw) / 1000 : Number(raw);
      const v = clampNumber(key, n);
      if (v != null) {
        sources[key] = 'env';
        return v;
      }
    }
    sources[key] = saved[key] !== DEFAULTS[key] ? 'file' : 'default';
    return saved[key];
  };
  const out = { ...saved };
  for (const key of Object.keys(RULES)) out[key] = pick(key);
  if (String(env.MINI_FILTER || '').toLowerCase() === 'off') {
    out.filterOff = true;
    sources.filterOff = 'env';
  } else {
    sources.filterOff = saved.filterOff ? 'file' : 'default';
  }
  const memEnv = String(env.MINI_MEMORY || '').trim().toLowerCase();
  if (memEnv === 'on' || memEnv === 'off') {
    out.memoryOn = memEnv === 'on';
    sources.memoryOn = 'env';
  } else {
    sources.memoryOn = saved.memoryOn ? 'file' : 'default';
  }
  if (String(env.MINI_VISION_MODEL || '').trim()) {
    out.visionModel = String(env.MINI_VISION_MODEL).trim();
    sources.visionModel = 'env';
  } else {
    sources.visionModel = saved.visionModel ? 'file' : 'default';
  }
  return { ...out, sources };
}
