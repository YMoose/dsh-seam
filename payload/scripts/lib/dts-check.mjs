// 仓内独立 .d.ts 检查（解决盲区 3）：
// 以“仅含 L1 导入的虚拟入口（首行固定加载 cordis）+ 插件手写独立 .d.ts”构造 ts.Program，
// 关闭 skipLibCheck，只保留插件仓内 .d.ts 文件的诊断（过滤外部 node_modules 诊断），有诊断即判 exit 1。

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createVirtualHost, findPackageDir, isPluginSourcePath } from './env.mjs';
import { UnverifiedError } from './errors.mjs';
import { isDeclarationFile, relPath } from './sources.mjs';
import { MODULE_RE } from './typeref.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {{ file: string, line: number, code: number, message: string }} DtsViolation */
/** @typedef {{ checked: number, violations: DtsViolation[] }} DtsCheckResult */

const CORDIS = '@deepseek-ai/cordis';
const DTS_ENTRY_BASENAME = '__dsh_seam_dts_entry__.mts';

/**
 * 过滤插件 tsconfig 中显式声明的 `types` 列表，仅保留目标环境中实际存在的类型包，避免 TS2688 全局报错。
 * @param {string} envRoot
 * @param {string[] | undefined} configured
 * @returns {string[]}
 */
function availableTypes(envRoot, configured) {
  if (!configured || configured.length === 0) return [];
  return configured.filter((name) => findPackageDir(envRoot, `@types/${name}`) !== null || findPackageDir(envRoot, name) !== null);
}

/**
 * 检查插件仓内手写独立 .d.ts 的引用完整性与声明合并冲突。
 * @param {TS} ts
 * @param {import('./env.mjs').Environment} env
 * @param {string} pluginRoot
 * @param {string[]} imports L1 显式导入模块列表（已过白名单校验）
 * @param {string[]} declarationFiles 绝对路径列表
 * @param {import('typescript').CompilerOptions} pluginOptions
 * @returns {DtsCheckResult}
 */
export function runDtsCheck(ts, env, pluginRoot, imports, declarationFiles, pluginOptions) {
  if (declarationFiles.length === 0) {
    return { checked: 0, violations: [] };
  }
  for (const file of declarationFiles) {
    if (!existsSync(file)) {
      throw new UnverifiedError(`coupling.json 中记录的独立声明文件不存在：${relPath(pluginRoot, file)}`, {
        hint: '请运行 scan --write 更新 coupling.json',
      });
    }
  }

  /** @type {string[]} */
  const entryLines = [];
  const emitted = new Set();
  const hasCordis = imports.includes(CORDIS) || findPackageDir(env.envRoot, CORDIS) !== null;
  if (hasCordis) {
    entryLines.push(`import type {} from ${JSON.stringify(CORDIS)};`);
    emitted.add(CORDIS);
  }
  for (const mod of imports) {
    if (!MODULE_RE.test(mod) || emitted.has(mod)) continue;
    emitted.add(mod);
    entryLines.push(`import type {} from ${JSON.stringify(mod)};`);
  }
  const virtualFile = join(env.envRoot, DTS_ENTRY_BASENAME);
  const virtualContent = (entryLines.length > 0 ? entryLines.join('\n') : 'export {};') + '\n';

  /** @type {import('typescript').CompilerOptions} */
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: false,
    noEmit: true,
    types: availableTypes(env.envRoot, pluginOptions.types),
    preserveSymlinks: env.preserveSymlinks,
  };
  if (pluginOptions.lib) options.lib = pluginOptions.lib;
  if (pluginOptions.exactOptionalPropertyTypes) options.exactOptionalPropertyTypes = true;
  if (pluginOptions.noUncheckedIndexedAccess) options.noUncheckedIndexedAccess = true;

  const host = createVirtualHost(ts, env, pluginRoot, options, virtualFile, virtualContent);
  const canon = (/** @type {string} */ f) => host.getCanonicalFileName(resolve(f));
  const virtualCanon = canon(virtualFile);
  // 虚拟 L1 入口放在最前面，保证上游模块声明先于插件独立 .d.ts 加载
  const program = ts.createProgram({ rootNames: [virtualFile, ...declarationFiles], options, host });
  const diagnostics = ts.getPreEmitDiagnostics(program);

  /** @type {DtsViolation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const d of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (!d.file) {
      throw new UnverifiedError(`独立声明文件检查产生全局/选项诊断（TS${d.code}）：${message}`);
    }
    if (canon(d.file.fileName) === virtualCanon) continue;
    if (!isPluginSourcePath(d.file.fileName, pluginRoot)) continue;
    if (!isDeclarationFile(d.file.fileName)) continue;

    const line = d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
    const rel = relPath(pluginRoot, d.file.fileName);
    const dedup = `${rel}:${line}\0${d.code}\0${message}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    violations.push({ file: rel, line, code: d.code, message });
  }

  return { checked: declarationFiles.length, violations };
}
