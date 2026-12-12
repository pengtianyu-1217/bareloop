import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// ── models ──
/** Resolve the data directory; the default is `.mini` in the working directory. */
export function miniDirOf(miniDir) {
  return miniDir || path.join(process.cwd(), '.mini');
}

export function modelsPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'models.json');
}

export function approvalPath(miniDir) {
  return path.join(miniDirOf(miniDir), 'approval');
}

const MAX_PROVIDERS = 20;
const MAX_MODELS = 200;

function text(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function newProviderId() {
  return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

/** Normalize a price to `{ in, cached, out }`, or null when any field is invalid. */
function normPrice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v) => (v === '' || v == null ? NaN : Number(v));
  const inP = num(raw.in);
  const cachedP = num(raw.cached);
  const outP = num(raw.out);
  if (![inP, cachedP, outP].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return { in: inP, cached: cachedP, out: outP };
}

function normModel(raw) {
  const name = text(raw?.name, 200);
  if (!name) return null;
  const ctx = Number(raw?.context);
  const out = Number(raw?.output);
  return {
    name,
    context: Number.isFinite(ctx) && ctx > 0 ? Math.round(ctx) : 0,
    output: Number.isFinite(out) && out > 0 ? Math.round(out) : 0,
    toolCall: raw?.toolCall !== false,
    vision: raw?.vision !== false,
    price: raw?.price == null ? null : normPrice(raw.price),
  };
}

function normProvider(raw) {
  const name = text(raw?.name, 60);
  const baseURL = text(raw?.baseURL, 500).replace(/\/+$/, '');
  if (!name || !baseURL) return null;
  const models = [];
  const seen = new Set();
  for (const item of Array.isArray(raw?.models) ? raw.models : []) {
    const m = normModel(item);
    if (!m || seen.has(m.name)) continue;
    seen.add(m.name);
    models.push(m);
    if (models.length >= MAX_MODELS) break;
  }
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(String(raw?.id || '')) ? String(raw.id) : newProviderId();
  return { id, name, baseURL, apiKey: String(raw?.apiKey == null ? '' : raw.apiKey).trim(), models };
}

function pickIn(reg, providerId, model) {
  const name = text(model, 200);
  if (!name) return null;
  const providers = providerId ? reg.providers.filter((p) => p.id === providerId) : reg.providers;
  for (const provider of providers) {
    const entry = provider.models.find((m) => m.name === name);
    if (entry) return { provider, model: entry };
  }
  return null;
}

function pickAny(reg) {
  for (const provider of reg.providers) {
    if (provider.models.length) return { provider, model: provider.models[0] };
  }
  return null;
}

function ensureCurrent(reg) {
  const hit = reg.current ? pickIn(reg, reg.current.provider, reg.current.model) : null;
  if (hit) {
    reg.current = { provider: hit.provider.id, model: hit.model.name };
    return;
  }
  const any = pickAny(reg);
  reg.current = any ? { provider: any.provider.id, model: any.model.name } : null;
}

function normRegistry(raw) {
  const providers = [];
  const ids = new Set();
  for (const item of Array.isArray(raw?.providers) ? raw.providers : []) {
    const p = normProvider(item);
    if (!p) continue;
    while (ids.has(p.id)) p.id = newProviderId();
    ids.add(p.id);
    providers.push(p);
    if (providers.length >= MAX_PROVIDERS) break;
  }
  const reg = { version: 1, current: null, providers };
  const hit = pickIn(reg, text(raw?.current?.provider, 40), text(raw?.current?.model, 200));
  reg.current = hit ? { provider: hit.provider.id, model: hit.model.name } : null;
  ensureCurrent(reg);
  return reg;
}

function providerNameFor(baseURL) {
  try {
    return text(new URL(baseURL).hostname.replace(/^www\./, ''), 60) || 'default';
  } catch {
    return 'default';
  }
}

/** One-time import of the pre-registry files; later reads use models.json only. */
function migrateLegacy(dir) {
  const reg = { version: 1, current: null, providers: [] };
  let old = null;
  try {
    old = JSON.parse(fs.readFileSync(path.join(dir, 'provider.json'), 'utf8'));
  } catch {
    old = null;
  }
  if (!old || typeof old !== 'object') return reg;
  const baseURL = text(old.baseURL, 500).replace(/\/+$/, '');
  if (!baseURL) return reg;
  let modelName = text(old.model, 200);
  try {
    const saved = fs.readFileSync(path.join(dir, 'model'), 'utf8').trim();
    if (saved) modelName = text(saved, 200);
  } catch {
    /* No remembered selection. */
  }
  let price = null;
  try {
    const table = JSON.parse(fs.readFileSync(path.join(dir, 'pricing.json'), 'utf8'));
    if (modelName && table && table[modelName]) price = normPrice(table[modelName]);
  } catch {
    /* No saved price table. */
  }
  const provider = normProvider({
    name: providerNameFor(baseURL),
    baseURL,
    apiKey: old.apiKey,
    models: modelName ? [{ name: modelName, price }] : [],
  });
  if (!provider) return reg;
  reg.providers.push(provider);
  if (provider.models.length) reg.current = { provider: provider.id, model: provider.models[0].name };
  return reg;
}

let registryCache = { file: '', mtimeMs: -1, raw: null };

function writeRegistry(dir, reg) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(modelsPath(dir), JSON.stringify(reg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  registryCache = { file: '', mtimeMs: -1, raw: null };
}

export function readRegistry(miniDir) {
  const dir = miniDirOf(miniDir);
  const file = modelsPath(dir);
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (mtimeMs >= 0 && registryCache.file === file && registryCache.mtimeMs === mtimeMs) {
    return normRegistry(registryCache.raw);
  }
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== 'object') {
    const migrated = migrateLegacy(dir);
    if (migrated.providers.length) {
      try {
        writeRegistry(dir, migrated);
        mtimeMs = fs.statSync(file).mtimeMs;
        raw = migrated;
      } catch {
        /* Keep the migrated view even when it cannot be persisted. */
      }
    }
    registryCache = { file, mtimeMs, raw: raw || migrated };
    return normRegistry(raw || migrated);
  }
  registryCache = { file, mtimeMs, raw };
  return normRegistry(raw);
}

export function catalog(miniDir) {
  const reg = readRegistry(miniDir);
  return { current: reg.current, providers: reg.providers };
}

export function hasUsableModel(miniDir) {
  const reg = readRegistry(miniDir);
  const hit = reg.current ? pickIn(reg, reg.current.provider, reg.current.model) : null;
  return Boolean(hit && hit.provider.baseURL && hit.model.name);
}

/** Resolve the effective model configuration. Throws when nothing usable exists. */
export function loadConfig(opts = {}) {
  const miniDir = miniDirOf(opts.miniDir);
  const reg = readRegistry(miniDir);
  const hit = reg.current ? pickIn(reg, reg.current.provider, reg.current.model) : null;
  const env = process.env;
  const envBase = text(env.MINI_BASE_URL, 500).replace(/\/+$/, '');
  const envKey = String(env.MINI_API_KEY == null ? '' : env.MINI_API_KEY).trim();
  const envModel = text(env.MINI_MODEL, 200);
  const baseURL = envBase || hit?.provider.baseURL || '';
  const apiKey = envKey || hit?.provider.apiKey || '';
  const model = envModel || hit?.model.name || '';
  if (!baseURL || !model) {
    throw new Error('还没有可用模型：在网页「设置 → 模型」里添加服务商和模型，或设置 MINI_BASE_URL、MINI_MODEL。');
  }
  const endpointFromEnv = Boolean(envBase || envKey);
  return {
    baseURL: baseURL.replace(/\/+$/, ''),
    apiKey,
    model,
    providerId: endpointFromEnv ? '' : hit?.provider.id || '',
    providerName: endpointFromEnv ? 'env' : hit?.provider.name || '',
    source: envBase || envKey || envModel ? 'env' : 'file',
  };
}

/** Find a model by provider id (optional) and model name. */
export function findModel(miniDir, model, providerId) {
  const reg = readRegistry(miniDir);
  const hit = pickIn(reg, providerId, model);
  if (!hit) return { ok: false, reason: '没有这个模型：' + (text(model, 200) || '（空）') };
  return { ok: true, provider: hit.provider, model: hit.model };
}

/** Remember the selection so the next launch and new sessions use it. */
export function selectModel(miniDir, providerId, model) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const hit = pickIn(reg, providerId, model);
  if (!hit) return { ok: false, reason: '没有这个模型：' + (text(model, 200) || '（空）') };
  reg.current = { provider: hit.provider.id, model: hit.model.name };
  try {
    writeRegistry(dir, reg);
  } catch (err) {
    return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
  }
  return { ok: true, provider: hit.provider, model: hit.model };
}

