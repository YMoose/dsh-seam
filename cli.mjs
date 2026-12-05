#!/usr/bin/env node
// dsh-seam 根 CLI 入口：
//   - scan / verify：转发至 payload/scripts/dsh-seam.mjs
//   - sync [--into <dir>] [--source <dir>] [--update]：将验证脚本与 DSH 耦合面测试库单向同步至插件仓库

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli as runPayloadCli } from './payload/scripts/dsh-seam.mjs';
import { flag, parseArgs, stringOption } from './payload/scripts/lib/args.mjs';
import { EXIT_OK, EXIT_UNVERIFIED, UnverifiedError, UsageError } from './payload/scripts/lib/errors.mjs';
import { toPosix } from './payload/scripts/lib/locate.mjs';
import { log } from './payload/scripts/lib/log.mjs';
import { runProcess } from './payload/scripts/lib/npm.mjs';
import { compareVersions, parseVersion } from './payload/scripts/lib/semver.mjs';
import { TOOL_VERSION } from './payload/scripts/lib/version.mjs';

const DEFAULT_SOURCE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REMOTE = 'https://github.com/YMoose/dsh-seam';
const MANAGED_GIT_PATHS = ['scripts/dsh-seam.mjs', 'scripts/lib', 'tests/seam'];

const USAGE = `usage: dsh-seam <command> [options]
  scan   [--write | --check [--implicit] | --json] [--tsconfig <path>] [--recursive] [--root <dir>]
  verify [--upstream <ver|tag> | --types-root <dir>] [--tsconfig <path>] [--recursive] [--root <dir>]
  sync   [--into <dir>] [--source <dir>] [--update]`;

/** @type {import('./payload/scripts/lib/args.mjs').CommandSpec} */
const SYNC_SPEC = {
  options: {
    into: 'string',
    source: 'string',
    update: 'boolean',
  },
  usage: 'dsh-seam sync [--into <dir>] [--source <dir>] [--update]',
};

/** @param {string} p */
function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 归一化 git remote / package.json#repository URL 到可移植 HTTPS 形式；
 * 非 URL（如本地测试用裸仓路径）原样保留。
 * @param {string} url
 */
export function normalizeRepoUrl(url) {
  const raw = url.trim();
  let candidate = raw.replace(/^git\+/, '');
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(candidate);
  if (scp && scp[1] && scp[2]) {
    candidate = `https://${scp[1]}/${scp[2]}`;
  } else if (candidate.startsWith('ssh://')) {
    const ssh = /^ssh:\/\/[^/@]+@([^/:]+)(?::\d+)?\/(.+)$/.exec(candidate);
    if (ssh && ssh[1] && ssh[2]) candidate = `https://${ssh[1]}/${ssh[2]}`;
  }
  if (/^https:\/\/ssh\.github\.com\//.test(candidate)) {
    candidate = candidate.replace(/^https:\/\/ssh\.github\.com\//, 'https://github.com/');
  }
  candidate = candidate.replace(/\.git$/, '');
  if (!/^https?:\/\//.test(candidate)) {
    if (/^[\w.-]+\/[\w.-]+$/.test(candidate)) candidate = `https://github.com/${candidate}`;
    else return raw;
  }
  return candidate.replace(
    /^https:\/\/codeload\.github\.com\/([\w.-]+)\/([\w.-]+)\/tar\.gz\/.*$/,
    'https://github.com/$1/$2',
  );
}

/**
 * 从源目录解析远端仓库地址：优先 `git remote get-url origin`，其次 `package.json#repository` / `_resolved`，最后默认官方仓。
 * @param {string} sourceDir
 * @returns {Promise<string>}
 */
async function resolveRemoteUrl(sourceDir) {
  if (!existsSync(join(sourceDir, '.git')) && existsSync(join(sourceDir, 'HEAD')) && isDir(join(sourceDir, 'refs'))) {
    return sourceDir;
  }
  if (existsSync(join(sourceDir, '.git'))) {
    const probed = await runProcess('git', ['-C', sourceDir, 'remote', 'get-url', 'origin']);
    if (probed.code === 0 && probed.stdout.trim() !== '') {
      return normalizeRepoUrl(probed.stdout.trim());
    }
  }
  const pkgPath = join(sourceDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const repository = pkg?.repository;
      if (typeof repository === 'string' && repository.trim() !== '') return normalizeRepoUrl(repository);
      if (typeof repository?.url === 'string' && repository.url.trim() !== '') return normalizeRepoUrl(repository.url);
      if (typeof pkg?._resolved === 'string' && pkg._resolved.trim() !== '') return normalizeRepoUrl(pkg._resolved);
    } catch {
      // 忽略 package.json 读取失败，回落至默认远端
    }
  }
  return DEFAULT_REMOTE;
}

