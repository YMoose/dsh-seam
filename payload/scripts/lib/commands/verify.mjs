// `verify` 命令实现：收集编译单元与参照基线 → 准备目标环境 → 装配层检查 → 单独编译与基线核对 + 仓内独立 .d.ts 检查。
// 有 coupling.json 时纯读磁盘快照作为参照基线（不隐式重扫本地），否则走零配置内存扫描；支持 `--tsconfig` 与 `--recursive`。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { flag, stringArrayOption, stringOption } from '../args.mjs';
import { runAssemblyChecks } from '../assembly.mjs';
import { COUPLING_FILE, buildSnapshot, diffSourceStructure, loadSnapshot, requiredPackages } from '../coupling.mjs';
import { runDtsCheck } from '../dts-check.mjs';
import { createUpstreamCache, prepareEnvironment, resolveHostVersion } from '../env.mjs';
import { EXIT_OK, EXIT_VIOLATION, UnverifiedError } from '../errors.mjs';
import { scanPlugin } from '../extract.mjs';
import { localContextInjectImplicitDeps } from '../implicit.mjs';
import { locatePlugin, resolveRootDir } from '../locate.mjs';
import { log } from '../log.mjs';
import { manifestAdvisory } from '../package-json.mjs';
import { formatLocalOnlyAugmentationGroup, groupLocalOnlyAugmentations, partitionLocalOnlyAugmentations } from '../path-model.mjs';
import { discoverWorkspacePlugins, runRecursiveOnPlugins } from '../recursive.mjs';
import {
  collectCompileUnits,
  collectDeclaredUpstreamModules,
  collectImportedPackages,
  collectLocalAmbientModules,
  collectSourceStructure,
} from '../sources.mjs';
import { createCompilerSession } from '../ts-compiler.mjs';
import { loadTypeScript, typescriptFallbackNotice } from '../ts-loader.mjs';
import { verifyCompileUnits } from '../verify-source.mjs';

/** @type {import('../args.mjs').CommandSpec} */
export const VERIFY_SPEC = {
  options: {
    root: 'string',
    upstream: 'string',
    'types-root': 'string',
    tsconfig: 'string[]',
    recursive: 'boolean',
  },
  aliases: { repo: 'root' },
  exclusive: [
    ['upstream', 'types-root'],
    ['tsconfig', 'recursive'],
  ],
  usage: 'dsh-seam verify [--upstream <ver> | --types-root <dir>] [--tsconfig <path>] [--recursive] [--root <dir>]',
};

/** @param {import('../assembly.mjs').AssemblyViolation['category']} category */
function assemblyTag(category) {
  switch (category) {
    case 'lockstep':
      return '装配层/lockstep';
    case 'engines':
      return '装配层/engines.dsh';
    case 'client-inject':
      return '装配层/client.inject';
    case 'client-external':
      return '装配层/client.external';
    case 'bundle-patch':
      return '装配层/bundle.patch';
  }
}

/** @param {import('../sources.mjs').CompileUnit[]} units */
function formatUnitsLabel(units) {
  const names = units.map((u) => u.tsconfigRel).filter((x) => x !== null);
  return names.length > 0 ? names.join(', ') : '默认配置（无 tsconfig.json）';
}

/**
 * 合并快照中记录的与单独编译中归因出的 Context 未声明属性，供终端统一披露。
 * @param {import('../coupling.mjs').Snapshot} snap
 * @param {import('../verify-source.mjs').DisclosedContextProp[]} runtimeDisclosed
 */
function mergedUndeclaredContextProps(snap, runtimeDisclosed) {
  /** @type {Map<string, { injected: boolean, files: Set<string> }>} */
  const map = new Map();
  for (const u of snap.contextProperties.undeclared) {
    map.set(u.name, { injected: u.injected, files: new Set(u.files) });
  }
  for (const d of runtimeDisclosed) {
    const existing = map.get(d.name);
    if (existing) {
      for (const f of d.files) existing.files.add(f);
    } else {
      map.set(d.name, { injected: snap.injectedServices.includes(d.name), files: new Set(d.files) });
    }
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, v]) => ({ name, injected: v.injected, files: [...v.files].sort() }));
}