/** Create or update a provider. An omitted apiKey keeps the stored key. */
export function saveProvider(miniDir, input) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const name = text(input?.name, 60);
  const baseURL = text(input?.baseURL, 500).replace(/\/+$/, '');
  if (!name) return { ok: false, reason: '服务商名称不能为空' };
  if (!/^https?:\/\//i.test(baseURL)) return { ok: false, reason: '地址要以 http:// 或 https:// 开头' };
  const id = text(input?.id, 40);
  const existing = id ? reg.providers.find((p) => p.id === id) : null;
  if (id && !existing) return { ok: false, reason: '没有这个服务商' };
  if (!existing && reg.providers.length >= MAX_PROVIDERS) return { ok: false, reason: '服务商最多 ' + MAX_PROVIDERS + ' 个' };
  if (reg.providers.some((p) => p.name === name && p !== existing)) return { ok: false, reason: '已有同名服务商：' + name };
  const hasKey = Boolean(input) && Object.prototype.hasOwnProperty.call(input, 'apiKey');
  const apiKey = hasKey ? String(input.apiKey == null ? '' : input.apiKey).trim() : existing?.apiKey || '';
  let provider;
  if (existing) {
    existing.name = name;
    existing.baseURL = baseURL;
    existing.apiKey = apiKey;
    provider = existing;
  } else {
    provider = { id: newProviderId(), name, baseURL, apiKey, models: [] };
    reg.providers.push(provider);
  }
  ensureCurrent(reg);
  try {
    writeRegistry(dir, reg);
  } catch (err) {
    return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
  }
  return { ok: true, provider, current: reg.current };
}

