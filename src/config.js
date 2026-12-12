import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

// ── platform ──
export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** Windows and macOS default filesystems are case-insensitive; Linux is not. */
export const CASE_INSENSITIVE_FS = IS_WIN || IS_MAC;

/*
 * PowerShell 5.1 reads and writes files with the ANSI code page unless told
 * otherwise. Force UTF-8 so Chinese text is not corrupted by cmdlets.
 */
const PS_PREFIX =
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; ' +
  '$OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Export-Csv:Encoding'] = 'utf8'; " +
  "$ErrorActionPreference = 'Continue'; ";

/** Pick the POSIX shell once: $SHELL, then bash, then sh. */
function findPosixShell() {
  const seen = new Set();
  for (const c of [process.env.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/sh', '/usr/bin/sh']) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* Try the next candidate. */
    }
  }
  return '/bin/sh';
}

const POSIX_SHELL = IS_WIN ? '' : findPosixShell();

/** Shell name used in prompts and tool descriptions. */
export const SHELL_LABEL = IS_WIN ? 'Windows PowerShell 5.1' : POSIX_SHELL.split('/').pop() + '（POSIX shell）';

/** Convert a command into `{ file, args }` for spawn. */
export function shellSpawn(command) {
  if (IS_WIN) {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PREFIX + command],
    };
  }
  return { file: POSIX_SHELL, args: ['-c', command] };
}

/**
 * POSIX child processes are started detached so their whole process group can
 * be terminated; otherwise killing the shell leaves grandchildren holding the
 * output pipes open.
 */
export const DETACH_JOB = !IS_WIN;

/** Kill a process together with its descendants. */
export function killTree(pid, { force = false } = {}) {
  const n = Number(pid);
  if (!n) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } catch {
      /* The process may already be gone. */
    }
    return;
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-n, sig);
  } catch {
    try {
      process.kill(n, sig);
    } catch {
      /* Already exited. */
    }
  }
}

/** Child environment with UTF-8 and a usable locale. */
export function spawnEnv(extra) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...extra };
  if (!IS_WIN && !env.LC_ALL && !env.LANG) env.LANG = 'C.UTF-8';
  return env;
}

/** Run a PowerShell script and resolve with its exit status and output. */
export function runPowerShell(script, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}

// ── provider ──
export const DEFAULT_PROVIDER = 'commandcode';

/** Optional legacy MiniMax configuration file, override with MINI_CONFIG. */
export function configPath() {
  return process.env.MINI_CONFIG || path.join(os.homedir(), '.minimax', 'config.yaml');
}

/** Resolve the data directory; the default is `.mini` in the working directory. */
export function miniDirOf(miniDir) {
  return miniDir || path.join(process.cwd(), '.mini');
}

export function providerPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'provider.json');
}

export function pricingPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'pricing.json');
}

export function modelPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'model');
}

export function approvalPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'approval');
}

/** Stored service settings; null when absent or incomplete. */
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

/**
 * Persist service settings. The model is optional; an empty key reuses the
 * previously stored key so the UI can change only the model.
 */
export function saveProviderOverride(miniDir, input) {
  const dir = miniDirOf(miniDir);
  const prev = readProviderOverride(dir);
  const baseURL = String(input?.baseURL || '').trim().replace(/\/+$/, '');
  const apiKey = String(input?.apiKey || '').trim() || prev?.apiKey || '';
  const model = String(input?.model || '').trim();
  if (!baseURL) return { ok: false, reason: 'baseURL 为空' };
  if (!/^https?:\/\//i.test(baseURL)) return { ok: false, reason: 'baseURL 要以 http:// 或 https:// 开头' };
  if (!apiKey) return { ok: false, reason: '密钥为空' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerPath(dir), JSON.stringify({ baseURL, apiKey, model }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (err) {
    return { ok: false, reason: '写不进配置：' + (err?.message || String(err)) };
  }
  return { ok: true, baseURL, apiKey, model };
}

/** Resolve the effective model configuration. Throws when nothing usable exists. */
export function loadConfig(opts = {}) {
  const env = process.env;
  const miniDir = miniDirOf(opts.miniDir);
  const saved = readProviderOverride(miniDir);
  const providerName = env.MINI_PROVIDER || DEFAULT_PROVIDER;
  const file = configPath();

  let usedSaved = false;
  let usedFile = false;
  const pick = (envValue, savedValue) => {
    if (envValue) return envValue;
    if (savedValue) {
      usedSaved = true;
      return savedValue;
    }
    return undefined;
  };

  let baseURL = pick(env.MINI_BASE_URL, saved?.baseURL);
  let apiKey = pick(env.MINI_API_KEY, saved?.apiKey);
  let model = pick(env.MINI_MODEL, saved?.model);

  if (!baseURL || !apiKey || !model) {
    if (!fs.existsSync(file)) {
      throw new Error(
        '找不到模型配置：' + file + '\n可以在界面里填模型服务，或设置 MINI_BASE_URL、MINI_API_KEY、MINI_MODEL。'
      );
    }
    usedFile = true;
    const cfg = YAML.parse(fs.readFileSync(file, 'utf8'));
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
  const source = usedFile ? 'file' : usedSaved ? 'mini' : 'env';
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, model, source };
}

/** Enabled models for the picker. A stored provider overrides the legacy file. */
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
      /* A broken config file leaves only the current model. */
    }
  }
  if (current && !out.some((m) => m.name === current)) out.unshift({ name: current, toolCall: true });
  return out;
}

