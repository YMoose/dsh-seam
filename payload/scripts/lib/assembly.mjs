// 装配层检查（docs/problem-scope.md §2.1 / docs/design.md §2.3.2）：
//   1. @deepseek-ai/dsh-* 依赖组严格同版对齐（2A：忽略 +build 元数据，禁跨版本混装与多版本嵌套副本）；
//   2. engines.dsh SemVer 准入范围校验；
//   3. package.json#dsh.client.inject 字段格式校验（离线）与 npm registry 存在性探测（仅 --upstream）。

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isDshPackage, readPackageManifest, readPackageVersion } from './env.mjs';
import { toPosix } from './locate.mjs';
import { npmView } from './npm.mjs';
import { DEP_FIELDS, depField } from './package-json.mjs';
import { isValidRange, parseVersion, satisfies } from './semver.mjs';

const SCOPE = '@deepseek-ai';
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * @typedef {{ category: 'lockstep' | 'engines' | 'client-inject', message: string }} AssemblyViolation
 * @typedef {{ violations: AssemblyViolation[], notices: string[], alignedVersion: string | null, checkedLockstep: number, checkedEngines: boolean, checkedClientInject: number }} AssemblyResult
 */

/**
 * 去掉 `+build` 元数据，保留用于同版比对的规范版本字符串；非法版本返回 null。
 * @param {string} raw
 */
export function normalizeLockstepVersion(raw) {
  const sv = parseVersion(raw);
  if (!sv) return null;
  return `${sv.major}.${sv.minor}.${sv.patch}${sv.prerelease.length > 0 ? '-' + sv.prerelease.join('.') : ''}`;
}

/** @param {string} p */
function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} p */
function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * 从单个 `node_modules` 目录收集直接与嵌套安装的 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 副本。
 * 使用 realpath 防环，且跳过 `.` 开头目录（如 `.pnpm` / `.bin`）。
 * @param {string} nmDir
 * @param {string} baseRoot 用于生成可读位置标签
 * @param {{ name: string, version: string, normalized: string | null, where: string }[]} out
 * @param {Set<string>} visitedNms
 * @param {number} [depth]
 */
function scanNodeModulesForDsh(nmDir, baseRoot, out, visitedNms, depth = 0) {
  if (depth > 8 || !isDir(nmDir)) return;
  const realNm = safeRealpath(nmDir);
  if (visitedNms.has(realNm)) return;
  visitedNms.add(realNm);

  for (const entry of readdirSync(nmDir).sort()) {
    if (entry.startsWith('.')) continue;
    const abs = join(nmDir, entry);
    if (!isDir(abs)) continue;
    if (entry.startsWith('@')) {
      for (const sub of readdirSync(abs).sort()) {
        if (sub.startsWith('.')) continue;
        const pkgDir = join(abs, sub);
        if (!isDir(pkgDir)) continue;
        const pkgName = `${entry}/${sub}`;
        if (entry === SCOPE && isDshPackage(pkgName) && existsSync(join(pkgDir, 'package.json'))) {
          const ver = readPackageVersion(pkgDir);
          if (ver !== null) {
            const rel = toPosix(relative(baseRoot, pkgDir)) || pkgName;
            out.push({ name: pkgName, version: ver, normalized: normalizeLockstepVersion(ver), where: rel });
          }
        }
        const nestedNm = join(pkgDir, 'node_modules');
        if (isDir(nestedNm)) scanNodeModulesForDsh(nestedNm, baseRoot, out, visitedNms, depth + 1);
      }
      continue;
    }
    const nestedNm = join(abs, 'node_modules');
    if (isDir(nestedNm)) scanNodeModulesForDsh(nestedNm, baseRoot, out, visitedNms, depth + 1);
  }
}

/**
 * 收集本地模式下插件可见的 `node_modules` 列表：
 * 从插件根目录开始向上，直到遇到第一个包含 `@deepseek-ai` 的祖先 `node_modules` 为止。
 * @param {string} root
 * @returns {string[]}
 */
function reachableLocalNodeModules(root) {
  /** @type {string[]} */
  const out = [];
  let cur = resolve(root);
  while (true) {
    const nm = join(cur, 'node_modules');
    if (isDir(nm)) {
      out.push(nm);
      if (isDir(join(nm, SCOPE))) return out;
    }
    const parent = dirname(cur);
    if (parent === cur) return out;
    cur = parent;
  }
}

/**
 * 检查 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的严格同版对齐（2A）。
 * @param {string} root
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {import('./env.mjs').Environment} env
 * @returns {{ violations: AssemblyViolation[], notices: string[], alignedVersion: string | null, count: number }}
 */
