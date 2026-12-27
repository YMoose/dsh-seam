// `scan` / `scan --write` / `scan --check [--implicit]` / `scan --json` 命令实现（支持 `--tsconfig` 与 `--recursive`）。

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flag, stringArrayOption, stringOption } from '../args.mjs';
import {
  COUPLING_FILE,
  buildSnapshot,
  checkSchemaVersion,
  diffSnapshots,
  loadSnapshot,
  readRawSnapshot,
  sameContent,
  serializeSnapshot,
  validateSnapshot,
} from '../coupling.mjs';
import { EXIT_OK, EXIT_VIOLATION, UnverifiedError } from '../errors.mjs';
import { scanPlugin } from '../extract.mjs';
import { collectSeamTestIds } from '../implicit.mjs';
import { locatePlugin, resolveRootDir } from '../locate.mjs';
import { log } from '../log.mjs';
import { manifestAdvisory } from '../package-json.mjs';
import { formatLocalOnlyAugmentationGroup, groupLocalOnlyAugmentations } from '../path-model.mjs';
import { discoverWorkspacePlugins, runRecursiveOnPlugins } from '../recursive.mjs';
import { createCompilerSession } from '../ts-compiler.mjs';
import { loadTypeScript, typescriptFallbackNotice } from '../ts-loader.mjs';

/** @type {import('../args.mjs').CommandSpec} */
export const SCAN_SPEC = {
  options: {
    write: 'boolean',
    check: 'boolean',
    implicit: 'boolean',
    json: 'boolean',
    recursive: 'boolean',
    tsconfig: 'string[]',
    root: 'string',
  },
  aliases: { repo: 'root' },
  exclusive: [
    ['write', 'check', 'json'],
    ['json', 'recursive'],
    ['tsconfig', 'recursive'],
  ],
  requires: { implicit: ['check'] },
  usage: 'dsh-seam scan [--write | --check [--implicit] | --json] [--tsconfig <path>] [--recursive] [--root <dir>]',
};

/** @param {import('../coupling.mjs').Snapshot} snap */
function snapshotStats(snap) {
  const anchors = Object.keys(snap.fieldPaths).length;
  let paths = 0;
  let nonNull = 0;
  for (const entry of Object.values(snap.fieldPaths)) {
    paths += entry.paths.length;
    for (const p of entry.paths) if (p.nonNull) nonNull++;
  }
  return { anchors, paths, nonNull };
}

/** @param {(string | null)[]} activeTsconfigs */
function formatTsconfigLabel(activeTsconfigs) {
  const names = activeTsconfigs.filter((x) => x !== null);
  return names.length > 0 ? names.join(', ') : '默认配置（无 tsconfig.json）';
}

/**
 * 展示 manifest 运行时扩展声明面（仅终端提示，不写入 coupling.json）。
 * @param {import('../package-json.mjs').Manifest} manifest
 */
function printManifestAdvisory(manifest) {
  const { clientInject, clientExternal, bundlePatch } = manifestAdvisory(manifest);
  if (clientInject.length === 0 && clientExternal.length === 0 && bundlePatch === undefined) return;
  log.notice('manifest 声明面（运行期耦合，静态类型契约不覆盖）：');
  if (clientInject.length > 0) {
    log.detail(`dsh.client.inject: ${clientInject.join(', ')}`, 1);
  }
  if (clientExternal.length > 0) {
    log.detail(`dsh.client.external: ${clientExternal.join(', ')}`, 1);
  }
  if (bundlePatch !== undefined) {
    log.detail(`dsh.bundle.patch: ${typeof bundlePatch === 'string' ? bundlePatch : JSON.stringify(bundlePatch)}`, 1);
  }
}

/**
 * 披露仅本地声明的上游接口扩展成员（无任何上游 .d.ts 定义，不阻断也不纳入 --implicit 门禁）。
 * @param {readonly import('../path-model.mjs').LocalOnlyAugmentationSite[]} sites
 * @param {readonly string[]} injectedServices
 */
function printLocalOnlyAugmentations(sites, injectedServices) {
  const { totalMembers, groups } = groupLocalOnlyAugmentations(sites);
  if (totalMembers === 0) return;
  const injectedSet = new Set(injectedServices);
  log.notice(`发现 ${totalMembers} 个仅本地声明的上游接口扩展成员（无上游 .d.ts 定义，静态层仅校验合并冲突与内部引用，不担保外部真实形状）：`);
  for (const g of groups) {
    log.detail(formatLocalOnlyAugmentationGroup(g, injectedSet), 1);
  }
}

/**
 * 发生编译器内核回退至工具侧时在终端输出明确提示。
 * @param {import('../extract.mjs').ScanResult['typescript']} tsInfo
 */
function printTsFallbackNotice(tsInfo) {
  const notice = typescriptFallbackNotice(tsInfo);
  if (notice) log.notice(notice);
}

/**
 * @param {import('../coupling.mjs').Snapshot} snap
 * @param {import('../extract.mjs').ScanResult} scan
 * @param {import('../package-json.mjs').Manifest} manifest
 */
