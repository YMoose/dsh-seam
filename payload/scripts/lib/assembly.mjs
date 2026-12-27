// 装配层检查（docs/problem-scope.md §2.1 / docs/design.md §2.3.1–§2.3.2）：
//   1. 环境同步性与依赖树对齐前置检查（exit 2）：
//      - 离线模式：本地 node_modules 中已安装的 @deepseek-ai/dsh-* 不满足 package.json 声明，或本地 node_modules（含嵌套副本与父级 workspace）实际混装多个版本 → exit 2（本地依赖环境未对齐）；
//      - --types-root 模式：外部传入的 types-root 目录内部版本混装 → exit 2（外部目标环境未对齐）。
//   2. package.json 中 @deepseek-ai/dsh-* 依赖声明同版对齐（2A / 8A，exit 1）：
//      - 忽略 +build 元数据，禁 package.json 自身精确声明冲突及精确声明与同包范围声明冲突。
//   3. engines.dsh SemVer 准入范围校验：
//      - 语法非法一律 exit 1；
//      - 离线模式以目标宿主版本（未装主包时取对齐后的 dsh-* 版本）比对，失配判 exit 1；
//      - 跨版本预演（--upstream / --types-root）超出当前 engines.dsh 区间时仅给 ! 提示，不阻断。
//   4. package.json#dsh.client.inject 字段格式校验（离线/跨版本非法均 exit 1）与按目标版本探测存在性（仅 --upstream；@deepseek-ai/dsh-* 按目标宿主版本查，其余外部包按根包名查，本地路径跳过，未找到仅给 ! 提示不阻断）。
//   5. package.json#dsh.client.external 声明合法性校验（包名或包内子路径字符串数组且不得引用自身包，离线/跨版本非法均 exit 1）与按目标版本硬性探测 @deepseek-ai/dsh-* 存在性（仅 --upstream；按根包名+目标宿主版本查，缺失判 exit 1，网络故障判 exit 2，非 dsh-* 不查 registry 且不阻断）。
//   6. package.json#dsh.bundle.patch 字段格式（非空字符串或元素均为非空字符串的数组）、包内相对路径不越界与文件存在性校验（非法/缺失判 exit 1）。

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { findPackageDir, isDshPackage, readPackageManifest, readPackageVersion } from './env.mjs';
import { UnverifiedError } from './errors.mjs';
import { localNodeModulesDirs, toPosix } from './locate.mjs';
import { npmView } from './npm.mjs';
import { DEP_FIELDS, depField } from './package-json.mjs';
import { isValidRange, parseVersion, satisfies } from './semver.mjs';

const SCOPE = '@deepseek-ai';
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * @typedef {{ category: 'lockstep' | 'engines' | 'client-inject' | 'client-external' | 'bundle-patch', message: string }} AssemblyViolation
 * @typedef {{ violations: AssemblyViolation[], notices: string[], alignedVersion: string | null, checkedLockstep: number, checkedEngines: boolean, checkedClientInject: number, checkedClientExternal: number, checkedBundlePatch: number }} AssemblyResult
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
 * 汇总 `entries` 中的版本分组，返回非法版本列表与多版本分组映射。
 * @param {{ name: string, version: string, normalized: string | null, where: string }[]} entries
 */
function groupByVersion(entries) {
  /** @type {{ name: string, version: string, where: string }[]} */
  const unparseable = [];
  /** @type {Map<string, string[]>} */
  const byVersion = new Map();
  /** @type {Map<string, Set<string>>} */
  const versionsByPkg = new Map();

  for (const e of entries) {
    if (e.normalized === null) {
      unparseable.push({ name: e.name, version: e.version, where: e.where });
      continue;
    }
    const list = byVersion.get(e.normalized) ?? [];
    list.push(`${e.name}@${e.version}（${e.where}）`);
    byVersion.set(e.normalized, list);

    const pSet = versionsByPkg.get(e.name) ?? new Set();
    pSet.add(e.normalized);
    versionsByPkg.set(e.name, pSet);
  }
  return { unparseable, byVersion, versionsByPkg };
}

/**
 * @param {Map<string, string[]>} byVersion
 * @param {Map<string, Set<string>>} versionsByPkg
 */