export function checkLockstep(root, manifest, env) {
  if (env.mode === 'upstream') {
    return { violations: [], notices: [], alignedVersion: env.hostVersion, count: env.packages.filter((p) => isDshPackage(p.name)).length };
  }

  /** @type {{ name: string, version: string, normalized: string | null, where: string }[]} */
  const entries = [];
  /** @type {Set<string>} */
  const visitedNms = new Set();

  if (env.mode === 'local') {
    for (const nm of reachableLocalNodeModules(root)) {
      scanNodeModulesForDsh(nm, root, entries, visitedNms);
    }
    // 同步核对 package.json 中的精确版本声明
    for (const field of DEP_FIELDS) {
      for (const [name, spec] of Object.entries(depField(manifest, field))) {
        if (!isDshPackage(name)) continue;
        const trimmed = spec.trim();
        if (!EXACT_VERSION_RE.test(trimmed)) continue;
        entries.push({
          name,
          version: trimmed,
          normalized: normalizeLockstepVersion(trimmed),
          where: `package.json#${field}`,
        });
      }
    }
  } else {
    // --types-root 模式：核对目标 types-root 依赖树内部的 dsh-* 同版对齐（不与插件本地旧 package.json 冲突）
    const targetNm = join(env.envRoot, 'node_modules');
    scanNodeModulesForDsh(targetNm, env.envRoot, entries, visitedNms);
  }

  if (entries.length === 0) {
    return { violations: [], notices: [], alignedVersion: null, count: 0 };
  }

  /** @type {AssemblyViolation[]} */
  const violations = [];
  /** @type {Map<string, string[]>} */
  const byVersion = new Map();
  /** @type {Map<string, Set<string>>} */
  const versionsByPkg = new Map();

  for (const e of entries) {
    if (e.normalized === null) {
      violations.push({
        category: 'lockstep',
        message: `${e.name} 的版本号无法按 SemVer 解析：${e.version}（${e.where}）`,
      });
      continue;
    }
    const list = byVersion.get(e.normalized) ?? [];
    list.push(`${e.name}@${e.version}（${e.where}）`);
    byVersion.set(e.normalized, list);

    const pSet = versionsByPkg.get(e.name) ?? new Set();
    pSet.add(e.normalized);
    versionsByPkg.set(e.name, pSet);
  }

  if (byVersion.size > 1) {
    const groups = [...byVersion.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([v, items]) => `  - ${v}: ${items.join(', ')}`)
      .join('\n');
    const dupPkgs = [...versionsByPkg.entries()]
      .filter(([, vs]) => vs.size > 1)
      .map(([pkg, vs]) => `${pkg}（${[...vs].sort().join(' vs ')}）`);
    const dupNote = dupPkgs.length > 0 ? `\n  存在多版本并存的包：${dupPkgs.join(', ')}` : '';
    violations.push({
      category: 'lockstep',
      message: `@deepseek-ai/dsh-* 依赖组版本未同版对齐（检测到 ${byVersion.size} 个不同版本）：\n${groups}${dupNote}`,
    });
    return { violations, notices: [], alignedVersion: null, count: entries.length };
  }

  const alignedVersion = byVersion.size === 1 ? [...byVersion.keys()][0] : null;
  return { violations, notices: [], alignedVersion, count: entries.length };
}

/**
 * 校验 `package.json#engines.dsh` 范围语法及目标宿主版本准入。
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {string | null} targetHostVersion
 * @param {boolean} hasLockstepViolation
 * @returns {{ violations: AssemblyViolation[], notices: string[], checked: boolean }}
 */
export function checkEnginesDsh(manifest, targetHostVersion, hasLockstepViolation) {
  const engines = manifest.engines;
  if (!engines || typeof engines !== 'object' || Array.isArray(engines) || !Object.hasOwn(engines, 'dsh')) {
    return { violations: [], notices: [], checked: false };
  }
  const raw = /** @type {Record<string, unknown>} */ (engines).dsh;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {
      violations: [{ category: 'engines', message: `package.json#engines.dsh 必须是非空 SemVer 范围字符串，实际为 ${JSON.stringify(raw)}` }],
      notices: [],
      checked: true,
    };
  }
  const range = raw.trim();
  if (!isValidRange(range)) {
    return {
      violations: [{ category: 'engines', message: `package.json#engines.dsh 不是合法的 SemVer 范围：${JSON.stringify(range)}` }],
      notices: [],
      checked: true,
    };
  }
  if (targetHostVersion === null) {
    const notices = hasLockstepViolation
      ? []
      : [`未检测到目标宿主版本，跳过 package.json#engines.dsh（${range}）区间比对`];
    return { violations: [], notices, checked: true };
  }
  if (!parseVersion(targetHostVersion)) {
    return {
      violations: [{ category: 'engines', message: `目标宿主版本号无法按 SemVer 解析：${targetHostVersion}` }],
      notices: [],
      checked: true,
    };
  }
  if (!satisfies(targetHostVersion, range)) {
    return {
      violations: [
        {
          category: 'engines',
          message: `目标宿主版本 ${targetHostVersion} 不满足 package.json#engines.dsh（${range}）准入范围`,
        },
      ],
      notices: [],
      checked: true,
    };
  }
  return { violations: [], notices: [], checked: true };
}