export function deleteProvider(miniDir, id) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const idx = reg.providers.findIndex((p) => p.id === id);
  if (idx < 0) return { ok: false, reason: '没有这个服务商' };
  reg.providers.splice(idx, 1);
  if (reg.current?.provider === id) reg.current = null;
  ensureCurrent(reg);
  try {
    writeRegistry(dir, reg);
  } catch (err) {
    return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
  }
  return { ok: true, current: reg.current, removed: id };
}

/** Create or update one model. `original` renames an existing model id. */
export function saveModelEntry(miniDir, providerId, input) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const provider = reg.providers.find((p) => p.id === providerId);
  if (!provider) return { ok: false, reason: '没有这个服务商' };
  if (input?.price != null && !normPrice(input.price)) {
    return { ok: false, reason: '单价三项都要填非负数（元/百万 token），或全部留空' };
  }
  const entry = normModel(input);
  if (!entry) return { ok: false, reason: '模型 id 不能为空' };
  const original = text(input?.original, 200);
  if (original && original !== entry.name) {
    const oldIdx = provider.models.findIndex((m) => m.name === original);
    if (oldIdx >= 0) provider.models.splice(oldIdx, 1);
    if (reg.current?.provider === providerId && reg.current.model === original) reg.current.model = entry.name;
  }
  const idx = provider.models.findIndex((m) => m.name === entry.name);
  if (idx >= 0) provider.models[idx] = entry;
  else {
    if (provider.models.length >= MAX_MODELS) return { ok: false, reason: '一个服务商最多 ' + MAX_MODELS + ' 个模型' };
    provider.models.push(entry);
  }
  ensureCurrent(reg);
  try {
    writeRegistry(dir, reg);
  } catch (err) {
    return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
  }
  return { ok: true, entry, current: reg.current };
}