function formatVersionGroups(byVersion, versionsByPkg) {
  const groups = [...byVersion.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([v, items]) => `  - ${v}: ${items.join(', ')}`)
    .join('\n');
  const dupPkgs = [...versionsByPkg.entries()]
    .filter(([, vs]) => vs.size > 1)
    .map(([pkg, vs]) => `${pkg}（${[...vs].sort().join(' vs ')}）`);
  const dupNote = dupPkgs.length > 0 ? `\n  存在多版本并存的包：${dupPkgs.join(', ')}` : '';
  return `${groups}${dupNote}`;
}

/**
 * 离线本地模式前置校验：已安装的 `node_modules/@deepseek-ai/dsh*` 是否满足 `package.json` 自身声明。
 * 不同步（如改了 package.json 但未重装依赖）属于本地环境未更新，抛 UnverifiedError（exit 2）。
 * @param {string} root
 * @param {import('./package-json.mjs').Manifest} manifest
 */
function assertLocalNodeModulesSynced(root, manifest) {
  /** @type {string[]} */
  const mismatches = [];
  for (const field of DEP_FIELDS) {
    for (const [name, rawSpec] of Object.entries(depField(manifest, field))) {
      if (!isDshPackage(name)) continue;
      const spec = rawSpec.trim();
      const installedDir = findPackageDir(root, name);
      if (!installedDir) continue;
      const installedVer = readPackageVersion(installedDir);
      if (installedVer === null || !parseVersion(installedVer)) continue;
      if (EXACT_VERSION_RE.test(spec)) {
        if (normalizeLockstepVersion(installedVer) !== normalizeLockstepVersion(spec)) {
          mismatches.push(`${name}：本地 node_modules 已安装 ${installedVer}，与 package.json#${field} 声明的 ${spec} 不一致`);
        }
      } else if (isValidRange(spec)) {
        if (!satisfies(installedVer, spec)) {
          mismatches.push(`${name}：本地 node_modules 已安装 ${installedVer}，不满足 package.json#${field} 声明的 ${spec}`);
        }
      }
    }
  }
  if (mismatches.length > 0) {
    throw new UnverifiedError(`本地 node_modules 与 package.json 中的 @deepseek-ai/dsh-* 声明不同步：\n  - ${mismatches.join('\n  - ')}`, {
      hint: '本地依赖环境已过时，请先重新执行 npm install / pnpm install 更新 node_modules 后再验证',
    });
  }
}

/**
 * 检查 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的严格同版对齐（2A / 2-1A）。
 * @param {string} root
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {import('./env.mjs').Environment} env
 * @returns {{ violations: AssemblyViolation[], notices: string[], alignedVersion: string | null, count: number }}
 */