/** Model selected in the UI, remembered across restarts. */
export function readSavedModel(miniDir) {
  try {
    return fs.readFileSync(modelPath(miniDir), 'utf8').trim();
  } catch {
    return '';
  }
}

export function saveModel(miniDir, model) {
  try {
    const dir = miniDirOf(miniDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(modelPath(dir), model + '\n', 'utf8');
  } catch {
    /* Persisting the selection is best effort. */
  }
}

let yamlCache = { file: '', mtime: 0, data: null };

/** Read the legacy model config, cached by modification time. */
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

/** Normalize a price to { in, cached, out }. */
function normPrice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inP = Number(raw.in ?? raw.input ?? raw.prompt ?? raw.miss);
  const cachedP = Number(raw.cached ?? raw.cache ?? raw.cachedInput ?? raw.cache_hit);
  const outP = Number(raw.out ?? raw.output ?? raw.completion);
  if (![inP, cachedP, outP].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return { in: inP, cached: cachedP, out: outP };
}

/** Find a model entry across both custom and built-in providers. */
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

/** Context window, max output and price for a model. */
export function modelInfo(model, miniDir) {
  const entry = findModelEntry(readModelConfig(), model);
  const limit = entry?.limit || {};
  return {
    context: Number(limit.context) || 0,
    output: Number(limit.output) || 0,
    price: normPrice(entry?.pricing || entry?.price || entry?.cost),
  };
}

/** Effective price table: legacy config as the base, `.mini/pricing.json` overrides. */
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
      const normalized = normPrice(price);
      if (normalized) out[name] = normalized;
    }
  } catch {
    /* No saved price table. */
  }
  return out;
}

/** Save one model's price; a null price deletes the entry. */
export function savePricing(miniDir, model, price) {
  const dir = miniDirOf(miniDir);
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
    const normalized = normPrice(price);
    if (!normalized) return { ok: false, reason: '三个单价都要填非负数（元/百万 token）' };
    all[name] = normalized;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pricingPath(dir), JSON.stringify(all, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (err) {
    return { ok: false, reason: '写不进单价：' + (err?.message || String(err)) };
  }
  return { ok: true, price: price == null ? null : normPrice(price) };
}

const APPROVAL_MODES = new Set(['auto', 'confirm']);

export function readApproval(miniDir) {
  try {
    const mode = fs.readFileSync(approvalPath(miniDir), 'utf8').trim();
    if (APPROVAL_MODES.has(mode)) return mode;
  } catch {
    /* Not configured. */
  }
  return 'auto';
}

export function saveApproval(miniDir, mode) {
  const dir = miniDirOf(miniDir);
  const value = String(mode || '').trim();
  if (!APPROVAL_MODES.has(value)) return { ok: false, reason: '档位只能是 auto 或 confirm' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(approvalPath(dir), value + '\n', 'utf8');
  } catch (err) {
    return { ok: false, reason: '写入失败：' + (err?.message || String(err)) };
  }
  return { ok: true, mode: value };
}

// ── settings ──
export const DEFAULTS = {
  /* Appearance, persisted server-side so every browser sees the same theme. */
  theme: 'light',
  accent: 'orange',
  /* Approval. */
  approvalTimeout: 600,
  /* Runtime limits. */
  maxSteps: 50,
  maxWallMin: 15,
  compactTokens: 40000,
  keepRounds: 8,
  nudgeAfterReadonly: 8,
  checkpointSteps: 12,
  repeatLimit: 3,
  filterOff: false,
  filterMinTokens: 2500,
  filterMaxCalls: 2,
  /* Long-term memory is off by default; writing the index invalidates the
   * prompt prefix cache, and per-session notebooks cover most use cases. */
  memoryOn: false,
  /* Vision model; empty means `.mini/vision` or the built-in default. */
  visionModel: '',
};

/** Allowed range for numeric settings. */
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

/** Environment variable for each numeric setting. */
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
  return path.join(miniDirOf(miniDir), 'settings.json');
}

