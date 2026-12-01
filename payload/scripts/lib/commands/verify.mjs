// `verify` 命令实现：准备目标环境 → 装配层检查（lockstep / engines.dsh / dsh.client.inject）→ 探针编译归因 + 仓内独立 .d.ts 检查。
// 有 coupling.json 时走单文件契约模式，否则走零配置内存扫描模式；支持 `--recursive`。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { flag, stringOption } from '../args.mjs';
import { runAssemblyChecks } from '../assembly.mjs';
import { COUPLING_FILE, buildSnapshot, loadSnapshot } from '../coupling.mjs';
import { runDtsCheck } from '../dts-check.mjs';
import { createUpstreamCache, prepareEnvironment, resolveHostVersion } from '../env.mjs';
import { EXIT_OK, EXIT_VIOLATION, UnverifiedError } from '../errors.mjs';
import { scanPlugin } from '../extract.mjs';
import { findLocalUpstreamDir, locatePlugin, resolveRootDir } from '../locate.mjs';
import { log } from '../log.mjs';
import { manifestAdvisory } from '../package-json.mjs';
import { buildSiteIndex, requiredPackages, runProbe } from '../probe.mjs';
import { discoverWorkspacePlugins, runRecursiveOnPlugins } from '../recursive.mjs';
import { collectLocalAmbientModules, collectTestPackages, readTsconfig } from '../sources.mjs';
import { loadTypeScript } from '../ts-loader.mjs';

/** @type {import('../args.mjs').CommandSpec} */
export const VERIFY_SPEC = {
  options: {
    root: 'string',
    upstream: 'string',
    'types-root': 'string',
    recursive: 'boolean',
  },
  aliases: { repo: 'root' },
  exclusive: [['upstream', 'types-root']],
  usage: 'dsh-seam verify [--upstream <ver> | --types-root <dir>] [--recursive] [--root <dir>]',
};

/** @param {import('../probe.mjs').ProbeKind} kind */
function kindTag(kind) {
  switch (kind) {
    case 'import':
      return '模块入口';
    case 'augmentation':
      return '内联扩展';
    case 'anchor':
      return '类型锚点';
    case 'contact':
      return '耦合路径';
    case 'hook':
      return '事件监听';
    case 'declaration':
      return '独立 .d.ts';
  }
}

/** @param {import('../assembly.mjs').AssemblyViolation['category']} category */
function assemblyTag(category) {
  switch (category) {
    case 'lockstep':
      return '装配层/lockstep';
    case 'engines':
      return '装配层/engines.dsh';
    case 'client-inject':
      return '装配层/client.inject';
  }
}

/**
 * 展示静态层按职责边界不作阻断的接触面提示。
 * @param {import('../coupling.mjs').Snapshot} snap
 * @param {import('../extract.mjs').ScanResult | null} scan
 * @param {import('../package-json.mjs').Manifest} manifest
 */
function printNonBlockingNotices(snap, scan, manifest) {
  const { clientInject, bundlePatch } = manifestAdvisory(manifest);
  if (clientInject.length > 0 || bundlePatch !== undefined) {
    log.notice('manifest 声明面（运行期耦合，静态类型契约不覆盖）：');
    if (clientInject.length > 0) log.detail(`dsh.client.inject: ${clientInject.join(', ')}`, 1);
    if (bundlePatch !== undefined) {
      log.detail(`dsh.bundle.patch: ${typeof bundlePatch === 'string' ? bundlePatch : JSON.stringify(bundlePatch)}`, 1);
    }
  }
  if (snap.contextProperties.undeclared.length > 0) {
    log.notice(`发现 ${snap.contextProperties.undeclared.length} 个 Context 未声明属性（L3/L4，不作类型阻断）：`);
    for (const u of snap.contextProperties.undeclared) {
      const tag = u.injected ? 'inject 已声明' : '未在 inject 声明';
      log.detail(`${u.name}（${tag}） @ ${u.files.join(', ')}`, 1);
    }
  }
  const undeclaredHooks = snap.hooks.filter((h) => !h.declared);
  if (undeclaredHooks.length > 0) {
    log.notice(`发现 ${undeclaredHooks.length} 个未在 Events 声明的事件监听（不作类型阻断）：`);
    for (const h of undeclaredHooks) {
      log.detail(`${h.event} @ ${h.files.join(', ')}`, 1);
    }
  }
  if (scan && scan.implicit.length > 0) {
    log.notice(`检测到 ${scan.implicit.length} 处隐含依赖（需由运行时测试覆盖）：`);
    for (const item of scan.implicit) {
      log.detail(`${item.id}  (${item.file}:${item.line})`, 1);
    }
  }
}