function printNotices(snap, scan, manifest) {
  printManifestAdvisory(manifest);
  printLocalOnlyAugmentations(scan.localOnlyAugmentations, snap.injectedServices);
  if (snap.contextProperties.undeclared.length > 0) {
    log.notice(`发现 ${snap.contextProperties.undeclared.length} 个 Context 未声明属性（不作类型阻断）：`);
    for (const u of snap.contextProperties.undeclared) {
      const tag = u.injected ? 'inject 已声明' : '未在 inject 声明';
      log.detail(`${u.name}（${tag}） @ ${u.files.join(', ')}`, 1);
    }
  }
  const undeclaredHooks = snap.hooks.filter((h) => !h.declared);
  if (undeclaredHooks.length > 0) {
    log.notice(`发现 ${undeclaredHooks.length} 个未在 Events 声明的事件监听：`);
    for (const h of undeclaredHooks) {
      log.detail(`${h.event} @ ${h.files.join(', ')}`, 1);
    }
  }
  if (scan.implicit.length > 0) {
    log.notice(`检测到 ${scan.implicit.length} 处隐含依赖（需由运行时测试覆盖）：`);
    for (const item of scan.implicit) {
      log.detail(`${item.id}  (${item.file}:${item.line})`, 1);
    }
  }
}

/**
 * 供 `scan --write` 读取已有快照用于幂等比对与沿用显式 `tsconfig`：
 * 仅允许旧版或结构不完整的快照（`UnverifiedError`）被原地迁移重写，其余非预期内部异常直接向上抛出。
 * @param {string} root
 * @param {(raw: unknown) => import('../coupling.mjs').Snapshot} [validate]
 * @returns {import('../coupling.mjs').Snapshot | null}
 */
export function readExistingSnapshotForWrite(root, validate = validateSnapshot) {
  const raw = readRawSnapshot(root);
  if (raw === null) return null;
  checkSchemaVersion(raw, { allowLegacy: true });
  try {
    return validate(raw);
  } catch (err) {
    if (!(err instanceof UnverifiedError)) throw err;
    // 旧版（schemaVersion < 当前版本）或字段不完整的文件允许被 --write 原地迁移重写
    return null;
  }
}

/**
 * 在单个已定位的插件包上执行 scan。
 * @param {import('../locate.mjs').PluginTarget} target
 * @param {{ write: boolean, check: boolean, implicit: boolean, json?: boolean, tsconfigs?: string[] }} opts
 * @returns {number}
 */
