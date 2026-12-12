/**
 * 平台差异全收在这一个文件里：怎么起 shell、怎么杀进程、文件系统要不要区分大小写、
 * 子进程环境。平台判断集中在这里；分散之后 Windows 上改一次、Linux 上漏一处，
 * 要等换机器才暴露。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** Windows 和 macOS 的默认文件系统不区分大小写；Linux 区分。glob 的匹配按它来。 */
export const CASE_INSENSITIVE_FS = IS_WIN || IS_MAC;

// PowerShell 5.1 的 Get-Content/Set-Content/Out-File 默认按 ANSI（GBK）读写文件，
// 中文经它们中转一次就变成乱码并不可逆。这里把默认编码钉死成 UTF-8。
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

/** POSIX 侧那个 shell：$SHELL 优先，其次 bash，最后 sh。定了就不再变。 */
function findPosixShell() {
  const seen = new Set();
  for (const c of [process.env.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/sh', '/usr/bin/sh']) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* 试下一个 */
    }
  }
  return '/bin/sh';
}

const POSIX_SHELL = IS_WIN ? '' : findPosixShell();

/** 提示词和工具说明里该写的 shell 名字。 */
export const SHELL_LABEL = IS_WIN ? 'Windows PowerShell 5.1' : POSIX_SHELL.split('/').pop() + '（POSIX shell）';

/** 一条命令怎么交给 shell 跑。返回 { file, args }，给 spawn 直接用。 */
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
 * 起子进程要不要单独立一个进程组：POSIX 上要。
 * 不立的话孩子和 node 同组，killTree 的负号杀整组会抛 ESRCH，回落到只杀壳本身，
 * 孙进程留着输出管道不撒手——'close' 永远不来，连超时都收不了尾。
 * 前台 shell 和后台任务都用它。
 */
export const DETACH_JOB = !IS_WIN;

/**
 * 杀掉进程连同它拉起来的子进程。
 * Windows 用 taskkill /T；POSIX 子进程是 detached 起的（自己是组长），负号杀整组。
 * force 只在 POSIX 上有区别：SIGTERM 不理会的老赖补一刀 SIGKILL。
 */
export function killTree(pid, { force = false } = {}) {
  const n = Number(pid);
  if (!n) return;
  if (IS_WIN) {
    try {
      // spawn 自己也要挂 error：机器上没有 taskkill 时会直接冒 uncaught，把壳带下去
      spawn('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } catch {
      /* 进程可能已经没了 */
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
      /* 已经退出 */
    }
  }
}

/**
 * 子进程环境：把编码钉成 UTF-8。
 * Python 靠 PYTHONIOENCODING/PYTHONUTF8；POSIX 上很多工具看 LANG，locale 是 C 时会
 * 把中文输出成 ? 甚至直接报错，所以没设就补一个 C.UTF-8。
 */
export function spawnEnv(extra) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...extra };
  if (!IS_WIN && !env.LC_ALL && !env.LANG) env.LANG = 'C.UTF-8';
  return env;
}