export function deleteModelEntry(miniDir, providerId, model) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const provider = reg.providers.find((p) => p.id === providerId);
  if (!provider) return { ok: false, reason: '没有这个服务商' };
  const name = text(model, 200);
  if (!provider.models.some((m) => m.name === name)) return { ok: false, reason: '没有这个模型：' + name };
  provider.models = provider.models.filter((m) => m.name !== name);
  if (reg.current?.provider === providerId && reg.current.model === name) reg.current = null;
  ensureCurrent(reg);
  try {
    writeRegistry(dir, reg);
  } catch (err) {
    return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
  }
  return { ok: true, current: reg.current, removed: name };
}

/** Add remotely listed models that the provider does not have yet. */
export function addModels(miniDir, providerId, names) {
  const dir = miniDirOf(miniDir);
  const reg = readRegistry(dir);
  const provider = reg.providers.find((p) => p.id === providerId);
  if (!provider) return { ok: false, reason: '没有这个服务商' };
  let added = 0;
  for (const raw of Array.isArray(names) ? names : []) {
    const name = text(raw, 200);
    if (!name || provider.models.some((m) => m.name === name)) continue;
    if (provider.models.length >= MAX_MODELS) break;
    provider.models.push({ name, context: 0, output: 0, toolCall: true, vision: true, price: null });
    added++;
  }
  ensureCurrent(reg);
  if (added) {
    try {
      writeRegistry(dir, reg);
    } catch (err) {
      return { ok: false, reason: '写不进模型配置：' + (err?.message || String(err)) };
    }
  }
  return { ok: true, added, total: provider.models.length };
}

/** Context window, max output, vision support and price for a model. */
export function modelInfo(model, miniDir, providerId) {
  const reg = readRegistry(miniDir);
  const hit = pickIn(reg, providerId, model) || pickIn(reg, '', model);
  return {
    context: hit?.model.context || 0,
    output: hit?.model.output || 0,
    vision: hit ? hit.model.vision !== false : true,
    price: hit?.model.price || null,
  };
}

/** GET {baseURL}/models with a short timeout; returns model ids. */
export async function listRemoteModels(baseURL, apiKey) {
  const url = String(baseURL || '').replace(/\/+$/, '') + '/models';
  const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  } catch (err) {
    const code = err?.cause?.code || err?.cause?.errors?.[0]?.code || '';
    throw new Error('连不上接口' + (code ? '（' + code + '）' : '') + '：' + url);
  }
  if (!res.ok) throw new Error('接口返回 ' + res.status + '：' + (await res.text()).slice(0, 200));
  const data = await res.json();
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const names = rows
    .map((m) => (typeof m === 'string' ? m : m?.id))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (!names.length) throw new Error('接口没有返回模型列表');
  return { names: [...new Set(names)], ms: Date.now() - started };
}