export function checkLockstep(root, manifest, env) {
  if (env.mode === 'upstream') {
    return {
      violations: [],
      notices: [],
      alignedVersion: env.hostVersion,
      count: env.packages.filter((p) => isDshPackage(p.name)).length,
    };
  }

  /** @type {Set<string>} */
  const visitedNms = new Set();

  if (env.mode === 'types-root') {
    // 2-1A：--types-root 是调用方传入的外部目标目录；其内部版本混装归因环境输入异常（exit 2），不栽赃给插件
    /** @type {{ name: string, version: string, normalized: string | null, where: string }[]} */
    const entries = [];
    scanNodeModulesForDsh(join(env.envRoot, 'node_modules'), env.envRoot, entries, visitedNms);
    if (entries.length === 0) return { violations: [], notices: [], alignedVersion: null, count: 0 };
    const { unparseable, byVersion, versionsByPkg } = groupByVersion(entries);
    if (unparseable.length > 0) {
      const detail = unparseable.map((u) => `${u.name}@${u.version}（${u.where}）`).join(', ');
      throw new UnverifiedError(`外部 --types-root 中包含无法按 SemVer 解析的版本：${detail}`);
    }
    if (byVersion.size > 1) {
      throw new UnverifiedError(
        `外部 --types-root 目录中的 @deepseek-ai/dsh-* 未同版对齐（检测到 ${byVersion.size} 个不同版本）：\n${formatVersionGroups(byVersion, versionsByPkg)}`,
        { hint: '请确保 --types-root 指向同一版本的 @deepseek-ai/dsh-* 依赖目录' },
      );
    }
    return { violations: [], notices: [], alignedVersion: [...byVersion.keys()][0] ?? null, count: entries.length };
  }

  // 离线本地模式（8A 统一归因）：
  // 1) 先校验插件 package.json 自身声明是否自相矛盾（精确声明互相冲突，或精确声明与同包范围声明不兼容 → exit 1）
  /** @type {{ name: string, version: string, normalized: string | null, where: string }[]} */
  const exactDecls = [];
  /** @type {{ name: string, spec: string, where: string }[]} */
  const rangeDecls = [];
  for (const field of DEP_FIELDS) {
    for (const [name, spec] of Object.entries(depField(manifest, field))) {
      if (!isDshPackage(name)) continue;
      const trimmed = spec.trim();
      if (EXACT_VERSION_RE.test(trimmed)) {
        exactDecls.push({
          name,
          version: trimmed,
          normalized: normalizeLockstepVersion(trimmed),
          where: `package.json#${field}`,
        });
      } else if (isValidRange(trimmed)) {
        rangeDecls.push({ name, spec: trimmed, where: `package.json#${field}` });
      }
    }
  }

  /** @type {AssemblyViolation[]} */
  const violations = [];
  const declGroups = groupByVersion(exactDecls);
  for (const u of declGroups.unparseable) {
    violations.push({
      category: 'lockstep',
      message: `${u.name} 的版本号无法按 SemVer 解析：${u.version}（${u.where}）`,
    });
  }
  if (declGroups.byVersion.size > 1) {
    violations.push({
      category: 'lockstep',
      message: `package.json 中 @deepseek-ai/dsh-* 精确声明版本未同版对齐（检测到 ${declGroups.byVersion.size} 个不同版本）：\n${formatVersionGroups(declGroups.byVersion, declGroups.versionsByPkg)}`,
    });
  }
  const exactVer = declGroups.byVersion.size === 1 ? [...declGroups.byVersion.keys()][0] : null;
  if (exactVer !== null) {
    for (const r of rangeDecls) {
      if (!satisfies(exactVer, r.spec)) {
        violations.push({
          category: 'lockstep',
          message: `package.json 中 ${r.name}（${r.where}）声明的版本范围 ${r.spec} 与精确声明版本 ${exactVer} 冲突`,
        });
      }
    }
  }
  if (violations.length > 0) {
    return { violations, notices: [], alignedVersion: null, count: exactDecls.length + rangeDecls.length };
  }

  // 2) package.json 自身无冲突时，校验本地 node_modules 是否跟上了 package.json（不同步 → exit 2 提示重装）
  assertLocalNodeModulesSynced(root, manifest);

  // 3) 校验本地可见依赖树（含嵌套副本与父级 workspace 提升目录）同版对齐（混装归因本地依赖环境未对齐 → exit 2）
  /** @type {{ name: string, version: string, normalized: string | null, where: string }[]} */
  const nmEntries = [];
  for (const nm of localNodeModulesDirs(root)) {
    scanNodeModulesForDsh(nm, root, nmEntries, visitedNms);
  }
  if (nmEntries.length === 0 && exactDecls.length === 0) {
    return { violations: [], notices: [], alignedVersion: null, count: 0 };
  }

  let nmVer = null;
  if (nmEntries.length > 0) {
    const nmGroups = groupByVersion(nmEntries);
    if (nmGroups.unparseable.length > 0) {
      const detail = nmGroups.unparseable.map((u) => `${u.name}@${u.version}（${u.where}）`).join(', ');
      throw new UnverifiedError(`本地 node_modules 中包含无法按 SemVer 解析的 @deepseek-ai/dsh-* 版本：${detail}`);
    }
    if (nmGroups.byVersion.size > 1) {
      throw new UnverifiedError(
        `本地 node_modules 中的 @deepseek-ai/dsh-* 未同版对齐（检测到 ${nmGroups.byVersion.size} 个不同版本）：\n${formatVersionGroups(nmGroups.byVersion, nmGroups.versionsByPkg)}`,
        { hint: '本地依赖树存在跨版本混装或多版本嵌套副本，请对齐锁文件并重新执行 npm install / pnpm install 后再验证' },
      );
    }
    nmVer = nmGroups.byVersion.size === 1 ? [...nmGroups.byVersion.keys()][0] : null;
    if (exactVer !== null && nmVer !== null && exactVer !== nmVer) {
      throw new UnverifiedError(
        `本地 node_modules 已安装的 @deepseek-ai/dsh-* 版本（${nmVer}）与 package.json 精确声明版本（${exactVer}）不一致`,
        { hint: '请重新执行 npm install / pnpm install 对齐本地依赖树后再验证' },
      );
    }
  }

  const alignedVersion = nmVer ?? exactVer;
  return { violations: [], notices: [], alignedVersion, count: nmEntries.length + exactDecls.length };
}

