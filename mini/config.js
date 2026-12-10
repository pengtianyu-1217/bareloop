import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

/**
 * 模型配置，优先级从高到低：
 *   1. 环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL
 *   2. 界面里填的 .mini/provider.json
 *   3. 本机 MiniMax 配置里的 custom_provider
 * 密钥只在内存里用，以及用户自己选择保存在 .mini/provider.json（只有本机可读）。
 */

const DEFAULT_PROVIDER = 'commandcode';

function configPath() {
  return process.env.MINI_CONFIG || path.join(os.homedir(), '.minimax', 'config.yaml');
}

function providerPath(miniDir) {
  return path.join(miniDir || path.join(process.cwd(), '.mini'), 'provider.json');
}

/** 界面里存的服务配置；没填过或不完整就是 null。 */
export function readProviderOverride(miniDir) {
  try {
    const o = JSON.parse(fs.readFileSync(providerPath(miniDir), 'utf8'));
    if (!o || typeof o !== 'object') return null;
    const baseURL = String(o.baseURL || '').trim().replace(/\/+$/, '');
    const apiKey = String(o.apiKey || '').trim();
    const model = String(o.model || '').trim();
    if (!baseURL || !apiKey) return null;
    return { baseURL, apiKey, model };
  } catch {
    return null;
  }
}

