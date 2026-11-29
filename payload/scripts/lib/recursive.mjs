// `--recursive` 编排公共逻辑：前置单次打印候选子包发现表、0 目标拒绝（exit 2）、退出码按 2 > 1 > 0 聚合。

import { relative } from 'node:path';
import { EXIT_OK, EXIT_UNVERIFIED, EXIT_VIOLATION, UnverifiedError, worstExitCode } from './errors.mjs';
import { locateWorkspacePlugins, toPosix } from './locate.mjs';
import { log } from './log.mjs';
import { manifestName } from './package-json.mjs';

/**
 * 枚举并打印 workspace 候选子包（命中插件包 + 跳过非插件包）；0 命中 → exit 2。
 * @param {string} rootDir
 * @returns {import('./locate.mjs').PluginTarget[]}
 */
export function discoverWorkspacePlugins(rootDir) {
  const { plugins, skipped } = locateWorkspacePlugins(rootDir);
  log.info(`workspace 候选发现（${rootDir}）：命中 ${plugins.length} 个插件子包，跳过 ${skipped.length} 个非插件子包`);
  for (const p of plugins) {
    const rel = toPosix(relative(rootDir, p.root)) || '.';
    log.detail(`✓ ${rel}（${manifestName(p.manifest)}）`, 1);
  }
  for (const s of skipped) {
    const rel = toPosix(relative(rootDir, s)) || '.';
    log.detail(`- ${rel}（跳过：非 DSH 插件包）`, 1);
  }
  if (plugins.length === 0) {
    throw new UnverifiedError(`workspace 中未发现任何 DSH 插件子包（${rootDir}）`, {
      hint: '请确认 package.json#workspaces 或 pnpm-workspace.yaml 包含声明了 @deepseek-ai/*、dsh 或 engines.dsh 的子包',
    });
  }
  return plugins;
}

/**
 * 逐个插件子包执行回调并按 2 > 1 > 0 聚合退出码。
 * @param {string} commandName
 * @param {string} rootDir
 * @param {import('./locate.mjs').PluginTarget[]} plugins
 * @param {(target: import('./locate.mjs').PluginTarget, rel: string) => number | Promise<number>} runOne
 * @returns {Promise<number>}
 */
export async function runRecursiveOnPlugins(commandName, rootDir, plugins, runOne) {
  /** @type {number[]} */
  const codes = [];
  for (const target of plugins) {
    const rel = toPosix(relative(rootDir, target.root)) || '.';
    process.stdout.write(`==> ${commandName} ${rel}\n`);
    try {
      const code = await runOne(target, rel);
      codes.push(code);
    } catch (err) {
      if (err instanceof UnverifiedError) {
        log.unverified(err.message, err.hint);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        log.unverified(`工具内部异常：${msg}`);
      }
      codes.push(EXIT_UNVERIFIED);
    }
  }
  const finalCode = worstExitCode(codes);
  const verdict = finalCode === EXIT_OK ? '全部通过' : finalCode === EXIT_VIOLATION ? '存在违约 (exit 1)' : '存在未能完成验证项 (exit 2)';
  log.info(`recursive ${commandName} 汇总：${plugins.length} 个插件子包，${verdict}`);
  return finalCode;
}