/**
 * 校验 `package.json#engines.dsh` 范围语法及目标宿主版本准入（2-2B）。
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {string | null} targetHostVersion
 * @param {{ isPreview: boolean, hasLockstepViolation: boolean }} opts
 * @returns {{ violations: AssemblyViolation[], notices: string[], checked: boolean }}
 */
export function checkEnginesDsh(manifest, targetHostVersion, opts) {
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
    const notices = opts.hasLockstepViolation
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
    if (opts.isPreview) {
      return {
        violations: [],
        notices: [`目标预览版本 ${targetHostVersion} 超出当前 package.json#engines.dsh（${range}）范围，升级时需同步更新 engines.dsh`],
        checked: true,
      };
    }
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
 * 从模块说明符提取 npm 包名（去掉子路径）；本地相对/绝对路径返回 null（4A）。
 * @param {string} spec
 */
function npmPackageNameOf(spec) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) {
    return null;
  }
  const parts = spec.split('/');
  if (spec.startsWith('@')) {
    return parts[0].length > 1 && parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] || null;
}

/**
 * 剥离客户端模块说明符末尾的 `/client`（与 `@deepseek-ai/dsh-client-modules#stripClientSuffix` 对齐）。
 * @param {string} spec
 */
function stripClientSuffix(spec) {
  return spec.endsWith('/client') ? spec.slice(0, -7) : spec;
}

/**
 * 校验 `package.json#dsh.client.inject` 格式（非法判 exit 1）；
 * `--upstream` 模式下额外向 npm registry 探测存在性（未找到仅输出提示、不阻断）：
 * - `@deepseek-ai/dsh-*`（含 `@deepseek-ai/dsh`）按目标宿主版本 `<pkgName>@<targetHostVersion>` 查询；
 * - 其余外部包按根包名查询（带子路径先归一化为根包名）；
 * - 本地相对/绝对路径输出提示并跳过 registry 探测。
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {boolean} probeRegistry
 * @param {string | null} [targetHostVersion]
 * @returns {Promise<{ violations: AssemblyViolation[], notices: string[], count: number }>}
 */
export async function checkClientInject(manifest, probeRegistry, targetHostVersion = null) {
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
  const checkedSpecs = new Set();
  for (const entry of validEntries) {
    const pkgName = npmPackageNameOf(entry);
    if (pkgName === null) {
      notices.push(`package.json#dsh.client.inject 中的本地路径 ${entry} 跳过 npm registry 探测`);
      continue;
    }
    const versionedDsh = isDshPackage(pkgName) && targetHostVersion !== null;
    const querySpec = versionedDsh ? `${pkgName}@${targetHostVersion}` : pkgName;
    if (checkedSpecs.has(querySpec)) continue;
    checkedSpecs.add(querySpec);
    const res = await npmView(querySpec, ['name']);
    if (!res.found) {
      if (versionedDsh) {
        notices.push(
          `package.json#dsh.client.inject 引用的 ${entry} 在目标版本 ${targetHostVersion} 中未找到（${querySpec}；宿主前端加载时将跳过，不阻断验证）`,
        );
      } else {
        notices.push(
          `package.json#dsh.client.inject 引用的 ${entry} 在 npm registry 中未找到（包名 ${pkgName}；宿主前端加载时将跳过，不阻断验证）`,
        );
      }
    }
  }

  return { violations, notices, count: validEntries.length };
}