/**
 * 展示静态层按职责边界不作阻断的接触面提示。
 * @param {import('../coupling.mjs').Snapshot} snap
 * @param {import('../extract.mjs').ScanResult | null} scan
 * @param {import('../verify-source.mjs').DisclosedContextProp[]} runtimeDisclosed
 * @param {readonly import('../path-model.mjs').LocalOnlyAugmentationSite[]} localOnlyAugmentations
 * @param {import('../package-json.mjs').Manifest} manifest
 */
function printNonBlockingNotices(snap, scan, runtimeDisclosed, localOnlyAugmentations, manifest) {
  const { clientInject, clientExternal, bundlePatch } = manifestAdvisory(manifest);
  if (clientInject.length > 0 || clientExternal.length > 0 || bundlePatch !== undefined) {
    log.notice('manifest 声明面（运行期耦合，静态类型契约不覆盖）：');
    if (clientInject.length > 0) log.detail(`dsh.client.inject: ${clientInject.join(', ')}`, 1);
    if (clientExternal.length > 0) log.detail(`dsh.client.external: ${clientExternal.join(', ')}`, 1);
    if (bundlePatch !== undefined) {
      log.detail(`dsh.bundle.patch: ${typeof bundlePatch === 'string' ? bundlePatch : JSON.stringify(bundlePatch)}`, 1);
    }
  }
  const injectedSet = new Set(snap.injectedServices);
  const { injectedContext, disclosed: disclosedLocalOnly } = partitionLocalOnlyAugmentations(localOnlyAugmentations, injectedSet);
  const { totalMembers, groups } = groupLocalOnlyAugmentations(disclosedLocalOnly);
  if (totalMembers > 0) {
    log.notice(`发现 ${totalMembers} 个仅本地声明的上游接口扩展成员（无上游 .d.ts 定义，静态层仅校验合并冲突与内部引用，不担保外部真实形状）：`);
    for (const g of groups) {
      log.detail(formatLocalOnlyAugmentationGroup(g, injectedSet), 1);
    }
  }
  const undeclared = mergedUndeclaredContextProps(snap, runtimeDisclosed);
  if (undeclared.length > 0) {
    log.notice(`发现 ${undeclared.length} 个 Context 未声明属性（不作类型阻断）：`);
    for (const u of undeclared) {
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
  const undeclaredNames = new Set(undeclared.map((u) => u.name));
  const targetLocalContextInject = localContextInjectImplicitDeps(injectedContext, undeclaredNames);
  const baseImplicit = (scan?.implicit ?? []).filter((item) => item.kind !== 'local-context-inject');
  const displayImplicit = [...baseImplicit, ...targetLocalContextInject].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (displayImplicit.length > 0) {
    log.notice(`检测到 ${displayImplicit.length} 处隐含依赖（需由运行时测试覆盖）：`);
    for (const item of displayImplicit) {
      log.detail(`${item.id}  (${item.file}:${item.line})`, 1);
    }
  }
}

/**
 * 在单个已定位的插件包上执行 verify。
 * @param {import('../locate.mjs').PluginTarget} target
 * @param {{ upstream?: string, resolvedHostVersion?: string, upstreamCache?: import('../env.mjs').UpstreamCache, typesRoot?: string, tsconfigs?: string[] }} opts
 * @returns {Promise<number>}
 */
export async function runVerifyOnTarget(target, opts) {
  // 1. 先校验已有 coupling.json（在环境检查之前完成输入/Schema 校验）
  const disk = loadSnapshot(target.root);
  const loaded = loadTypeScript(target.root);
  const { source: tsSource, fallbackReason, pluginVersion } = loaded;
  const compiler = createCompilerSession(loaded);
  try {
    const explicitTsconfigs = opts.tsconfigs ?? disk?.tsconfig ?? null;
    const plan = collectCompileUnits(compiler, target.root, explicitTsconfigs);

    /** @type {'snapshot' | 'scan'} */
    let dataMode;
    /** @type {import('../coupling.mjs').Snapshot} */
    let snapshot;
    /** @type {import('../extract.mjs').ScanResult | null} */
    let memoryScan = null;

    if (disk !== null) {
      dataMode = 'snapshot';
      snapshot = disk;
      for (const rel of snapshot.declarationFiles) {
        if (!existsSync(join(target.root, rel))) {
          throw new UnverifiedError(`${COUPLING_FILE} 中记录的独立声明文件不存在：${rel}`, {
            hint: '请运行 scan --write 更新 coupling.json',
          });
        }
      }
    } else {
      dataMode = 'scan';
      memoryScan = scanPlugin(target, { explicitTsconfigs, compiler, loadedTs: loaded });
      snapshot = buildSnapshot(memoryScan);
    }

    // 合并编译单元发现的与快照记录的独立 .d.ts，用于识别本地自定义模块声明与所需上游包
    const allDeclSet = new Set(plan.allDeclarationFiles);
    for (const rel of snapshot.declarationFiles) allDeclSet.add(join(target.root, rel));
    const allDeclFiles = [...allDeclSet].sort();

    const ambient =
      allDeclFiles.length > 0
        ? collectLocalAmbientModules(compiler, target.root, allDeclFiles, target.manifest, snapshot.upstream.packages)
        : { decls: [], modules: new Set() };

    // 快照模式下基于纯源码 AST 核对 declarationFiles / imports / augmentations 未相对 coupling.json 发生结构漂移
    // （不依赖本地 node_modules 类型，因此仅升级本地依赖而不改源码时不会误判漂移）
    if (dataMode === 'snapshot') {
      const structure = collectSourceStructure(compiler, target.root, plan.allFiles, plan.allDeclarationFiles, ambient.modules);
      const drift = diffSourceStructure(snapshot, structure);
      if (drift.length > 0) {
        const sections = drift.map((d) => d.section).join('、');
        const details = drift
          .flatMap((d) => [...d.added.map((x) => `+ [${d.section}] ${x}`), ...d.removed.map((x) => `- [${d.section}] ${x}`)])
          .join('\n  ');
        throw new UnverifiedError(`${COUPLING_FILE} 与当前源码结构不同步（${sections}）：\n  ${details}`, {
          hint: `请先运行 scan --write 更新 ${COUPLING_FILE}`,
        });
      }
    }

    const extraDeclPackages = allDeclFiles.length > 0 ? collectImportedPackages(compiler, allDeclFiles, ambient.modules) : [];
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
        `包：${snapshot.package}（数据：${dataMode === 'snapshot' ? COUPLING_FILE : '内存扫描'}；配置：${formatUnitsLabel(plan.units)}；环境：${env.label}；TypeScript ${compiler.version} / ${tsSource}）`,
      );
      const tsFallback = typescriptFallbackNotice({ version: compiler.version, source: tsSource, fallbackReason, pluginVersion });
      if (tsFallback) log.notice(tsFallback);
      for (const notice of env.notices) log.notice(notice);

      const assembly = await runAssemblyChecks({ root: target.root, manifest: target.manifest, env });
      for (const notice of assembly.notices) log.notice(notice);

      /** @type {import('../verify-source.mjs').SourceVerifyResult} */
      let sourceResult = {
        unitCount: 0,
        compiledFiles: 0,
        nonNullBaselineCount: 0,
        compileViolations: [],
        nonNullViolations: [],
        lostAugmentationAnchorViolations: [],
        undeclaredContextProps: [],
        localOnlyAugmentations: [],
        unitImports: new Map(),
      };
      /** @type {import('../dts-check.mjs').DtsViolation[]} */
      const dtsViolations = [];
      /** @type {Set<string>} */
      const dtsCheckedFiles = new Set();
      /** @type {Set<string>} */
      const dtsSeen = new Set();

      if (env.missingUpstreamPackages.length === 0) {
        sourceResult = verifyCompileUnits({
          compiler,
          tsSource,
          env,
          root: target.root,
          units: plan.units,
          snapshot,
          ambientModules: ambient.modules,
        });

        /** @type {Set<string>} */
        const globalCompileSeen = new Set(
          sourceResult.compileViolations.filter((v) => v.line === 0).map((v) => `${v.code}\0${v.message}`),
        );
        for (const unit of plan.units) {
          if (unit.declarationFiles.length === 0) continue;
          const unitKey = unit.tsconfigPath ?? '<default>';
          const baseImp = sourceResult.unitImports.get(unitKey) ?? snapshot.imports;
          const declMods = collectDeclaredUpstreamModules(compiler, unit.declarationFiles, ambient.modules);
          const unitImp = declMods.length > 0 ? [...new Set([...baseImp, ...declMods])] : baseImp;
          const r = runDtsCheck(compiler, env, target.root, unit.configDir, unitImp, unit.declarationFiles, unit.options, tsSource, unit.tsconfigRel);
          for (const f of unit.declarationFiles) dtsCheckedFiles.add(f);
          for (const v of r.violations) {
            if (v.line === 0 && globalCompileSeen.has(`${v.code}\0${v.message}`)) continue;
            const key = `${v.file}:${v.line}\0${v.code}\0${v.message}`;
            if (!dtsSeen.has(key)) {
              dtsSeen.add(key);
              dtsViolations.push(v);
            }
          }
        }
      }

      const totalViolations =
        assembly.violations.length +
        env.missingUpstreamPackages.length +
        sourceResult.compileViolations.length +
        sourceResult.nonNullViolations.length +
        sourceResult.lostAugmentationAnchorViolations.length +
        dtsViolations.length;

      if (totalViolations > 0) {
        for (const v of assembly.violations) {
          log.violation(`[${assemblyTag(v.category)}] ${v.message}`);
        }
        for (const pkg of env.missingUpstreamPackages) {
          log.violation(`[装配层/上游缺包] 目标上游版本 ${env.hostVersion ?? opts.upstream} 中不存在静态耦合面引用的子包：${pkg}`);
        }
        for (const v of sourceResult.compileViolations) {
          const at = v.line > 0 ? ` @ ${v.file}:${v.line}` : ` @ ${v.file}`;
          log.violation(`[单独编译] TS${v.code}: ${v.message}${at}`);
        }
        for (const v of sourceResult.nonNullViolations) {
          log.violation(`[非空约束] ${v.label} 在目标版本变为可空（${v.targetType}） @ ${v.file}:${v.line}`);
        }
        for (const v of sourceResult.lostAugmentationAnchorViolations) {
          log.violation(
            `[重声明锚定] 上游已删除插件本地重声明的成员 ${v.module}#${v.interface}.${v.member}（参照基线存在上游定义，目标版本仅剩本地声明） @ ${v.file}:${v.line}`,
          );
        }
        for (const v of dtsViolations) {
          const at = v.line > 0 ? ` @ ${v.file}:${v.line}` : ` @ ${v.file}`;
          log.violation(`[独立 .d.ts] TS${v.code}: ${v.message}${at}`);
        }
        if (env.missingUpstreamPackages.length === 0) {
          printNonBlockingNotices(snapshot, memoryScan, sourceResult.undeclaredContextProps, sourceResult.localOnlyAugmentations, target.manifest);
        }
        return EXIT_VIOLATION;
      }

      const assemblyParts = [];
      if (assembly.checkedLockstep > 0) assemblyParts.push(`lockstep ${assembly.alignedVersion ?? 'aligned'}`);
      if (assembly.checkedEngines) assemblyParts.push('engines.dsh');
      if (assembly.checkedClientInject > 0) assemblyParts.push(`client.inject(${assembly.checkedClientInject})`);
      if (assembly.checkedClientExternal > 0) assemblyParts.push(`client.external(${assembly.checkedClientExternal})`);
      if (assembly.checkedBundlePatch > 0) assemblyParts.push(`bundle.patch(${assembly.checkedBundlePatch})`);
      if (assemblyParts.length > 0) {
        log.ok(`装配层检查通过（${assemblyParts.join('、')}）`);
      }

      if (sourceResult.compiledFiles > 0) {
        const nnPart = sourceResult.nonNullBaselineCount > 0 ? `，非空基线 ${sourceResult.nonNullBaselineCount} 条` : '';
        log.ok(`单独编译通过（${sourceResult.unitCount} 个编译单元，${sourceResult.compiledFiles} 个源文件${nnPart}）`);
      } else {
        log.notice('无 TypeScript 源码耦合面（耦合面位于 package.json、独立 .d.ts 或运行层，静态类型契约不覆盖运行期行为）');
      }
      if (dtsCheckedFiles.size > 0) {
        log.ok(`独立 .d.ts 检查通过（${dtsCheckedFiles.size} 个文件）`);
      }
      printNonBlockingNotices(snapshot, memoryScan, sourceResult.undeclaredContextProps, sourceResult.localOnlyAugmentations, target.manifest);
      return EXIT_OK;
    } finally {
      await env.dispose();
    }
  } finally {
    compiler.dispose();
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
  const tsconfigs = stringArrayOption(parsed, 'tsconfig');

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
  return runVerifyOnTarget(target, { upstream, typesRoot, tsconfigs });
}
