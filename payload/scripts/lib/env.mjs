// 准备环境：本地 node_modules / --types-root / --upstream。
// 跨版本模式把目标 dsh-* 与本地（或 types-root 中）的 cordis 等基础包拼进同一棵临时 node_modules，
// 仅对临时树中的 @deepseek-ai/* 保留符号链接，保证各业务包的 `declare module '@deepseek-ai/cordis'` 挂到同一个 Context 上，
// 同时保持插件本地第三方依赖（含 pnpm 软链）与内部路径别名（如 `@/*`）按原配置解析。

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { UnverifiedError } from './errors.mjs';
import { findLocalUpstreamDir, findPackageDir, localNodeModulesDirs } from './locate.mjs';
import { killActiveProcesses, npmPack, npmView, runProcess } from './npm.mjs';
import { upstreamDependencies } from './package-json.mjs';
import { compareVersions, parseVersion } from './semver.mjs';

export { findPackageDir };

const HOST_PACKAGE = '@deepseek-ai/dsh';
const SCOPE = '@deepseek-ai';
const ENV_ANCHOR_BASENAME = '__dsh_seam_env_anchor__.mts';
const UPSTREAM_CONCURRENCY = 6;

/** @type {Set<string>} */
const activeTempDirs = new Set();

function cleanupActiveTempDirs() {
  for (const dir of [...activeTempDirs]) {
    activeTempDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 信号中断清理尽力而为
    }
  }
}

const onSigInt = () => {
  killActiveProcesses();
  cleanupActiveTempDirs();
  process.exit(130);
};
const onSigTerm = () => {
  killActiveProcesses();
  cleanupActiveTempDirs();
  process.exit(143);
};

/**
 * 创建受托管临时目录：正常通过 dispose() 幂等删除，进程收到 SIGINT/SIGTERM 时也自动清理且无监听器泄漏。
 * @param {string} prefix
 */
export function createManagedTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (activeTempDirs.size === 0) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }
  activeTempDirs.add(dir);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    activeTempDirs.delete(dir);
    if (activeTempDirs.size === 0) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, dispose };
}

/**
 * @typedef {'local' | 'types-root' | 'upstream'} EnvMode
 * @typedef {{ name: string, version: string | null, source: 'local' | 'types-root' | 'upstream' }} EnvPackage
 * @typedef {object} Environment
 * @property {EnvMode} mode
 * @property {string} envRoot 目标依赖树所在目录（其 node_modules 即目标依赖树）
 * @property {boolean} preserveSymlinks
 * @property {string | null} hostVersion 目标宿主 `@deepseek-ai/dsh` 版本（取不到为 null）
 * @property {string} label 终端展示用的环境描述
 * @property {EnvPackage[]} packages 目标依赖树中参与验证的上游包
 * @property {string[]} missingUpstreamPackages `--upstream` 目标版本中不存在且被静态耦合面直接引用的 dsh 子包（判 exit 1）
 * @property {string[]} notices
 * @property {() => void | Promise<void>} dispose 清理临时目录（幂等）
 */

/** @param {string} name */
export function isDshPackage(name) {
  return name === HOST_PACKAGE || name.startsWith(`${HOST_PACKAGE}-`);
}

/**
 * 读取包目录下 package.json；不存在或损坏返回 null。
 * @param {string} dir
 * @returns {Record<string, unknown> | null}
 */
export function readPackageManifest(dir) {
  try {
    const data = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** @param {string} dir */
export function readPackageVersion(dir) {
  const m = readPackageManifest(dir);
  return m && typeof m.version === 'string' ? m.version : null;
}

/**
 * 包 manifest 中 dependencies / peerDependencies / optionalDependencies 里声明的 dsh 包。
 * @param {Record<string, unknown>} manifest
 * @returns {Map<string, string>}
 */
function dshDependencies(manifest) {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = manifest[field];
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (isDshPackage(name) && typeof spec === 'string' && !out.has(name)) out.set(name, spec);
    }
  }
  return out;
}

/** @param {string} target @param {string} linkPath */
function linkDir(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/** @param {string} p */
function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} p */
function entryExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把一个 node_modules 的顶层条目（含 scope 下的条目）软链进目标 node_modules；已存在的条目不覆盖。
 * @param {string} fromNm
 * @param {string} toNm
 * @param {(name: string) => boolean} accept 包名过滤
 * @param {Set<string>} [recorded] 记录本次实际创建软链的包名
 */