/**
 * 校验 `package.json#dsh.client.external` 声明合法性（包名或包内子路径字符串数组且不得引用自身包，离线/跨版本非法均判 exit 1）；
 * `--upstream` 模式下对 `@deepseek-ai/dsh-*` 条目按目标宿主版本 `<pkgName>@<targetHostVersion>` 探测存在性：
 * - 目标版本不存在（E404/ETARGET）→ 判 exit 1（`dsh.client.external` 为硬性模块表请求，宿主组合阶段将拒绝加载）；
 * - 网络超时或非 E404/ETARGET 故障 → 经 `npmView` 抛出 `UnverifiedError`（exit 2）；
 * - 非 `@deepseek-ai/dsh-*` 条目（同仓插件或平台静态基座模块）跳过 registry 探测，不作阻断。
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {boolean} probeRegistry
 * @param {string | null} [targetHostVersion]
 * @returns {Promise<{ violations: AssemblyViolation[], notices: string[], count: number }>}
 */
export async function checkClientExternal(manifest, probeRegistry, targetHostVersion = null) {
  const dsh = manifest.dsh;
  if (!dsh || typeof dsh !== 'object' || Array.isArray(dsh)) {
    return { violations: [], notices: [], count: 0 };
  }
  const client = /** @type {Record<string, unknown>} */ (dsh).client;
  if (!client || typeof client !== 'object' || Array.isArray(client) || !Object.hasOwn(client, 'external')) {
    return { violations: [], notices: [], count: 0 };
  }
  const rawExternal = /** @type {Record<string, unknown>} */ (client).external;
  if (!Array.isArray(rawExternal)) {
    return {
      violations: [{ category: 'client-external', message: 'package.json#dsh.client.external 必须是字符串数组' }],
      notices: [],
      count: 1,
    };
  }

  const selfName = typeof manifest.name === 'string' ? manifest.name.trim() : '';
  /** @type {AssemblyViolation[]} */
  const violations = [];
  /** @type {{ entry: string, pkgName: string }[]} */
  const validEntries = [];
  for (let i = 0; i < rawExternal.length; i++) {
    const item = rawExternal[i];
    if (typeof item !== 'string' || item.trim() === '') {
      violations.push({
        category: 'client-external',
        message: `package.json#dsh.client.external[${i}] 必须是非空字符串，实际为 ${JSON.stringify(item)}`,
      });
      continue;
    }
    const entry = item.trim();
    const pkgName = npmPackageNameOf(entry);
    if (pkgName === null) {
      violations.push({
        category: 'client-external',
        message: `package.json#dsh.client.external[${i}] 必须是包名或包内子路径（不支持本地路径或残缺的 @scope 包名）：${JSON.stringify(entry)}`,
      });
      continue;
    }
    if (selfName !== '' && (entry === selfName || stripClientSuffix(entry) === selfName)) {
      violations.push({
        category: 'client-external',
        message: `package.json#dsh.client.external[${i}] 不能引用自身包：${entry}`,
      });
      continue;
    }
    validEntries.push({ entry, pkgName });
  }

  if (violations.length > 0 || !probeRegistry || targetHostVersion === null) {
    return { violations, notices: [], count: rawExternal.length };
  }

  /** @type {Set<string>} */
  const checkedSpecs = new Set();
  for (const { entry, pkgName } of validEntries) {
    if (!isDshPackage(pkgName)) continue;
    const querySpec = `${pkgName}@${targetHostVersion}`;
    if (checkedSpecs.has(querySpec)) continue;
    checkedSpecs.add(querySpec);
    const res = await npmView(querySpec, ['name']);
    if (!res.found) {
      violations.push({
        category: 'client-external',
        message: `package.json#dsh.client.external 引用的 ${entry} 在目标版本 ${targetHostVersion} 中未找到（${querySpec}；宿主前端组合阶段将拒绝加载）`,
      });
    }
  }

  return { violations, notices: [], count: validEntries.length };
}