/**
 * 从消费仓当前已同步的 `scripts/lib/version.mjs` 读取工具版本；缺失或不可解析返回 null。
 * @param {string} intoDir
 */
function readSyncedToolVersion(intoDir) {
  const versionFile = join(intoDir, 'scripts', 'lib', 'version.mjs');
  if (!existsSync(versionFile)) return null;
  try {
    const text = readFileSync(versionFile, 'utf8');
    const m = /TOOL_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text);
    return m ? parseVersion(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * 收集源仓库 `payload/` 中需要同步到消费仓的文件（相对 `payload/` 的 POSIX 路径）。
 * 仅同步 `scripts/dsh-seam.mjs`、`scripts/lib/` 下的 `.mjs` 与 `tests/seam/` 下的 `.mjs` / `.d.mts`；
 * `tests/mechanism/` 与其他目录绝不同步。
 * @param {string} sourceDir
 * @returns {string[]}
 */
function collectPayloadFiles(sourceDir) {
  const payloadDir = join(sourceDir, 'payload');
  if (!isDir(payloadDir)) {
    throw new UnverifiedError(`源目录缺少 payload/：${payloadDir}`);
  }
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir @param {string} prefix */
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (rel === 'scripts/dsh-seam.mjs' || (rel.startsWith('scripts/lib/') && rel.endsWith('.mjs'))) {
        out.push(rel);
      } else if (rel.startsWith('tests/seam/') && (rel.endsWith('.mjs') || rel.endsWith('.d.mts'))) {
        out.push(rel);
      }
    }
  };
  walk(payloadDir, '');
  if (!out.includes('scripts/dsh-seam.mjs') || !out.includes('tests/seam/index.mjs')) {
    throw new UnverifiedError(`源仓库 payload/ 不完整（缺少 scripts/dsh-seam.mjs 或 tests/seam/index.mjs）：${payloadDir}`);
  }
  return out.sort();
}

/**
 * 检查消费仓必须是 Git 仓库，且目标同步路径无未提交修改。
 * @param {string} intoDir
 */
async function assertCleanConsumerRepo(intoDir) {
  if (!isDir(intoDir)) {
    throw new UnverifiedError(`目标目录不存在：${intoDir}`);
  }
  const inside = await runProcess('git', ['-C', intoDir, 'rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    throw new UnverifiedError(`目标目录不是 Git 仓库，拒绝同步覆盖：${intoDir}`, {
      hint: '请在 Git 仓库中运行 dsh-seam sync',
    });
  }
  const status = await runProcess('git', ['-C', intoDir, 'status', '--porcelain', '--', ...MANAGED_GIT_PATHS]);
  if (status.code !== 0) {
    throw new UnverifiedError(`无法检查目标仓库 Git 状态：${(status.stderr || status.stdout).trim()}`);
  }
  const dirty = status.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '');
  if (dirty.length > 0) {
    throw new UnverifiedError(`目标同步路径存在未提交修改，拒绝覆盖：\n  ${dirty.join('\n  ')}`, {
      hint: '请先提交或还原目标仓库中 scripts/dsh-seam.mjs、scripts/lib 与 tests/seam 的改动后再同步',
    });
  }
}

/**
 * 检查本地源仓库 `payload/` 不存在未提交修改（非 Git 目录如 npx 解包目录直接放行）。
 * @param {string} sourceDir
 */
async function assertCleanSourcePayload(sourceDir) {
  if (!isDir(sourceDir)) {
    throw new UnverifiedError(`源目录不存在：${sourceDir}`);
  }
  if (!existsSync(join(sourceDir, '.git'))) return;
  const status = await runProcess('git', ['-C', sourceDir, 'status', '--porcelain', '--', 'payload']);
  if (status.code !== 0) {
    throw new UnverifiedError(`无法检查源仓库 Git 状态：${(status.stderr || status.stdout).trim()}`);
  }
  const dirty = status.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '');
  if (dirty.length > 0) {
    throw new UnverifiedError(`源仓库 payload/ 存在未提交修改，拒绝同步：\n  ${dirty.join('\n  ')}`, {
      hint: '请先在 dsh-seam 源仓库 git commit payload/ 改动后再运行 sync',
    });
  }
}

/**
 * 清理目标受管子目录（`scripts/lib` 与 `tests/seam`）中已不在同步清单中的废弃文件及空目录。
 * 绝不触碰目标仓库自有脚本（如 `scripts/` 下的其他文件）。
 * @param {string} intoDir
 * @param {string} managedSubdir
 * @param {Set<string>} expectedRelSet
 * @returns {string[]} 已移除的相对路径
 */