/**
 * 从模块说明符提取 npm 包名（去掉子路径）；本地相对/绝对路径返回 null。
 * @param {string} spec
 */
function npmPackageNameOf(spec) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) {
    return null;
  }
  const parts = spec.split('/');
  if (spec.startsWith('@')) {
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] || null;
}

/**
 * 校验 `package.json#dsh.client.inject` 格式（离线）；`--upstream` 模式下额外向 npm registry 探测包存在性。
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {boolean} probeRegistry
 * @returns {Promise<{ violations: AssemblyViolation[], notices: string[], count: number }>}
 */
export async function checkClientInject(manifest, probeRegistry) {
  const dsh = manifest.dsh;
  if (!dsh || typeof dsh !== 'object' || Array.isArray(dsh)) {
    return { violations: [], notices: [], count: 0 };
  }
  const client = /** @type {Record<string, unknown>} */ (dsh).client;
  if (!client || typeof client !== 'object' || Array.isArray(client) || !Object.hasOwn(client, 'inject')) {
    return { violations: [], notices: [], count: 0 };
  }
  const rawInject = /** @type {Record<string, unknown>} */ (client).inject;
  if (!Array.isArray(rawInject)) {
    return {
      violations: [{ category: 'client-inject', message: 'package.json#dsh.client.inject 必须是字符串数组' }],
      notices: [],
      count: 1,
    };
  }

  /** @type {AssemblyViolation[]} */
  const violations = [];
  /** @type {string[]} */
  const notices = [];
  /** @type {string[]} */
  const validEntries = [];
  for (let i = 0; i < rawInject.length; i++) {
    const item = rawInject[i];
    if (typeof item !== 'string' || item.trim() === '') {
      violations.push({
        category: 'client-inject',
        message: `package.json#dsh.client.inject[${i}] 必须是非空字符串，实际为 ${JSON.stringify(item)}`,
      });
      continue;
    }
    validEntries.push(item.trim());
  }

  if (violations.length > 0 || !probeRegistry) {
    return { violations, notices, count: rawInject.length };
  }

  /** @type {Set<string>} */
  const checkedPkgs = new Set();
  for (const entry of validEntries) {
    const pkgName = npmPackageNameOf(entry);
    if (pkgName === null) {
      notices.push(`package.json#dsh.client.inject 中的本地路径 ${entry} 跳过 npm registry 探测`);
      continue;
    }
    if (checkedPkgs.has(pkgName)) continue;
    checkedPkgs.add(pkgName);
    const res = await npmView(pkgName, ['name']);
    if (!res.found) {
      violations.push({
        category: 'client-inject',
        message: `package.json#dsh.client.inject 引用的模块在 npm registry 中不存在：${entry}（包名 ${pkgName}）`,
      });
    }
  }

  return { violations, notices, count: validEntries.length };
}

/**
 * 执行装配层全部检查。
 * @param {{ root: string, manifest: import('./package-json.mjs').Manifest, env: import('./env.mjs').Environment }} opts
 * @returns {Promise<AssemblyResult>}
 */
export async function runAssemblyChecks(opts) {
  const { root, manifest, env } = opts;
  const lockstep = checkLockstep(root, manifest, env);
  const targetHostVersion = env.hostVersion ?? lockstep.alignedVersion;
  const engines = checkEnginesDsh(manifest, targetHostVersion, lockstep.violations.length > 0);
  const clientInject = await checkClientInject(manifest, env.mode === 'upstream');

  return {
    violations: [...lockstep.violations, ...engines.violations, ...clientInject.violations],
    notices: [...lockstep.notices, ...engines.notices, ...clientInject.notices],
    alignedVersion: targetHostVersion,
    checkedLockstep: lockstep.count,
    checkedEngines: engines.checked,
    checkedClientInject: clientInject.count,
  };
}

// 重新导出供测试使用
export { readPackageManifest };