/** @param {string} child @param {string} parent */
function isWithin(child, parent) {
  const a = process.platform === 'win32' ? resolve(parent).toLowerCase() : resolve(parent);
  const b = process.platform === 'win32' ? resolve(child).toLowerCase() : resolve(child);
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 校验 `package.json#dsh.bundle.patch` 字段格式（非空字符串或元素均为非空字符串的数组）、
 * 包内相对路径不越出插件包根目录且指向的补丁文件实际存在（不解析 YAML / `!!js` 内容）。
 * @param {string} root
 * @param {import('./package-json.mjs').Manifest} manifest
 * @returns {{ violations: AssemblyViolation[], notices: string[], count: number }}
 */
export function checkBundlePatch(root, manifest) {
  const dsh = manifest.dsh;
  if (!dsh || typeof dsh !== 'object' || Array.isArray(dsh)) {
    return { violations: [], notices: [], count: 0 };
  }
  const bundle = /** @type {Record<string, unknown>} */ (dsh).bundle;
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || !Object.hasOwn(bundle, 'patch')) {
    return { violations: [], notices: [], count: 0 };
  }
  const rawPatch = /** @type {Record<string, unknown>} */ (bundle).patch;
  /** @type {AssemblyViolation[]} */
  const violations = [];
  /** @type {{ raw: string, label: string }[]} */
  const entries = [];

  if (typeof rawPatch === 'string') {
    if (rawPatch.trim() === '') {
      violations.push({
        category: 'bundle-patch',
        message: `package.json#dsh.bundle.patch 必须是非空字符串或元素均为非空字符串的数组，实际为 ${JSON.stringify(rawPatch)}`,
      });
      return { violations, notices: [], count: 1 };
    }
    entries.push({ raw: rawPatch.trim(), label: 'package.json#dsh.bundle.patch' });
  } else if (Array.isArray(rawPatch)) {
    for (let i = 0; i < rawPatch.length; i++) {
      const item = rawPatch[i];
      if (typeof item !== 'string' || item.trim() === '') {
        violations.push({
          category: 'bundle-patch',
          message: `package.json#dsh.bundle.patch[${i}] 必须是非空字符串，实际为 ${JSON.stringify(item)}`,
        });
        continue;
      }
      entries.push({ raw: item.trim(), label: `package.json#dsh.bundle.patch[${i}]` });
    }
  } else {
    violations.push({
      category: 'bundle-patch',
      message: `package.json#dsh.bundle.patch 必须是非空字符串或元素均为非空字符串的数组，实际为 ${JSON.stringify(rawPatch)}`,
    });
    return { violations, notices: [], count: 1 };
  }

  const rootAbs = resolve(root);
  const rootReal = safeRealpath(rootAbs);
  for (const entry of entries) {
    if (isAbsolute(entry.raw) || /^[A-Za-z]:[\\/]/.test(entry.raw)) {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 必须为插件包内相对路径，不能使用绝对路径：${entry.raw}`,
      });
      continue;
    }
    const abs = resolve(rootAbs, entry.raw);
    if (!isWithin(abs, rootAbs)) {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 路径越出插件包根目录：${entry.raw}`,
      });
      continue;
    }
    if (!existsSync(abs)) {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 指向的补丁文件不存在：${entry.raw}`,
      });
      continue;
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 指向的补丁文件无法读取：${entry.raw}`,
      });
      continue;
    }
    if (!st.isFile()) {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 指向的路径不是文件：${entry.raw}`,
      });
      continue;
    }
    const real = safeRealpath(abs);
    if (!isWithin(real, rootReal)) {
      violations.push({
        category: 'bundle-patch',
        message: `${entry.label} 符号链接越出插件包根目录：${entry.raw}`,
      });
    }
  }

  return { violations, notices: [], count: entries.length };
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
  const engines = checkEnginesDsh(manifest, targetHostVersion, {
    isPreview: env.mode !== 'local',
    hasLockstepViolation: lockstep.violations.length > 0,
  });
  const clientInject = await checkClientInject(manifest, env.mode === 'upstream', env.hostVersion);
  const clientExternal = await checkClientExternal(manifest, env.mode === 'upstream', env.hostVersion);
  const bundlePatch = checkBundlePatch(root, manifest);

  return {
    violations: [...lockstep.violations, ...engines.violations, ...clientInject.violations, ...clientExternal.violations, ...bundlePatch.violations],
    notices: [...lockstep.notices, ...engines.notices, ...clientInject.notices, ...clientExternal.notices, ...bundlePatch.notices],
    alignedVersion: targetHostVersion,
    checkedLockstep: lockstep.count,
    checkedEngines: engines.checked,
    checkedClientInject: clientInject.count,
    checkedClientExternal: clientExternal.count,
    checkedBundlePatch: bundlePatch.count,
  };
}

// 重新导出供测试使用
export { readPackageManifest };