/** Clamp a numeric setting to its rule; null means "keep the old value". */
function clampNumber(key, raw) {
  const n = Number(raw);
  const rule = RULES[key];
  if (!rule || !Number.isFinite(n)) return null;
  const int = Math.round(n);
  if (int < rule.min || int > rule.max) return null;
  return int;
}

/** Keep only recognized keys and valid values. */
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

/** Read settings without environment overrides; a broken file reads as defaults. */
export function readSettings(miniDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(miniDir), 'utf8'));
    return sanitize(raw, DEFAULTS);
  } catch {
    return { ...DEFAULTS };
  }
}

/** Merge a patch into the stored settings. */
export function saveSettings(miniDir, patch) {
  const dir = miniDirOf(miniDir);
  const before = readSettings(dir);
  const after = sanitize(patch, before);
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
 * Effective runtime values: environment first, then settings.json.
 * `sources` reports where each value came from so the UI can label it.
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

// ── setup ──
/** When all three environment variables are set, no prompt or file is needed. */
export function fromEnv() {
  const e = process.env;
  const v = [e.MINI_BASE_URL, e.MINI_API_KEY, e.MINI_MODEL].map((s) => String(s || '').trim());
  return v.every(Boolean) ? { baseURL: v[0], apiKey: v[1], model: v[2] } : null;
}

/** Read the legacy local config only to pre-fill the prompt defaults. */
export function detect() {
  const file = configPath();
  let cfg;
  try {
    cfg = YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  const name = process.env.MINI_PROVIDER || DEFAULT_PROVIDER;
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
 * Minimal line reader with masked input. readline redraws bypass the output
 * hook, which would print the API key in clear text, so characters are handled
 * directly. Pipes and non-TTY input follow the same path.
 */
function createReader(input, output) {
  try {
    input.setEncoding?.('utf8');
  } catch {
    /* Streams from pipes may not support it. */
  }
  const raw = Boolean(input.isTTY && typeof input.setRawMode === 'function');
  if (raw) {
    try {
      input.setRawMode(true);
    } catch {
      /* Fall back to normal reads. */
    }
  }

  const queue = [];
  let waiting = null;
  let ended = false;
  let buf = '';
  let mask = false;
  let esc = false;
  let skipLF = false;

  const emit = (line) => {
    if (waiting) {
      const done = waiting;
      waiting = null;
      done(line);
    } else {
      queue.push(line);
    }
  };

  /* Echo only while a question is pending, so buffered input stays hidden. */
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
        output.write('\n');
        process.exit(130);
      }
      if (ch === '\x7f' || ch === '\b') {
        if (buf.length) {
          buf = buf.slice(0, -1);
          echo('\b \b');
        }
        continue;
      }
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
    /** Ask one line. The prompt is printed after the waiter is installed. */
    line({ mask: m = false, prompt = '' } = {}) {
      mask = m;
      const done = (v) => {
        mask = false;
        return v == null ? '' : String(v);
      };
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
          /* Already closed. */
        }
      }
      input.pause?.();
    },
  };
}

/**
 * Ask for the service settings and write `.mini/provider.json`.
 * Returns `{ ok, skipped, path }` or `{ ok: false, reason }`.
 */
export async function runSetup({ miniDir, force = false, input = process.stdin, output = process.stdout } = {}) {
  const dir = miniDirOf(miniDir);
  const file = providerPath(dir);
  if (!force && readProviderOverride(dir)) return { ok: true, skipped: true, reason: '已配置', path: file };
  if (!force && fromEnv()) return { ok: true, skipped: true, reason: '环境变量', path: file };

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

// Run the setup wizard when this file is executed directly.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await runSetup({ force: process.argv.includes('--force') });
  process.exitCode = result.ok ? 0 : 1;
}