export function runScanOnTarget(target, opts) {
  if (opts.json) {
    const disk = opts.tsconfigs ? null : loadSnapshot(target.root);
    const explicitTsconfigs = opts.tsconfigs ?? disk?.tsconfig ?? null;
    const scan = scanPlugin(target, { explicitTsconfigs });
    const fresh = buildSnapshot(scan);
    process.stdout.write(serializeSnapshot(fresh));
    return EXIT_OK;
  }

  if (opts.write) {
    const existing = readExistingSnapshotForWrite(target.root);
    const explicitTsconfigs = opts.tsconfigs ?? existing?.tsconfig ?? null;
    const scan = scanPlugin(target, { explicitTsconfigs });
    const fresh = buildSnapshot(scan);
    printTsFallbackNotice(scan.typescript);
    if (existing && sameContent(existing, fresh)) {
      log.ok(`${COUPLING_FILE} 已是最新（未修改；TypeScript ${scan.typescript.version} / ${scan.typescript.source}）`);
      printNotices(fresh, scan, target.manifest);
      return EXIT_OK;
    }
    writeFileSync(join(target.root, COUPLING_FILE), serializeSnapshot(fresh), 'utf8');
    const st = snapshotStats(fresh);
    log.ok(
      `已写入 ${COUPLING_FILE}（配置：${formatTsconfigLabel(scan.activeTsconfigs)}；TypeScript ${scan.typescript.version} / ${scan.typescript.source}；imports: ${fresh.imports.length}，hooks: ${fresh.hooks.length}，paths: ${st.paths}，nonNull: ${st.nonNull}）`,
    );
    printNotices(fresh, scan, target.manifest);
    return EXIT_OK;
  }

  if (opts.check) {
    const disk = loadSnapshot(target.root);
    if (disk === null) {
      throw new UnverifiedError(`缺少 ${COUPLING_FILE}：${join(target.root, COUPLING_FILE)}`, {
        hint: '请先运行 scan --write 生成 coupling.json',
      });
    }
    const loaded = loadTypeScript(target.root);
    const compiler = createCompilerSession(loaded);
    try {
      const explicitTsconfigs = opts.tsconfigs ?? disk.tsconfig ?? null;
      const scan = scanPlugin(target, { explicitTsconfigs, compiler, loadedTs: loaded });
      const fresh = buildSnapshot(scan);
      printTsFallbackNotice(scan.typescript);
      const diffs = diffSnapshots(disk, fresh);
      let code = EXIT_OK;
      if (diffs.length > 0) {
        code = EXIT_VIOLATION;
        log.violation(`${COUPLING_FILE} 与源码不同步：`);
        for (const d of diffs) {
          log.violationDetail(`[${d.section}]`, 1);
          for (const a of d.added) log.violationDetail(`+ ${a}`, 2);
          for (const r of d.removed) log.violationDetail(`- ${r}`, 2);
        }
      } else {
        log.ok(`${COUPLING_FILE} 与源码同步（TypeScript ${scan.typescript.version} / ${scan.typescript.source}）`);
      }
      printLocalOnlyAugmentations(scan.localOnlyAugmentations, fresh.injectedServices);

      if (!opts.implicit) {
        if (scan.implicit.length > 0) {
          log.notice(`检测到 ${scan.implicit.length} 处隐含依赖（--check 默认仅提示，加 --implicit 开启门禁）：`);
          for (const item of scan.implicit) log.detail(`${item.id}  (${item.file}:${item.line})`, 1);
        }
        return code;
      }

      const { ids: testIds, seamTestFiles } = collectSeamTestIds(compiler, target.root, scan.seamTestFiles);
      if (seamTestFiles.length === 0) {
        throw new UnverifiedError('开启 --implicit 门禁但未找到用户定义测试文件（需包含 runSeamTests 或 defineSeamTest）', {
          hint: '请在 tests/ 下编写用户定义测试，并使用 defineSeamTest(id, fn) 覆盖隐含依赖',
        });
      }
      const implicitSet = new Set(scan.implicit.map((x) => x.id));
      const uncovered = scan.implicit.filter((x) => !testIds.has(x.id));
      const stale = [...testIds.entries()].filter(([id]) => !implicitSet.has(id));
      if (uncovered.length > 0) {
        code = EXIT_VIOLATION;
        log.violation(`存在 ${uncovered.length} 处未被 defineSeamTest 覆盖的隐含依赖：`);
        for (const u of uncovered) log.violationDetail(`${u.id}  (${u.file}:${u.line})`, 1);
      }
      if (stale.length > 0) {
        code = EXIT_VIOLATION;
        log.violation(`存在 ${stale.length} 条已失效的 defineSeamTest 条目：`);
        for (const [id, sites] of stale) log.violationDetail(`${id}  (${sites.join(', ')})`, 1);
      }
      if (uncovered.length === 0 && stale.length === 0) {
        log.ok(`隐含依赖覆盖校验通过（${scan.implicit.length} 处）`);
      }
      return code;
    } finally {
      compiler.dispose();
    }
  }

  // 默认：只打印摘要
  const disk = opts.tsconfigs ? null : loadSnapshot(target.root);
  const explicitTsconfigs = opts.tsconfigs ?? disk?.tsconfig ?? null;
  const scan = scanPlugin(target, { explicitTsconfigs });
  const snap = buildSnapshot(scan);
  const st = snapshotStats(snap);
  log.info(`包：${snap.package}（配置：${formatTsconfigLabel(scan.activeTsconfigs)}；TypeScript ${scan.typescript.version} / ${scan.typescript.source}）`);
  printTsFallbackNotice(scan.typescript);
  log.info(`显式导入：${snap.imports.length} 个${snap.imports.length ? `（${snap.imports.join(', ')}）` : ''}`);
  log.info(`独立声明文件：${snap.declarationFiles.length} 个；接口扩展：${snap.augmentations.length} 处`);
  log.info(`依赖服务（inject）：${snap.injectedServices.length} 个${snap.injectedServices.length ? `（${snap.injectedServices.join(', ')}）` : ''}`);
  log.info(`Context 属性：已声明 ${snap.contextProperties.declared.length} 个，未声明 ${snap.contextProperties.undeclared.length} 个`);
  log.info(`事件监听（hooks）：${snap.hooks.length} 处（已声明 ${snap.hooks.filter((h) => h.declared).length} 处）`);
  log.info(`耦合路径（fieldPaths）：${st.anchors} 个锚点，${st.paths} 条路径（nonNull: ${st.nonNull}）`);
  printNotices(snap, scan, target.manifest);
  return EXIT_OK;
}

/**
 * @param {import('../args.mjs').ParsedArgs} parsed
 * @returns {Promise<number>}
 */
export async function runScan(parsed) {
  const dir = resolveRootDir(stringOption(parsed, 'root'));
  const opts = {
    write: flag(parsed, 'write'),
    check: flag(parsed, 'check'),
    implicit: flag(parsed, 'implicit'),
    json: flag(parsed, 'json'),
    tsconfigs: stringArrayOption(parsed, 'tsconfig'),
  };
  if (flag(parsed, 'recursive')) {
    const plugins = discoverWorkspacePlugins(dir);
    return runRecursiveOnPlugins('scan', dir, plugins, (target) => runScanOnTarget(target, opts));
  }
  const target = locatePlugin(dir);
  return runScanOnTarget(target, opts);
}
