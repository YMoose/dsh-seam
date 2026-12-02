// 子进程（npm / tar / git）统一入口与 npm registry 查询。
// 统一 `shell: true`（兼容 Windows `npm.cmd`），命令行由本模块自行拼接与转义。
// 无法启动（ENOENT / exit 127 / Windows “不是内部或外部命令”）→ exit 2；E404 与其他故障严格区分。

import { spawn, spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { UnverifiedError } from './errors.mjs';

/** @param {string} arg */
export function quoteArg(arg) {
  if (process.platform === 'win32') {
    if (/^[A-Za-z0-9@+=:,./\\_~-]+$/.test(arg)) return arg;
    return `"${arg.replace(/"/g, '""')}"`;
  }
  if (/^[A-Za-z0-9@%+=:,./_~^-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** @type {Set<import('node:child_process').ChildProcess>} */
const activeChildren = new Set();

/**
 * 终止子进程及其派生的整个进程树（POSIX 进程组 / Windows taskkill /T）。
 * Windows 下严禁在 `taskkill` 启动前先 `child.kill()`，否则父壳 `cmd.exe` 提前退出会导致 `/T` 找不到子进程树。
 * @param {import('node:child_process').ChildProcess} child
 * @param {'SIGTERM' | 'SIGKILL'} [sig]
 * @param {boolean} [sync]
 */
function killChildTree(child, sig = 'SIGTERM', sync = false) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const fallbackKill = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill(sig);
    } catch {
      // 进程已退出
    }
  };
  try {
    if (process.platform === 'win32') {
      const args = ['/pid', String(child.pid), '/T', '/F'];
      if (sync) {
        const res = spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
        if (res.error || res.status !== 0) fallbackKill();
        return;
      }
      const killer = spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
      killer.unref();
      killer.on('error', fallbackKill);
      killer.on('close', (code) => {
        if (code !== 0) fallbackKill();
      });
    } else {
      process.kill(-child.pid, sig);
    }
  } catch {
    fallbackKill();
  }
}

/**
 * 终止当前所有仍在运行的子进程树（用于 SIGINT/SIGTERM 清理前防止子进程重建临时目录）。
 */
export function killActiveProcesses() {
  for (const child of [...activeChildren]) {
    killChildTree(child, 'SIGTERM', true);
  }
}

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} ProcessResult
 */

/**
 * 运行子进程并收集输出；只有“无法启动”或被 signal 中止会抛错，非零退出码交给调用方判定。
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal }} [options]
 * @returns {Promise<ProcessResult>}
 */
export function runProcess(command, args, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) {
    return Promise.reject(new UnverifiedError(`子进程 ${command} 已取消`));
  }
  const line = [command, ...args.map(quoteArg)].join(' ');
  return new Promise((resolve, reject) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(line, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      reject(new UnverifiedError(`无法启动子进程 ${command}：${/** @type {Error} */ (err).message}`));
      return;
    }
    activeChildren.add(child);
    let settled = false;
    let aborted = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let killTimer = null;

    const cleanup = () => {
      activeChildren.delete(child);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      killChildTree(child, 'SIGTERM');
      if (process.platform !== 'win32') {
        killTimer = setTimeout(() => killChildTree(child, 'SIGKILL'), 500);
        killTimer.unref();
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(aborted ? new UnverifiedError(`子进程 ${command} 已取消`) : new UnverifiedError(`无法启动子进程 ${command}：${err.message}`));
    });
    child.on('close', (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (aborted) {
        reject(new UnverifiedError(`子进程 ${command} 已取消`));
        return;
      }
      const exit = code ?? 1;
      const notFound =
        exit === 127 ||
        exit === 9009 ||
        (process.platform === 'win32' && exit === 1 && /is not recognized as an internal or external command|不是内部或外部命令/.test(stderr));
      if (notFound) {
        reject(new UnverifiedError(`无法启动子进程 ${command}（命令不存在）`, { hint: `请确认 ${command} 已安装并可在 PATH 中找到` }));
        return;
      }
      resolve({ code: exit, stdout, stderr });
    });
  });
}

/** @param {string} text */
function firstErrorLine(text) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.find((l) => /error/i.test(l)) ?? lines[0] ?? '（无输出）';
}

/**
 * registry 明确答复“不存在”：E404（包不存在）或 ETARGET（包存在但没有匹配的版本）。
 * @param {ProcessResult} r
 */
function isE404(r) {
  return /\b(E404|ETARGET)\b/.test(r.stdout) || /\b(E404|ETARGET)\b/.test(r.stderr);
}

/**
 * `npm view <spec> [fields...] --json`。
 * 返回 `{ found: false }` 仅限 registry 明确答复不存在（E404 或空结果）；其余故障抛 UnverifiedError。
 * @param {string} spec
 * @param {string[]} fields
 * @param {{ cwd?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ found: true, data: unknown } | { found: false }>}
 */
export async function npmView(spec, fields, options = {}) {
  const r = await runProcess('npm', ['view', spec, ...fields, '--json'], { cwd: options.cwd, signal: options.signal });
  if (r.code !== 0) {
    if (isE404(r)) return { found: false };
    throw new UnverifiedError(`npm view ${spec} 失败：${firstErrorLine(r.stderr || r.stdout)}`, {
      hint: '请检查网络与 npm registry 可用性后重试',
    });
  }
  const text = r.stdout.trim();
  if (text === '') return { found: false };
  try {
    return { found: true, data: JSON.parse(text) };
  } catch {
    throw new UnverifiedError(`npm view ${spec} 输出无法解析为 JSON`);
  }
}

/**
 * `npm pack <spec>` 到目标目录，返回压缩包绝对路径；E404 返回 null。
 * @param {string} spec
 * @param {string} destDir
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<string | null>}
 */
export async function npmPack(spec, destDir, options = {}) {
  const r = await runProcess('npm', ['pack', spec, '--json', '--pack-destination', destDir], { cwd: destDir, signal: options.signal });
  if (r.code !== 0) {
    if (isE404(r)) return null;
    throw new UnverifiedError(`npm pack ${spec} 失败：${firstErrorLine(r.stderr || r.stdout)}`, {
      hint: '请检查网络与 npm registry 可用性后重试',
    });
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw new UnverifiedError(`npm pack ${spec} 输出无法解析为 JSON`);
  }
  const first = Array.isArray(parsed) ? parsed[0] : undefined;
  const filename = first && typeof first === 'object' && 'filename' in first ? first.filename : undefined;
  if (typeof filename !== 'string') throw new UnverifiedError(`npm pack ${spec} 未返回压缩包文件名`);
  return join(destDir, basename(filename));
}
