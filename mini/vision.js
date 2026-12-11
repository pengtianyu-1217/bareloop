/**
 * 看图：把图片交给视觉模型，拿回一段文字描述。
 * 走的是同一个 OpenAI 兼容接口和同一把 key，只换模型名。
 * 想换模型：设 MINI_VISION_MODEL，或在 .mini/vision 里写一个模型名。
 */
import { execFile } from 'node:child_process';
import { IS_WIN } from './platform.js';
import { readSettings } from './settings.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_VISION_MODEL = 'deepseek/deepseek-v4-flash-vision-exp';

const MAX_BYTES = 12 * 1024 * 1024; // 再大先裁一下，转成 base64 还要再涨三分之一
const SHRINK_OVER = 3_500_000; // 大图先缩成 1600px 的 JPEG：省 token 也省带宽
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};
const DEFAULT_ASK =
  '把这张图里有什么说清楚：主体、画面里的文字（原文照抄）、如果是界面就说明布局和各个区域、颜色和状态。看不清就说看不清，不要猜。';

/** 这个路径看着是不是图片。 */
export function isImage(file) {
  return Boolean(MIME[path.extname(String(file)).toLowerCase()]);
}

/** 视觉模型名：环境变量 > 设置面板（settings.json）> .mini/vision > 默认值。 */
export function visionModel(miniDir) {
  const env = String(process.env.MINI_VISION_MODEL || '').trim();
  if (env) return env;
  const fromSettings = String(readSettings(miniDir).visionModel || '').trim();
  if (fromSettings) return fromSettings;
  try {
    const saved = String(fs.readFileSync(path.join(miniDir, 'vision'), 'utf8')).trim();
    if (saved) return saved;
  } catch {
    /* 没配就用默认的 */
  }
  return DEFAULT_VISION_MODEL;
}

function runPowerShell(script, timeout) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout, windowsHide: true },
      (err, stdout, stderr) => resolve({ err, stderr: String(stderr || '') })
    );
  });
}

/** ImageMagick 在哪（POSIX 上缩图要用）：magick 是 7.x，convert 是 6.x。 */
function magickBin() {
  for (const p of [
    '/usr/bin/magick', '/usr/local/bin/magick', '/opt/homebrew/bin/magick',
    '/usr/bin/convert', '/usr/local/bin/convert', '/opt/homebrew/bin/convert',
  ]) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

/**
 * 大图缩到长边 1600 的 JPEG，返回临时文件路径；缩不了返回 null。
 * Windows 用系统自带的 System.Drawing（PowerShell，不用装东西）；
 * Linux/macOS 找 ImageMagick。两个都没有就返回 null——宁可直接发原图，
 * 也别因为缩图失败让整张图看不了。
 */
async function shrink(file) {
  const out = path.join(os.tmpdir(), 'mini-img-' + process.pid + '-' + Date.now() + '.jpg');
  if (!IS_WIN) {
    const bin = magickBin();
    if (!bin) return null;
    try {
      // 没有 shell，所以 1600x1600> 里的 > 不会被当成重定向
      await new Promise((resolve, reject) => {
        execFile(bin, [file, '-resize', '1600x1600>', '-quality', '85', out], { timeout: 60000 }, (err, stdout, stderr) => {
          if (err) {
            err.stderr = String(stderr || '');
            reject(err);
          } else resolve();
        });
      });
    } catch (err) {
      await fsp.unlink(out).catch(() => {});
      throw new Error('图片太大，缩图也失败了：' + (String(err.stderr || '').split('\n')[0] || err.message));
    }
    return out;
  }
  const q = (s) => String(s).replace(/'/g, "''");
  const script =
    "Add-Type -AssemblyName System.Drawing; " +
    "$src = [System.Drawing.Image]::FromFile('" + q(file) + "'); " +
    'try { ' +
    '$w = $src.Width; $h = $src.Height; ' +
    '$s = [Math]::Min(1, 1600 / [Math]::Max($w, $h)); ' +
    '$nw = [int]($w * $s); $nh = [int]($h * $s); ' +
    '$bmp = New-Object System.Drawing.Bitmap($nw, $nh); ' +
    '$g = [System.Drawing.Graphics]::FromImage($bmp); ' +
    '$g.InterpolationMode = 2; $g.PixelOffsetMode = 2; $g.SmoothingMode = 2; ' +
    '$g.DrawImage($src, 0, 0, $nw, $nh); ' +
    "$bmp.Save('" + q(out) + "', [System.Drawing.Imaging.ImageFormat]::Jpeg); " +
    '$g.Dispose(); $bmp.Dispose() ' +
    '} finally { $src.Dispose() }';
  const r = await runPowerShell(script, 60000);
  if (r.err) {
    await fsp.unlink(out).catch(() => {});
    throw new Error('图片太大，缩图也失败了：' + (r.stderr.split('\n')[0] || r.err.message));
  }
  return out;
}

/**
 * 让视觉模型描述一张图。返回 { text, model, bytes }；看不了就抛错并说清原因。
 */
export async function describeImage({ config, file, question, miniDir, signal }) {
  const ext = path.extname(String(file)).toLowerCase();
  const mime = MIME[ext];
  if (!mime) throw new Error('不是能看的图片格式（' + (ext || '无扩展名') + '），支持 png/jpg/webp/gif/bmp');
  const st = await fsp.stat(file);
  if (!st.isFile()) throw new Error('不是文件：' + file);
  if (!st.size) throw new Error('图片是空的');
  if (st.size > MAX_BYTES) throw new Error('图片太大（' + (st.size / 1048576).toFixed(1) + ' MB），先裁到 12 MB 以内');

  let data = await fsp.readFile(file);
  let type = mime;
  let tmp = '';
  if (st.size > SHRINK_OVER) {
    const small = await shrink(file); // 缩不了就是 null：直接发原图，别让图片看不了
    if (small) {
      tmp = small;
      data = await fsp.readFile(tmp);
      type = 'image/jpeg';
    }
  }

  try {
    const model = visionModel(miniDir);
    const ask = String(question || '').trim() || DEFAULT_ASK;
    const res = await fetch(config.baseURL + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: ask },
              { type: 'image_url', image_url: { url: 'data:' + type + ';base64,' + data.toString('base64') } },
            ],
          },
        ],
      }),
      signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const hint = res.status === 404 || res.status === 400 ? '（看不了就换个模型名：.mini/vision 或 MINI_VISION_MODEL）' : '';
      throw new Error('视觉模型请求失败 (' + res.status + ')：' + detail.slice(0, 300) + hint);
    }
    const json = await res.json();
    const m = json.choices?.[0]?.message;
    if (!m) throw new Error('视觉模型返回为空：' + JSON.stringify(json).slice(0, 300));
    return { text: String(m.content ?? ''), model, bytes: data.length };
  } finally {
    if (tmp) await fsp.unlink(tmp).catch(() => {});
  }
}