/** 界面保存：只收齐 baseURL 和密钥，模型可以不填（那就继续用当前的）。 */
export function saveProviderOverride(miniDir, input) {
  const dir = miniDir || path.join(process.cwd(), '.mini');
  const prev = readProviderOverride(dir);
  const baseURL = String(input?.baseURL || '').trim().replace(/\/+$/, '');
  // 界面上密钥框是空的就沿用上次存的，改模型不必重填密钥
  const apiKey = String(input?.apiKey || '').trim() || prev?.apiKey || '';
  const model = String(input?.model || '').trim();
  if (!baseURL) return { ok: false, reason: 'baseURL 为空' };
  if (!/^https?:\/\//i.test(baseURL)) return { ok: false, reason: 'baseURL 要以 http:// 或 https:// 开头' };
  if (!apiKey) return { ok: false, reason: '密钥为空' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerPath(dir), JSON.stringify({ baseURL, apiKey, model }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    return { ok: false, reason: '写不进配置：' + (err?.message || String(err)) };
  }
  return { ok: true, baseURL, apiKey, model };
}

export function loadConfig(opts = {}) {
  const env = process.env;
  const miniDir = opts.miniDir || path.join(process.cwd(), '.mini');
  const saved = readProviderOverride(miniDir);
  const providerName = env.MINI_PROVIDER || DEFAULT_PROVIDER;
  const configPath_ = configPath();
  const fromEnv = !!(env.MINI_BASE_URL || env.MINI_API_KEY || env.MINI_MODEL);

  let baseURL = env.MINI_BASE_URL || saved?.baseURL;
  let apiKey = env.MINI_API_KEY || saved?.apiKey;
  let model = env.MINI_MODEL || saved?.model;

  if (!baseURL || !apiKey || !model) {
    if (!fs.existsSync(configPath_)) {
      throw new Error(
        '找不到模型配置：' + configPath_ + '\n可以在界面里填模型服务，或设置 MINI_BASE_URL、MINI_API_KEY、MINI_MODEL。'
      );
    }
    const cfg = YAML.parse(fs.readFileSync(configPath_, 'utf8'));
    const provider = cfg?.custom_provider?.[providerName];
    if (!provider) {
      const names = Object.keys(cfg?.custom_provider || {});
      throw new Error('配置里没有服务商 "' + providerName + '"。可用：' + (names.join(', ') || '(无)'));
    }
    baseURL = baseURL || provider.options?.baseURL;
    apiKey = apiKey || provider.options?.apiKey;
    if (!model) {
      const models = Object.entries(provider.models || {}).filter(([, m]) => m?.enabled !== false);
      model = (models.find(([, m]) => m?.tool_call === true) || models[0] || [])[0];
    }
  }

  if (!baseURL || !apiKey || !model) {
    throw new Error('模型配置不完整：需要 baseURL、apiKey、model。');
  }
  const source = fromEnv ? 'env' : saved ? 'mini' : 'file';
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, model, source };
}

/**
 * 配置里启用的模型，给界面切换用。toolCall 标记这个模型会不会调工具。
 * 界面里填了自己的服务就别去列别的服务商的模型了。
 */
export function listModels(current, miniDir) {
  const out = [];
  const saved = readProviderOverride(miniDir);
  if (saved) {
    if (saved.model) out.push({ name: saved.model, toolCall: true });
    if (current && !out.some((m) => m.name === current)) out.unshift({ name: current, toolCall: true });
    return out;
  }
  const providerName = process.env.MINI_PROVIDER || DEFAULT_PROVIDER;
  const file = configPath();
  if (fs.existsSync(file)) {
    try {
      const cfg = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
      const provider = cfg?.custom_provider?.[providerName] || {};
      for (const [name, m] of Object.entries(provider.models || {})) {
        if (m?.enabled === false) continue;
        out.push({ name, toolCall: m?.tool_call === true });
      }
    } catch {
      /* 配置文件读坏了就只给当前模型 */
    }
  }
  if (current && !out.some((m) => m.name === current)) out.unshift({ name: current, toolCall: true });
  return out;
}

/** 界面里选过的模型记在 .mini/model，重启后接着用。 */
export function readSavedModel(miniDir) {
  try {
    return fs.readFileSync(path.join(miniDir, 'model'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function saveModel(miniDir, model) {
  try {
    fs.mkdirSync(miniDir, { recursive: true });
    fs.writeFileSync(path.join(miniDir, 'model'), model + '\n', 'utf8');
  } catch {
    /* 记不住就算了，不影响这一次 */
  }
}

// ── 模型窗口与单价 ────────────────────────────────────────────

let yamlCache = { file: '', mtime: 0, data: null };

/** 读本机配置（按 mtime 缓存），用来取模型的窗口大小和单价。 */
function readModelConfig() {
  const file = configPath();
  try {
    const st = fs.statSync(file);
    if (yamlCache.file === file && yamlCache.mtime === st.mtimeMs) return yamlCache.data;
    const data = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    yamlCache = { file, mtime: st.mtimeMs, data };
    return data;
  } catch {
    return null;
  }
}

/** 单价统一成 { in, cached, out }，单位：元 / 百万 token。 */
function normPrice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inP = Number(raw.in ?? raw.input ?? raw.prompt ?? raw.miss);
  const cachedP = Number(raw.cached ?? raw.cache ?? raw.cachedInput ?? raw.cache_hit);
  const outP = Number(raw.out ?? raw.output ?? raw.completion);
  if (![inP, cachedP, outP].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return { in: inP, cached: cachedP, out: outP };
}

/** 按名字找配置里的模型条目；自定义服务商和内置服务商都找。 */
function findModelEntry(data, model) {
  if (!data) return null;
  for (const group of [data.custom_provider, data.provider]) {
    for (const provider of Object.values(group || {})) {
      const hit = provider?.models?.[model];
      if (hit) return hit;
    }
  }
  return null;
}

/** 模型元数据：窗口大小、最大输出。配置里没有就是 0。 */
export function modelInfo(model, miniDir) {
  const entry = findModelEntry(readModelConfig(), model);
  const limit = entry?.limit || {};
  return {
    context: Number(limit.context) || 0,
    output: Number(limit.output) || 0,
    price: normPrice(entry?.pricing || entry?.price || entry?.cost),
  };
}

function pricingPath(miniDir) {
  return path.join(miniDir || path.join(process.cwd(), '.mini'), 'pricing.json');
}

/** 单价表：配置文件里的 price 字段打底，.mini/pricing.json 覆盖。 */
export function readPricing(miniDir) {
  const out = {};
  const data = readModelConfig();
  for (const group of [data?.custom_provider, data?.provider]) {
    for (const provider of Object.values(group || {})) {
      for (const [name, entry] of Object.entries(provider?.models || {})) {
        const price = normPrice(entry?.pricing || entry?.price || entry?.cost);
        if (price) out[name] = price;
      }
    }
  }
  try {
    const saved = JSON.parse(fs.readFileSync(pricingPath(miniDir), 'utf8'));
    for (const [name, price] of Object.entries(saved || {})) {
      const p = normPrice(price);
      if (p) out[name] = p;
    }
  } catch {
    /* 没有单价表就只用配置里的 */
  }
  return out;
}

/** 存一个模型的单价；price 为 null 表示删掉。 */
export function savePricing(miniDir, model, price) {
  const dir = miniDir || path.join(process.cwd(), '.mini');
  const name = String(model || '').trim();
  if (!name) return { ok: false, reason: '模型为空' };
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(pricingPath(dir), 'utf8')) || {};
  } catch {
    all = {};
  }
  if (price == null) {
    delete all[name];
  } else {
    const filled = [price.in, price.cached, price.out].every((v) => v != null && String(v).trim() !== '');
    if (!filled) return { ok: false, reason: '三个单价都要填（元/百万 token）' };
    const p = normPrice(price);
    if (!p) return { ok: false, reason: '三个单价都要填非负数（元/百万 token）' };
    all[name] = p;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pricingPath(dir), JSON.stringify(all, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    return { ok: false, reason: '写不进单价：' + (err?.message || String(err)) };
  }
  return { ok: true, price: price == null ? null : normPrice(price) };
}

// ── 审批档位 ──────────────────────────────────────────────────

const APPROVAL_MODES = new Set(['auto', 'confirm']);

/** 审批档位：auto 直接跑，confirm 时 shell 和写文件要用户点允许。默认 auto（放通，不弹确认）。 */
export function readApproval(miniDir) {
  const dir = miniDir || path.join(process.cwd(), '.mini');
  try {
    const mode = fs.readFileSync(path.join(dir, 'approval'), 'utf8').trim();
    if (APPROVAL_MODES.has(mode)) return mode;
  } catch {
    /* 没设过就用默认 */
  }
  return 'auto';
}

export function saveApproval(miniDir, mode) {
  const dir = miniDir || path.join(process.cwd(), '.mini');
  const m = String(mode || '').trim();
  if (!APPROVAL_MODES.has(m)) return { ok: false, reason: '档位只能是 auto 或 confirm' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'approval'), m + '\n', 'utf8');
  } catch (err) {
    return { ok: false, reason: '写入失败：' + (err?.message || String(err)) };
  }
  return { ok: true, mode: m };
}