/**
 * 在单个已定位的插件包上执行 verify。
 * @param {import('../locate.mjs').PluginTarget} target
 * @param {{ upstream?: string, resolvedHostVersion?: string, upstreamCache?: import('../env.mjs').UpstreamCache, typesRoot?: string }} opts
 * @returns {Promise<number>}
 */
export async function runVerifyOnTarget(target, opts) {
  const disk = loadSnapshot(target.root);
  const { ts, source: tsSource } = loadTypeScript(target.root);
  const tsconfig = readTsconfig(ts, target.root);
  const pluginOptions = tsconfig?.options ?? {};

  /** @type {'snapshot' | 'scan'} */
  let dataMode;
  /** @type {import('../coupling.mjs').Snapshot} */
  let snapshot;
  /** @type {import('../extract.mjs').ScanResult | null} */
  let enrichmentScan = null;
  /** @type {import('../probe.mjs').SiteIndex | undefined} */
  let siteIndex;
  /** @type {string | null} */
  let enrichmentNotice = null;

  if (disk !== null) {
    dataMode = 'snapshot';
    snapshot = disk;
    if (findLocalUpstreamDir(target.root) || requiredPackages(snapshot).length === 0) {
      try {
        enrichmentScan = scanPlugin(target);
        siteIndex = buildSiteIndex(enrichmentScan);
      } catch (err) {
        if (err instanceof UnverifiedError) {
          // 快照模式下的本地内存扫描仅用于补齐行号与隐含依赖提示；预期前置失败不阻断裁决，但必须显式提示
          enrichmentNotice = `快照模式下的本地源码辅助扫描未完成（${err.message}），本次跳过精确行号补齐与隐含依赖提示`;
        } else {
          // 非预期工具内部异常严禁吞掉，冒泡给外层报 exit 2
          throw err;
        }
      }
    }
  } else {
    dataMode = 'scan';
    const scan = scanPlugin(target);
    enrichmentScan = scan;
    snapshot = buildSnapshot(scan);
    siteIndex = buildSiteIndex(scan);
  }

  const declarationFiles = snapshot.declarationFiles.map((rel) => join(target.root, rel));
  for (let i = 0; i < declarationFiles.length; i++) {
    if (!existsSync(declarationFiles[i])) {
      throw new UnverifiedError(`${COUPLING_FILE} 中记录的独立声明文件不存在：${snapshot.declarationFiles[i]}`, {
        hint: '请运行 scan --write 更新 coupling.json',
      });
    }
  }

  const ambient =
    declarationFiles.length > 0
      ? collectLocalAmbientModules(ts, target.root, declarationFiles, target.manifest, snapshot.upstream.packages)
      : null;
  const extraDeclPackages =
    declarationFiles.length > 0 ? collectTestPackages(ts, declarationFiles, ambient?.modules) : [];
  const packages = requiredPackages(snapshot, extraDeclPackages);
  const env = await prepareEnvironment({
    root: target.root,
    manifest: target.manifest,
    packages,
    upstream: opts.upstream,
    resolvedHostVersion: opts.resolvedHostVersion,
    upstreamCache: opts.upstreamCache,
    typesRoot: opts.typesRoot,
  });

  try {
    log.info(
      `包：${snapshot.package}（数据：${dataMode === 'snapshot' ? COUPLING_FILE : '内存扫描'}；环境：${env.label}；TypeScript ${ts.version} / ${tsSource}）`,
    );
    if (enrichmentNotice) log.notice(enrichmentNotice);
    for (const notice of env.notices) log.notice(notice);

    const assembly = await runAssemblyChecks({ root: target.root, manifest: target.manifest, env });
    for (const notice of assembly.notices) log.notice(notice);

    /** @type {import('../probe.mjs').ProbeResult} */
    let probeResult = { counts: { imports: 0, augmentations: 0, contacts: 0, hooks: 0, total: 0 }, violations: [], probeCode: '' };
    /** @type {import('../dts-check.mjs').DtsCheckResult} */
    let dtsResult = { checked: 0, violations: [] };
    /** @type {import('../probe.mjs').ProbeViolation[]} */
    let probeViolations = [];

    if (env.missingUpstreamPackages.length === 0) {
      probeResult = runProbe(ts, env, target.root, snapshot, pluginOptions, declarationFiles, siteIndex);
      dtsResult = runDtsCheck(ts, env, target.root, snapshot.imports, declarationFiles, pluginOptions);

      // 过滤探针与 dts-check 在同一独立 .d.ts 位置上的重复诊断
      const dtsKeys = new Set(dtsResult.violations.map((v) => `${v.file}:${v.line}\0${v.code}\0${v.message}`));
      probeViolations = probeResult.violations.filter(
        (v) => !(v.kind === 'declaration' && v.sites.length === 1 && dtsKeys.has(`${v.sites[0]}\0${v.code}\0${v.message}`)),
      );
    }

    const totalViolations =
      assembly.violations.length + env.missingUpstreamPackages.length + probeViolations.length + dtsResult.violations.length;

    if (totalViolations > 0) {
      for (const v of assembly.violations) {
        log.violation(`[${assemblyTag(v.category)}] ${v.message}`);
      }
      for (const pkg of env.missingUpstreamPackages) {
        log.violation(`[装配层/上游缺包] 目标上游版本 ${env.hostVersion ?? opts.upstream} 中不存在静态耦合面引用的子包：${pkg}`);
      }
      for (const v of probeViolations) {
        const at = v.sites.length > 0 ? ` @ ${v.sites.join(', ')}` : '';
        log.violation(`[${kindTag(v.kind)}] ${v.label}${at}\n  TS${v.code}: ${v.message}`);
      }
      for (const v of dtsResult.violations) {
        log.violation(`[独立 .d.ts] ${v.file}:${v.line}\n  TS${v.code}: ${v.message}`);
      }
      return EXIT_VIOLATION;
    }

    const assemblyParts = [];
    if (assembly.checkedLockstep > 0) assemblyParts.push(`lockstep ${assembly.alignedVersion ?? 'aligned'}`);
    if (assembly.checkedEngines) assemblyParts.push('engines.dsh');
    if (assembly.checkedClientInject > 0) assemblyParts.push(`client.inject(${assembly.checkedClientInject})`);
    if (assemblyParts.length > 0) {
      log.ok(`装配层检查通过（${assemblyParts.join('、')}）`);
    }

    const c = probeResult.counts;
    if (c.total > 0) {
      log.ok(`类型探针通过（${c.total}/${c.total}：导入 ${c.imports}、内联扩展 ${c.augmentations}、路径 ${c.contacts}、事件 ${c.hooks}）`);
    } else {
      log.notice('静态类型探针为 0/0（耦合面位于 package.json、独立 .d.ts 或运行层，静态类型契约不覆盖运行期行为）');
    }
    if (dtsResult.checked > 0) {
      log.ok(`独立 .d.ts 检查通过（${dtsResult.checked} 个文件）`);
    }
    printNonBlockingNotices(snapshot, enrichmentScan, target.manifest);
    return EXIT_OK;
  } finally {
    await env.dispose();
  }
}

/**
 * @param {import('../args.mjs').ParsedArgs} parsed
 * @returns {Promise<number>}
 */
export async function runVerify(parsed) {
  const dir = resolveRootDir(stringOption(parsed, 'root'));
  const upstream = stringOption(parsed, 'upstream');
  const typesRoot = stringOption(parsed, 'types-root');

  if (flag(parsed, 'recursive')) {
    const plugins = discoverWorkspacePlugins(dir);
    const resolvedHostVersion = upstream !== undefined ? await resolveHostVersion(upstream) : undefined;
    const upstreamCache = resolvedHostVersion !== undefined ? createUpstreamCache(resolvedHostVersion) : undefined;
    try {
      return await runRecursiveOnPlugins('verify', dir, plugins, (target) =>
        runVerifyOnTarget(target, { upstream, resolvedHostVersion, upstreamCache, typesRoot }),
      );
    } finally {
      await upstreamCache?.dispose();
    }
  }
  const target = locatePlugin(dir);
  return runVerifyOnTarget(target, { upstream, typesRoot });
}