function pruneObsoleteInDir(intoDir, managedSubdir, expectedRelSet) {
  const rootSub = join(intoDir, managedSubdir);
  if (!isDir(rootSub)) return [];
  /** @type {string[]} */
  const removed = [];

  /** @param {string} dir @returns {boolean} 是否为空目录 */
  const walk = (dir) => {
    let remaining = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(abs)) rmSync(abs, { recursive: true, force: true });
        else remaining++;
      } else {
        const rel = toPosix(relative(intoDir, abs));
        if (!expectedRelSet.has(rel)) {
          rmSync(abs, { force: true });
          removed.push(rel);
        } else {
          remaining++;
        }
      }
    }
    return remaining === 0;
  };

  walk(rootSub);
  return removed;
}

/**
 * 判断真实路径是否位于根目录之内（Windows 下忽略盘符大小写）。
 * @param {string} targetReal
 * @param {string} rootReal
 */
function isWithinRealRoot(targetReal, rootReal) {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 逐级核对 `<intoDir>/<rel>` 的既有前缀与目标路径：遇到任意符号链接（无论指向仓外、仓内非受管路径还是悬空）立即返回 exit 2。
 * @param {string} rootReal
 * @param {string} intoDir
 * @param {string} rel POSIX 相对路径
 */
function assertTargetPathWithinRoot(rootReal, intoDir, rel) {
  const parts = rel.split('/');
  let cur = intoDir;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    /** @type {import('node:fs').Stats} */
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      const prefix = parts.slice(0, i + 1).join('/');
      /** @type {string} */
      let resolved;
      try {
        resolved = realpathSync(cur);
      } catch {
        throw new UnverifiedError(`目标同步路径包含悬空符号链接，拒绝写入与清理：${prefix}`, {
          hint: '请移除该符号链接后再运行 dsh-seam sync',
        });
      }
      if (!isWithinRealRoot(resolved, rootReal)) {
        throw new UnverifiedError(`目标同步路径符号链接越界指向仓库外部，拒绝写入与清理：${prefix} -> ${resolved}`, {
          hint: '请移除指向仓库外部的符号链接后再运行 dsh-seam sync',
        });
      }
      const relTarget = toPosix(relative(rootReal, resolved)) || '.';
      throw new UnverifiedError(`目标同步路径包含符号链接（指向仓内路径 ${relTarget}），拒绝写入与清理：${prefix} -> ${resolved}`, {
        hint: '受管同步路径不得使用符号链接，请移除该符号链接后再运行 dsh-seam sync',
      });
    }
  }
}

/**
 * 将 `sourceDir/payload/` 的同步文件写入 `intoDir` 并清理废弃同步文件。
 * @param {string} sourceDir
 * @param {string} intoDir
 */
function syncPayloadFiles(sourceDir, intoDir) {
  const files = collectPayloadFiles(sourceDir);
  const expected = new Set(files);
  const rootReal = realpathSync(intoDir);

  // 写入与清理前先完成全部目标路径的 realpath 边界校验，避免中途越界留下半写入状态
  for (const rel of files) assertTargetPathWithinRoot(rootReal, intoDir, rel);
  assertTargetPathWithinRoot(rootReal, intoDir, 'scripts/lib');
  assertTargetPathWithinRoot(rootReal, intoDir, 'tests/seam');

  let written = 0;
  let unchanged = 0;

  for (const rel of files) {
    const src = join(sourceDir, 'payload', ...rel.split('/'));
    const dest = join(intoDir, ...rel.split('/'));
    const content = readFileSync(src);
    if (existsSync(dest)) {
      const existing = readFileSync(dest);
      if (existing.equals(content)) {
        unchanged++;
        continue;
      }
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    written++;
    log.detail(`+ ${rel}`, 1);
  }

  const removed = [
    ...pruneObsoleteInDir(intoDir, 'scripts/lib', expected),
    ...pruneObsoleteInDir(intoDir, 'tests/seam', expected),
  ];
  for (const rel of removed) {
    log.detail(`- ${rel}（已废弃，已移除）`, 1);
  }
  return { total: files.length, written, unchanged, removed: removed.length };
}

/**
 * 查询远端最新正式 SemVer tag（忽略预发布 tag 与非 SemVer tag）。
 * @param {string} remoteUrl
 * @returns {Promise<{ tag: string, version: import('./payload/scripts/lib/semver.mjs').SemVer }>}
 */
async function fetchLatestReleaseTag(remoteUrl) {
  const r = await runProcess('git', ['ls-remote', '--tags', remoteUrl]);
  if (r.code !== 0) {
    throw new UnverifiedError(`无法查询远端 tag（${remoteUrl}）：${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`, {
      hint: '请检查网络连接与远端仓库地址后重试',
    });
  }
  /** @type {{ tag: string, version: import('./payload/scripts/lib/semver.mjs').SemVer } | null} */
  let best = null;
  /** @type {Set<string>} */
  const seen = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const ref = parts[1];
    if (!ref || !ref.startsWith('refs/tags/')) continue;
    const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '');
    if (seen.has(tag)) continue;
    seen.add(tag);
    // 仅接受正式 SemVer tag（无预发布后缀、无 +build 元数据）
    if (tag.includes('+')) continue;
    const sv = parseVersion(tag);
    if (!sv || sv.prerelease.length > 0) continue;
    if (!best || compareVersions(sv, best.version) > 0) {
      best = { tag, version: sv };
    }
  }
  if (!best) {
    throw new UnverifiedError(`远端仓库 ${remoteUrl} 未找到任何正式 SemVer tag`, {
      hint: '请确认远端仓库已发布形如 v0.2.0 的正式版本 tag，或去掉 --update 使用本地同步',
    });
  }
  return best;
}