function linkTopLevelEntries(fromNm, toNm, accept, recorded) {
  for (const entry of readdirSync(fromNm)) {
    if (entry.startsWith('.')) continue;
    const abs = join(fromNm, entry);
    if (!isDirectory(abs)) continue;
    if (entry.startsWith('@')) {
      for (const sub of readdirSync(abs)) {
        if (sub.startsWith('.')) continue;
        const name = `${entry}/${sub}`;
        const src = join(abs, sub);
        const dest = join(toNm, entry, sub);
        if (!accept(name) || !isDirectory(src) || entryExists(dest)) continue;
        linkDir(src, dest);
        recorded?.add(name);
      }
      continue;
    }
    const dest = join(toNm, entry);
    if (!accept(entry) || entryExists(dest)) continue;
    linkDir(abs, dest);
    recorded?.add(entry);
  }
}

/**
 * pnpm 等软链布局下，已链接的非 dsh 包（如 cordis）的同级依赖可能在 realpath 所在的 node_modules 中；
 * 补充软链其中的非 dsh 包，保证跨版本树内依赖仍可解析。
 * @param {string} nm
 */
function linkPnpmSiblingDeps(nm) {
  const scopeDir = join(nm, SCOPE);
  if (!isDirectory(scopeDir)) return;
  /** @type {Set<string>} */
  const extraNms = new Set();
  for (const sub of readdirSync(scopeDir)) {
    const p = join(scopeDir, sub);
    if (!isDirectory(p) || isDshPackage(`${SCOPE}/${sub}`)) continue;
    try {
      const real = realpathSync(p);
      const parentNm = dirname(dirname(real));
      if (basename(parentNm) === 'node_modules' && parentNm !== nm) extraNms.add(parentNm);
    } catch {
      // 忽略坏软链
    }
  }
  for (const extra of extraNms) linkTopLevelEntries(extra, nm, (name) => !isDshPackage(name));
}

/**
 * 解析 `--upstream <spec>` 为具体的 `@deepseek-ai/dsh` 版本；不存在 → exit 2。
 * @param {string} spec
 */
export async function resolveHostVersion(spec) {
  const trimmed = spec.trim();
  if (!trimmed) throw new UnverifiedError('--upstream 缺少版本号或标签');
  const r = await npmView(`${HOST_PACKAGE}@${trimmed}`, ['version']);
  if (!r.found) {
    throw new UnverifiedError(`--upstream 指定的版本在 npm registry 中不存在：${HOST_PACKAGE}@${trimmed}`);
  }
  const parsed = (Array.isArray(r.data) ? r.data : [r.data])
    .filter((v) => typeof v === 'string')
    .map((v) => parseVersion(v))
    .filter((v) => v !== null);
  if (parsed.length === 0) throw new UnverifiedError(`无法从 npm registry 解析 ${HOST_PACKAGE}@${trimmed} 的版本号`);
  parsed.sort(compareVersions);
  return parsed[parsed.length - 1].raw;
}

/**
 * @param {string} tarball
 * @param {string} workDir 解压用临时目录
 * @param {string} dest 包目录最终位置
 * @param {{ signal?: AbortSignal }} [options]
 */