/** Price table keyed by model name; the current provider wins on duplicates. */
export function pricingTable(miniDir) {
  const reg = readRegistry(miniDir);
  const out = {};
  const apply = (p) => {
    for (const m of p.models) if (m.price) out[m.name] = m.price;
  };
  reg.providers.forEach((p) => {
    if (p.id !== reg.current?.provider) apply(p);
  });
  const current = reg.providers.find((p) => p.id === reg.current?.provider);
  if (current) apply(current);
  return out;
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
/** When the endpoint and model come from the environment, no prompt or file is needed. */
export function fromEnv() {
  const e = process.env;
  const baseURL = text(e.MINI_BASE_URL, 500);
  const model = text(e.MINI_MODEL, 200);
  if (!baseURL || !model) return null;
  return { baseURL, apiKey: String(e.MINI_API_KEY || '').trim(), model };
}

function uniqueProviderName(reg, base, exceptId) {
  const used = new Set(reg.providers.filter((p) => p.id !== exceptId).map((p) => p.name));
  const root = text(base, 56) || 'default';
  let name = root;
  let i = 2;
  while (used.has(name)) name = root + '-' + i++;
  return name;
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
 * Ask for the service settings and write `.mini/models.json`.
 * Returns `{ ok, skipped, path }` or `{ ok: false, reason }`.
 */
export async function runSetup({ miniDir, force = false, input = process.stdin, output = process.stdout } = {}) {
  const dir = miniDirOf(miniDir);
  const file = modelsPath(dir);
  if (!force && hasUsableModel(dir)) return { ok: true, skipped: true, reason: '已配置', path: file };
  if (!force && fromEnv()) return { ok: true, skipped: true, reason: '环境变量', path: file };

  const reg = readRegistry(dir);
  const hit = reg.current ? pickIn(reg, reg.current.provider, reg.current.model) : null;
  const guess = {
    baseURL: hit?.provider.baseURL || '',
    apiKey: hit?.provider.apiKey || '',
    model: hit?.model.name || '',
  };
  const say = (t = '') => output.write(t + '\n');

  say('');
  say('  模型服务');
  say('  ' + '─'.repeat(46));
  say('  OpenAI 兼容的 /chat/completions，模型要支持 tools 调用和流式返回。');
  if (guess.baseURL) say('  回车采用方括号里的值，只改想改的那一项就行。');
  else say('  服务地址是供应商给的接口根，形如 https://api.example.com/v1。');
  say('');

  const ask = createReader(input, output);
  const line = async (label, hint, mask = false, example = '') => {
    const tail = hint ? ' [' + hint + ']' : example ? '（例 ' + example + '）' : '';
    return ask.line({ mask, prompt: '    ' + label + tail + ' : ' });
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const rawBase = await line('服务地址', guess.baseURL || '', false, 'https://api.example.com/v1');
      const baseURL = (rawBase || guess.baseURL || '').replace(/\/+$/, '');
      const keyHint = guess.apiKey ? '回车沿用已存的' : '本地服务可留空';
      const apiKey = (await line('密钥', keyHint, true, 'sk-...，输入不回显')) || guess.apiKey || '';

      let model = '';
      if (baseURL) {
        say('  读取模型列表…');
        let names = null;
        try {
          names = (await listRemoteModels(baseURL, apiKey)).names;
        } catch {
          names = null;
        }
        if (names && names.length) {
          const shown = names.slice(0, 30);
          say('  接口里的模型：');
          shown.forEach((n, i) => say('    [' + (i + 1) + '] ' + n));
          if (names.length > shown.length) say('    还有 ' + (names.length - shown.length) + ' 个，直接输入 id');
          const pick = await line('模型（编号或 id）', guess.model || '', false, '1');
          const idx = Number(pick);
          model = Number.isInteger(idx) && idx >= 1 && idx <= names.length ? names[idx - 1] : pick || guess.model || '';
        } else {
          say('  （读不到模型列表，直接输入模型名）');
          const rawModel = await line('模型名', guess.model || '', false, '供应商文档里的模型 id');
          model = rawModel || guess.model || '';
        }
      }

      if (!baseURL || !model) {
        say('');
        say('  地址和模型名必填，再来一次。');
        say('');
        continue;
      }
      if (!/^https?:\/\//i.test(baseURL)) {
        say('');
        say('  服务地址要以 http:// 或 https:// 开头，再来一次。');
        say('');
        continue;
      }

      const name = uniqueProviderName(reg, hit?.provider.name || providerNameFor(baseURL), hit?.provider.id);
      const stored = saveProvider(dir, { id: hit?.provider.id, name, baseURL, apiKey });
      if (!stored.ok) {
        say('');
        say('  没写进去：' + stored.reason);
        say('');
        return { ok: false, reason: stored.reason };
      }
      const entry = saveModelEntry(dir, stored.provider.id, {
        name: model,
        context: hit?.model.context || 0,
        output: hit?.model.output || 0,
        toolCall: true,
        price: hit?.model.price || null,
      });
      if (!entry.ok) {
        say('');
        say('  没写进去：' + entry.reason);
        say('');
        return { ok: false, reason: entry.reason };
      }
      const chosen = selectModel(dir, stored.provider.id, model);

      say('');
      say('  已存 ' + file);
      say('  以后直接启动，不再问。改配置跑 bareloop setup，网页里也能在「设置 → 模型」改。');
      say('');
      return { ok: true, path: file, baseURL: stored.provider.baseURL, model: chosen.ok ? chosen.model.name : model };
    }

    say('  三次都没填对。');
    if (ask.ended()) say('  标准输入已经结束，这里没法问答：先在终端里跑一次 bareloop setup。');
    say('  也可以设环境变量 MINI_BASE_URL、MINI_MODEL（密钥可选）再启动。');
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