/**
 * 执行 `sync [--into <dir>] [--source <dir>] [--update]`。
 * @param {import('./payload/scripts/lib/args.mjs').ParsedArgs} parsed
 * @returns {Promise<number>}
 */
async function runSync(parsed) {
  const intoDir = resolve(stringOption(parsed, 'into') ?? process.cwd());
  const sourceArg = stringOption(parsed, 'source');
  const sourceDir = resolve(sourceArg ?? DEFAULT_SOURCE);
  const update = flag(parsed, 'update');

  // 目标仓库前置门禁先于任何网络或写盘操作
  await assertCleanConsumerRepo(intoDir);

  if (update) {
    const remoteUrl = await resolveRemoteUrl(sourceDir);
    const latest = await fetchLatestReleaseTag(remoteUrl);
    const current = readSyncedToolVersion(intoDir);
    if (current && compareVersions(current, latest.version) >= 0) {
      log.ok(`已是最新版本（当前 ${current.raw}，远端最新 ${latest.tag}）`);
      return EXIT_OK;
    }

    const tmp = mkdtempSync(join(tmpdir(), 'dsh-seam-update-'));
    try {
      const cloneDir = join(tmp, 'repo');
      const cloned = await runProcess('git', ['clone', '--depth', '1', '--branch', latest.tag, remoteUrl, cloneDir]);
      if (cloned.code !== 0) {
        throw new UnverifiedError(`拉取远端 tag ${latest.tag} 失败：${(cloned.stderr || cloned.stdout).trim() || `exit ${cloned.code}`}`, {
          hint: '请检查网络连接与远端仓库权限后重试',
        });
      }
      const stats = syncPayloadFiles(cloneDir, intoDir);
      const fromText = current ? `${current.raw} -> ` : '';
      log.ok(`已从 ${remoteUrl}@${latest.tag} 更新同步 ${stats.total} 个文件（${fromText}${latest.tag}；写入 ${stats.written}、未变 ${stats.unchanged}、移除 ${stats.removed}）`);
      return EXIT_OK;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  await assertCleanSourcePayload(sourceDir);
  const stats = syncPayloadFiles(sourceDir, intoDir);
  log.ok(`已同步 ${stats.total} 个文件至 ${intoDir}（写入 ${stats.written}、未变 ${stats.unchanged}、移除 ${stats.removed}）`);
  return EXIT_OK;
}

/**
 * 根 CLI 分发入口，返回退出码（0 / 1 / 2）。
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function runRootCli(argv) {
  try {
    const [command, ...rest] = argv;
    if (command === '--help' || command === '-h') {
      process.stdout.write(USAGE + '\n');
      return EXIT_OK;
    }
    if ((command === '--version' || command === '-v') && rest.length === 0) {
      process.stdout.write(TOOL_VERSION + '\n');
      return EXIT_OK;
    }
    if (!command || command.startsWith('-')) {
      throw new UsageError('缺少子命令', { hint: '可用命令：scan, verify, sync' });
    }
    if (command === 'scan' || command === 'verify') {
      return await runPayloadCli(argv);
    }
    if (command === 'sync') {
      if (rest.includes('--help') || rest.includes('-h')) {
        process.stdout.write(`usage: ${SYNC_SPEC.usage}\n`);
        return EXIT_OK;
      }
      const parsed = parseArgs('sync', rest, SYNC_SPEC);
      return await runSync(parsed);
    }
    throw new UsageError(`未知命令：${command}`, { hint: '可用命令：scan, verify, sync' });
  } catch (err) {
    if (err instanceof UnverifiedError) {
      log.unverified(err.message, err.hint);
      return EXIT_UNVERIFIED;
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.unverified(`工具内部异常：${msg}`);
    return EXIT_UNVERIFIED;
  }
}

/** @param {string} metaUrl */
function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  const code = await runRootCli(process.argv.slice(2));
  process.exitCode = code;
}