async function extractPackage(tarball, workDir, dest, options = {}) {
  if (options.signal?.aborted) throw new UnverifiedError('解压已取消');
  mkdirSync(workDir, { recursive: true });
  const r = await runProcess('tar', ['-xzf', tarball, '-C', workDir], { signal: options.signal });
  if (options.signal?.aborted) throw new UnverifiedError('解压已取消');
  if (r.code !== 0) {
    throw new UnverifiedError(`解压 ${basename(tarball)} 失败：${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  }
  const pkgDir = join(workDir, 'package');
  if (!existsSync(join(pkgDir, 'package.json'))) throw new UnverifiedError(`压缩包 ${basename(tarball)} 中缺少 package/package.json`);
  if (options.signal?.aborted) throw new UnverifiedError('解压已取消');
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(pkgDir, dest);
}

/**
 * @typedef {object} PrepareOptions
 * @property {string} root 插件包根目录
 * @property {import('./package-json.mjs').Manifest} manifest
 * @property {string[]} packages 耦合面引用到的上游包（包名，不含子路径）
 * @property {string} [upstream] `--upstream <spec>`
 * @property {string} [resolvedHostVersion] 已预先解析好的宿主版本号（供 `--recursive --upstream` 复用）
 * @property {UpstreamCache} [upstreamCache] 跨子包共享的上游包下载与解压缓存（供 `--recursive --upstream` 复用）
 * @property {string} [typesRoot] `--types-root <dir>`
 */

/**
 * @param {PrepareOptions} opts
 * @returns {Promise<Environment>}
 */
export async function prepareEnvironment(opts) {
  if (opts.upstream !== undefined) return prepareUpstream(opts);
  if (opts.typesRoot !== undefined) return prepareTypesRoot(opts);
  return prepareLocal(opts);
}

/**
 * 本地模式：从插件根目录向上解析已安装的依赖。
 * @param {PrepareOptions} opts
 * @returns {Environment}
 */
function prepareLocal(opts) {
  const { root, manifest, packages } = opts;
  const declared = upstreamDependencies(manifest).size > 0;
  if ((packages.length > 0 || declared) && !findLocalUpstreamDir(root)) {
    throw new UnverifiedError('未找到目标 @deepseek-ai/* 依赖环境（本地及父级 workspace 均没有 node_modules/@deepseek-ai）', {
      hint: '请先安装依赖，或通过 --types-root <dir> / --upstream <ver> 指定目标版本；若为无真实上游 npm 包的宿主运行期注入模块，请将对应的 declare module 放入仓内独立 .d.ts 文件',
    });
  }
  /** @type {EnvPackage[]} */
  const list = [];
  for (const name of packages) {
    const dir = findPackageDir(root, name);
    if (!dir) {
      throw new UnverifiedError(`本地未安装耦合面引用的上游包：${name}`, {
        hint: '请先安装依赖后再验证；若该模块为无真实上游 npm 包的宿主运行期注入模块，请将对应的 declare module 放入仓内独立 .d.ts 文件',
      });
    }
    list.push({ name, version: readPackageVersion(dir), source: 'local' });
  }
  const hostDir = findPackageDir(root, HOST_PACKAGE);
  return {
    mode: 'local',
    envRoot: root,
    preserveSymlinks: false,
    hostVersion: hostDir ? readPackageVersion(hostDir) : null,
    label: '本地 node_modules',
    packages: list,
    missingUpstreamPackages: [],
    notices: [],
    dispose: () => {},
  };
}

/**
 * --types-root 目录本身是 node_modules，或包含 node_modules。
 * @param {string} dir
 */
function resolveTypesRoot(dir) {
  const abs = resolve(dir);
  if (!isDirectory(abs)) throw new UnverifiedError(`--types-root 目录不存在：${abs}`);
  const nested = join(abs, 'node_modules');
  const nm = isDirectory(nested) ? nested : abs;
  if (!isDirectory(join(nm, SCOPE))) {
    throw new UnverifiedError(`--types-root 中没有 ${SCOPE} 目录：${nm}`, { hint: '请指向目标版本的 node_modules（或包含它的目录）' });
  }
  return nm;
}

/**
 * `--types-root <dir>` 模式：dsh-* 严格取自 types-root，其余包本地优先、types-root 补充。
 * @param {PrepareOptions} opts
 * @returns {Environment}
 */
function prepareTypesRoot(opts) {
  const { root, packages } = opts;
  const typesNm = resolveTypesRoot(/** @type {string} */ (opts.typesRoot));

  const { dir: tmp, dispose } = createManagedTempDir('dsh-seam-env-');
  try {
    const nm = join(tmp, 'node_modules');
    mkdirSync(join(nm, SCOPE), { recursive: true });
    /** @type {Set<string>} */
    const fromTypesRoot = new Set();

    // dsh-* 全部且仅从 types-root 取，防止回退到本地旧版 dsh-* 造成假阴性
    linkTopLevelEntries(typesNm, nm, (name) => isDshPackage(name), fromTypesRoot);
    // 非 dsh-* 包本地优先（近者优先），types-root 补充，最后补 pnpm 同级依赖
    for (const localNm of localNodeModulesDirs(root)) linkTopLevelEntries(localNm, nm, (name) => !isDshPackage(name));
    linkTopLevelEntries(typesNm, nm, (name) => !isDshPackage(name), fromTypesRoot);
    linkPnpmSiblingDeps(nm);

    /** @type {EnvPackage[]} */
    const list = [];
    /** @type {Set<string>} */
    const visitedDsh = new Set();
    /** @type {{ name: string, dir: string }[]} */
    const dshQueue = [];
    for (const name of packages) {
      const dir = join(nm, ...name.split('/'));
      if (!existsSync(join(dir, 'package.json'))) {
        if (isDshPackage(name)) {
          throw new UnverifiedError(`--types-root 中缺少耦合面引用的上游包：${name}`, {
            hint: `请确认 ${typesNm} 包含目标版本的 ${name}`,
          });
        }
        throw new UnverifiedError(`目标依赖树中缺少耦合面引用的基础包：${name}`, {
          hint: '请先在本地安装该包，或在 --types-root 中提供该包',
        });
      }
      const source = isDshPackage(name) || fromTypesRoot.has(name) ? 'types-root' : 'local';
      list.push({ name, version: readPackageVersion(dir), source });
      if (isDshPackage(name) && !visitedDsh.has(name)) {
        visitedDsh.add(name);
        dshQueue.push({ name, dir });
      }
    }

    // 校验目标上游包自身 dependencies 中声明的 @deepseek-ai/dsh-* 间接依赖在 --types-root 中齐全，
    // 避免目录缺包时把环境不完整误判为上游删字段（exit 1）
    while (dshQueue.length > 0) {
      const cur = /** @type {{ name: string, dir: string }} */ (dshQueue.shift());
      const pkgManifest = readPackageManifest(cur.dir);
      const deps = pkgManifest?.dependencies;
      if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
      for (const [depName, spec] of Object.entries(deps)) {
        if (!isDshPackage(depName) || typeof spec !== 'string' || visitedDsh.has(depName)) continue;
        const topDir = join(nm, ...depName.split('/'));
        const nestedDir = join(cur.dir, 'node_modules', ...depName.split('/'));
        const depDir = existsSync(join(topDir, 'package.json'))
          ? topDir
          : existsSync(join(nestedDir, 'package.json'))
            ? nestedDir
            : null;
        if (!depDir) {
          throw new UnverifiedError(`--types-root 中缺少目标上游包 ${cur.name} 的间接依赖：${depName}`, {
            hint: `请确认 ${typesNm} 包含目标版本完整的 @deepseek-ai/dsh-* 依赖树`,
          });
        }
        visitedDsh.add(depName);
        dshQueue.push({ name: depName, dir: depDir });
      }
    }

    const hostDir = join(nm, ...HOST_PACKAGE.split('/'));
    const hostVersion = existsSync(join(hostDir, 'package.json')) ? readPackageVersion(hostDir) : null;
    return {
      mode: 'types-root',
      envRoot: tmp,
      preserveSymlinks: true,
      hostVersion,
      label: `--types-root ${typesNm}`,
      packages: list,
      missingUpstreamPackages: [],
      notices: [],
      dispose,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * 懒查询目标宿主 `@deepseek-ai/dsh@<hostVersion>` 的 manifest 中显式声明的子包版本。
 * @param {string} hostVersion
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Map<string, string>>}
 */
async function fetchHostManifestDeps(hostVersion, options = {}) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const r = await npmView(`${HOST_PACKAGE}@${hostVersion}`, ['dependencies', 'peerDependencies', 'optionalDependencies'], {
    signal: options.signal,
  });
  if (!r.found || !r.data || typeof r.data !== 'object' || Array.isArray(r.data)) return out;
  const obj = /** @type {Record<string, unknown>} */ (r.data);
  const hasSectionKey = ['dependencies', 'peerDependencies', 'optionalDependencies'].some((k) => Object.hasOwn(obj, k));
  if (hasSectionKey) return dshDependencies(obj);
  for (const [name, spec] of Object.entries(obj)) {
    if (isDshPackage(name) && typeof spec === 'string') out.set(name, spec);
  }
  return out;
}

/**
 * @typedef {{ dir: string, version: string | null, deps: Map<string, string> }} CachedUpstreamPkg
 * @typedef {{
 *   hostVersion: string,
 *   getHostManifestDeps: () => Promise<Map<string, string>>,
 *   fetchPackage: (pkgSpec: string) => Promise<CachedUpstreamPkg | null>,
 *   dispose: () => Promise<void>,
 * }} UpstreamCache
 */

/**
 * 创建 `--upstream` 共享缓存（按 `name@spec` 去重拉取与解压、限制并发度、隔离每次 pack 目录防文件名碰撞，并在释放/中断时中止在途任务后清理）。
 * @param {string} hostVersion
 * @returns {UpstreamCache}
 */
export function createUpstreamCache(hostVersion) {
  const { dir: cacheRoot, dispose: disposeDir } = createManagedTempDir('dsh-seam-cache-');
  const tarDir = join(cacheRoot, 'tarballs');
  const pkgsDir = join(cacheRoot, 'packages');
  const extractDir = join(cacheRoot, 'extract');
  mkdirSync(tarDir, { recursive: true });
  mkdirSync(pkgsDir, { recursive: true });

  const ac = new AbortController();
  let disposed = false;
  /** @type {Promise<void> | null} */
  let disposePromise = null;
  /** @type {Set<Promise<unknown>>} */
  const inFlight = new Set();

  /** @param {Promise<unknown>} p */
  const track = (p) => {
    inFlight.add(p);
    p.then(
      () => {},
      () => {},
    ).finally(() => inFlight.delete(p));
  };

  /** @type {Promise<Map<string, string>> | null} */
  let hostManifestDepsPromise = null;
  /** @type {Map<string, Promise<CachedUpstreamPkg | null>>} */
  const entries = new Map();
  let seq = 0;

  let active = 0;
  /** @type {(() => void)[]} */
  const waiters = [];
  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  const runLimited = async (task) => {
    if (disposed) throw new UnverifiedError('上游缓存已释放');
    if (active >= UPSTREAM_CONCURRENCY) {
      await new Promise((res) => waiters.push(() => res(undefined)));
    }
    if (disposed) throw new UnverifiedError('上游缓存已释放');
    active++;
    try {
      return await task();
    } finally {
      active--;
      const next = waiters.shift();
      if (next) next();
    }
  };

  /** @param {string} pkgSpec */
  const fetchPackage = (pkgSpec) => {
    const existing = entries.get(pkgSpec);
    if (existing) return existing;
    const p = runLimited(async () => {
      if (disposed) throw new UnverifiedError('上游缓存已释放');
      const id = String(seq++);
      const workTarDir = join(tarDir, id);
      mkdirSync(workTarDir, { recursive: true });
      const tarball = await npmPack(pkgSpec, workTarDir, { signal: ac.signal });
      if (disposed) throw new UnverifiedError('上游缓存已释放');
      if (!tarball) return null;
      const dest = join(pkgsDir, id);
      await extractPackage(tarball, join(extractDir, id), dest, { signal: ac.signal });
      if (disposed) throw new UnverifiedError('上游缓存已释放');
      const manifest = readPackageManifest(dest);
      return {
        dir: dest,
        version: manifest && typeof manifest.version === 'string' ? manifest.version : null,
        deps: manifest ? dshDependencies(manifest) : new Map(),
      };
    });
    track(p);
    entries.set(pkgSpec, p);
    return p;
  };

  const getHostManifestDeps = () => {
    if (hostManifestDepsPromise === null) {
      hostManifestDepsPromise = fetchHostManifestDeps(hostVersion, { signal: ac.signal });
      track(hostManifestDepsPromise);
    }
    return hostManifestDepsPromise;
  };

  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposed = true;
    ac.abort();
    while (waiters.length > 0) waiters.shift()?.();
    disposePromise = (async () => {
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      disposeDir();
    })();
    return disposePromise;
  };

  return { hostVersion, getHostManifestDeps, fetchPackage, dispose };
}

/**
 * `--upstream <spec>` 模式（2B 严格同版规则）：
 * - 先解析宿主 `@deepseek-ai/dsh@<spec>` 为具体版本 `V`（不存在 → exit 2）；
 * - 目标版本下按同版 `V`（或宿主 manifest 显式声明版本）拉取所需 `@deepseek-ai/dsh-*` 及其传递闭包；
 * - 某子包在 `V` 下返回 E404/ETARGET 时绝不回退旧版或本地 node_modules：
 *   - 被静态耦合面直接引用 → 记入 `missingUpstreamPackages`（由 verify 判 exit 1）；
 *   - 仅声明于 `package.json` 未被静态耦合面引用 → 输出提示并跳过；
 *   - 由上游目标版本包自身传递依赖声明但 registry 缺失 → exit 2。
 * @param {PrepareOptions} opts
 * @returns {Promise<Environment>}
 */
async function prepareUpstream(opts) {
  const { root, manifest, packages } = opts;
  const hostVersion =
    opts.upstreamCache?.hostVersion ?? opts.resolvedHostVersion ?? (await resolveHostVersion(/** @type {string} */ (opts.upstream)));
  const ownedCache = opts.upstreamCache ? null : createUpstreamCache(hostVersion);
  const cache = opts.upstreamCache ?? /** @type {UpstreamCache} */ (ownedCache);
  const { dir: tmp, dispose: disposeTmp } = createManagedTempDir('dsh-seam-env-');
  const dispose = async () => {
    disposeTmp();
    await ownedCache?.dispose();
  };
  try {
    const nm = join(tmp, 'node_modules');
    mkdirSync(join(nm, SCOPE), { recursive: true });
    /** @type {string[]} */
    const notices = [];
    /** @type {string[]} */
    const missingUpstreamPackages = [];
    /** @type {Map<string, EnvPackage>} */
    const placed = new Map();

    const referencedSet = new Set(packages.filter(isDshPackage));
    /** @type {Map<string, 'referenced' | 'manifest' | 'transitive'>} */
    const origins = new Map();
    /** @type {Map<string, string>} */
    const manifestSkipped = new Map();
    /** @type {{ name: string, origin: 'referenced' | 'manifest' | 'transitive', declaredSpec?: string }[]} */
    let frontier = [];
    for (const name of [...referencedSet].sort()) {
      origins.set(name, 'referenced');
      frontier.push({ name, origin: 'referenced' });
    }
    for (const name of [...upstreamDependencies(manifest).keys()].sort()) {
      if (isDshPackage(name) && !origins.has(name)) {
        origins.set(name, 'manifest');
        frontier.push({ name, origin: 'manifest' });
      }
    }

    /** @param {{ name: string, origin: 'referenced' | 'manifest' | 'transitive', declaredSpec?: string }} item */
    const resolveItem = async (item) => {
      let pkg = await cache.fetchPackage(`${item.name}@${hostVersion}`);
      if (!pkg && item.declaredSpec !== undefined && item.declaredSpec !== hostVersion) {
        pkg = await cache.fetchPackage(`${item.name}@${item.declaredSpec}`);
      }
      if (!pkg && item.name !== HOST_PACKAGE) {
        const hostDeps = await cache.getHostManifestDeps();
        const hostSpec = hostDeps.get(item.name);
        if (hostSpec !== undefined && hostSpec !== hostVersion && hostSpec !== item.declaredSpec) {
          pkg = await cache.fetchPackage(`${item.name}@${hostSpec}`);
        }
      }
      return pkg;
    };

    while (frontier.length > 0) {
      const pending = frontier.filter((item) => !placed.has(item.name));
      if (pending.length === 0) break;
      const results = await Promise.all(pending.map((item) => resolveItem(item)));
      /** @type {typeof frontier} */
      const nextFrontier = [];
      /** @type {Set<string>} */
      const queuedNext = new Set();
      for (let i = 0; i < pending.length; i++) {
        const item = pending[i];
        const pkg = results[i];
        if (!pkg) {
          const currentOrigin = origins.get(item.name) ?? item.origin;
          if (currentOrigin === 'referenced') {
            missingUpstreamPackages.push(item.name);
            continue;
          }
          if (currentOrigin === 'manifest') {
            manifestSkipped.set(
              item.name,
              `目标版本 ${hostVersion} 中不存在 ${item.name}（仅声明于 package.json，未被静态耦合面引用，已跳过）`,
            );
            continue;
          }
          if (queuedNext.has(item.name)) continue;
          throw new UnverifiedError(`目标版本 ${hostVersion} 的传递依赖 ${item.name} 在 npm registry 中不存在（无法装配完整上游依赖树）`);
        }
        const dest = join(nm, ...item.name.split('/'));
        linkDir(pkg.dir, dest);
        placed.set(item.name, { name: item.name, version: pkg.version, source: 'upstream' });
        for (const dep of [...pkg.deps.keys()].sort()) {
          if (placed.has(dep)) continue;
          const prevOrigin = origins.get(dep);
          if (prevOrigin === undefined) {
            origins.set(dep, 'transitive');
            queuedNext.add(dep);
            nextFrontier.push({ name: dep, origin: 'transitive', declaredSpec: pkg.deps.get(dep) });
          } else if (prevOrigin === 'manifest') {
            origins.set(dep, 'transitive');
            manifestSkipped.delete(dep);
            if (!queuedNext.has(dep)) {
              queuedNext.add(dep);
              nextFrontier.push({ name: dep, origin: 'transitive', declaredSpec: pkg.deps.get(dep) });
            }
          }
        }
      }
      frontier = nextFrontier;
    }
    for (const msg of manifestSkipped.values()) notices.push(msg);

    // 非 dsh-* 基础包从本地 node_modules 软链过来（cordis、cosmokit、@types/* 等）
    for (const localNm of localNodeModulesDirs(root)) linkTopLevelEntries(localNm, nm, (name) => !isDshPackage(name));
    linkPnpmSiblingDeps(nm);

    const missingSet = new Set(missingUpstreamPackages);
    /** @type {EnvPackage[]} */
    const list = [];
    for (const name of packages) {
      if (missingSet.has(name)) continue;
      const hit = placed.get(name);
      if (hit) {
        list.push(hit);
        continue;
      }
      const dir = join(nm, ...name.split('/'));
      if (!existsSync(join(dir, 'package.json'))) {
        throw new UnverifiedError(`目标依赖树中缺少耦合面引用的基础包：${name}`, {
          hint: '请先在本地安装该包（cordis 等基础框架包从本地获取）',
        });
      }
      list.push({ name, version: readPackageVersion(dir), source: 'local' });
    }

    return {
      mode: 'upstream',
      envRoot: tmp,
      preserveSymlinks: true,
      hostVersion,
      label: `--upstream ${opts.upstream}（${HOST_PACKAGE}@${hostVersion}）`,
      packages: list,
      missingUpstreamPackages: missingUpstreamPackages.sort(),
      notices,
      dispose,
    };
  } catch (err) {
    await dispose();
    throw err;
  }
}

/**
 * 判断文件路径是否位于插件根目录内且不在 node_modules 下。
 * @param {string} fileName
 * @param {string} pluginRoot
 */
export function isPluginSourcePath(fileName, pluginRoot) {
  const a = process.platform === 'win32' ? resolve(pluginRoot).toLowerCase() : resolve(pluginRoot);
  const b = process.platform === 'win32' ? resolve(fileName).toLowerCase() : resolve(fileName);
  const rel = relative(a, b);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false;
  return !rel.replace(/\\/g, '/').split('/').includes('node_modules');
}

/**
 * 判断路径是否位于目录之内（Windows 忽略大小写）。
 * @param {string} target
 * @param {string} dir
 */
function isWithinDir(target, dir) {
  const a = process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  const b = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 过滤编译选项的 `paths`，移除指向 `@deepseek-ai/*` 的映射，保留插件内部别名（如 `@/*`）。
 * @param {import('typescript').MapLike<string[]> | undefined} paths
 * @returns {import('typescript').MapLike<string[]> | undefined}
 */
function stripUpstreamPaths(paths) {
  if (!paths) return undefined;
  /** @type {import('typescript').MapLike<string[]>} */
  const filtered = {};
  let count = 0;
  for (const [key, val] of Object.entries(paths)) {
    if (key === `${SCOPE}/*` || key.startsWith(`${SCOPE}/`)) continue;
    filtered[key] = val;
    count++;
  }
  return count > 0 ? filtered : undefined;
}

/**
 * 构造用于源码单独编译的 CompilerHost：
 * - 本地模式：保留插件原配置目录与正常模块解析；
 * - 跨版本模式（`--upstream` / `--types-root`）：
 *   - 仅将 `@deepseek-ai/*` 模块说明符重定向到临时 `env.envRoot/node_modules/@deepseek-ai/` 解析（同时忽略插件 `tsconfig#paths` 中的 `@deepseek-ai/*` 映射）；
 *   - 仅对临时树下的 `node_modules/@deepseek-ai/` 保留符号链接，使各上游包 `declare module '@deepseek-ai/cordis'` 挂到同一个 `Context`；
 *   - 其余第三方依赖（含 pnpm `.pnpm` 虚拟存储）与插件内部路径别名（如 `@/*`）照常按插件本地配置解析。
 * @param {typeof import('typescript')} ts
 * @param {Environment} env
 * @param {string} configDir
 * @param {import('typescript').CompilerOptions} options
 * @returns {import('typescript').CompilerHost}
 */
export function createSourceVerifyHost(ts, env, configDir, options) {
  const base = ts.createCompilerHost(options, true);
  if (env.mode === 'local') {
    return Object.assign(Object.create(base), {
      getCurrentDirectory: () => configDir,
    });
  }

  const envAnchor = join(env.envRoot, ENV_ANCHOR_BASENAME);
  const envScopeDir = join(env.envRoot, 'node_modules', SCOPE);

  /** @type {import('typescript').CompilerOptions} */
  const envOptions = { ...options, preserveSymlinks: true };
  delete envOptions.paths;
  delete envOptions.baseUrl;
  delete envOptions.rootDirs;

  /** @type {import('typescript').CompilerOptions} */
  const localOptions = { ...options };
  const strippedPaths = stripUpstreamPaths(options.paths);
  if (strippedPaths) localOptions.paths = strippedPaths;
  else delete localOptions.paths;

  const envCache = ts.createModuleResolutionCache(env.envRoot, (f) => base.getCanonicalFileName(f), envOptions);
  const localCache = ts.createModuleResolutionCache(configDir, (f) => base.getCanonicalFileName(f), localOptions);

  /** @type {import('typescript').CompilerHost} */
  const host = Object.assign(Object.create(base), {
    getCurrentDirectory: () => configDir,
    realpath(/** @type {string} */ fileName) {
      // 仅对跨版本临时树中的 @deepseek-ai/* 保留符号链接，避免破坏本地 pnpm 第三方包的真实路径解析
      if (isWithinDir(fileName, envScopeDir)) return fileName;
      return base.realpath ? base.realpath(fileName) : fileName;
    },
    resolveModuleNameLiterals(
      /** @type {readonly import('typescript').StringLiteralLike[]} */ literals,
      /** @type {string} */ containingFile,
      /** @type {import('typescript').ResolvedProjectReference | undefined} */ redirectedReference,
      /** @type {import('typescript').CompilerOptions} */ opts,
      /** @type {import('typescript').SourceFile} */ containingSourceFile,
    ) {
      const inEnvTree = isWithinDir(containingFile, env.envRoot);
      return literals.map((lit) => {
        const spec = lit.text;
        const mode = lit.parent ? ts.getModeForUsageLocation(containingSourceFile, lit, opts) : ts.ModuleKind.ESNext;
        if (spec.startsWith(`${SCOPE}/`)) {
          return ts.resolveModuleName(spec, envAnchor, envOptions, host, envCache, undefined, mode);
        }
        if (inEnvTree) {
          return ts.resolveModuleName(spec, containingFile, envOptions, host, envCache, redirectedReference, mode);
        }
        return ts.resolveModuleName(spec, containingFile, localOptions, host, localCache, redirectedReference, mode);
      });
    },
  });
  return host;
}

/**
 * 构造承载内存虚拟入口文件的 CompilerHost（供仓内独立 `.d.ts` 检查使用）：
 * - 虚拟入口文件只存在于内存，不写盘；
 * - 跨版本模式下遵循与 `createSourceVerifyHost` 一致的 `@deepseek-ai/*` 定向重定向规则。
 * @param {typeof import('typescript')} ts
 * @param {Environment} env
 * @param {string} configDir
 * @param {import('typescript').CompilerOptions} options
 * @param {string} virtualFile
 * @param {string} virtualContent
 * @returns {import('typescript').CompilerHost}
 */
export function createVirtualHost(ts, env, configDir, options, virtualFile, virtualContent) {
  const base = createSourceVerifyHost(ts, env, configDir, options);
  const canon = (/** @type {string} */ f) => base.getCanonicalFileName(resolve(f));
  const virtualCanon = canon(virtualFile);
  const isVirtual = (/** @type {string} */ f) => canon(f) === virtualCanon;

  /** @type {import('typescript').CompilerHost} */
  const host = Object.assign(Object.create(base), {
    fileExists(/** @type {string} */ fileName) {
      return isVirtual(fileName) ? true : base.fileExists(fileName);
    },
    readFile(/** @type {string} */ fileName) {
      return isVirtual(fileName) ? virtualContent : base.readFile(fileName);
    },
    getSourceFile(
      /** @type {string} */ fileName,
      /** @type {import('typescript').ScriptTarget | import('typescript').CreateSourceFileOptions} */ langOrOptions,
      /** @type {((message: string) => void) | undefined} */ onError,
      /** @type {boolean | undefined} */ shouldCreate,
    ) {
      if (isVirtual(fileName)) return ts.createSourceFile(fileName, virtualContent, langOrOptions);
      return base.getSourceFile(fileName, langOrOptions, onError, shouldCreate);
    },
  });
  return host;
}
