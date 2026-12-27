// 仓内独立 .d.ts 检查：
// 以“仅含编译单元显式导入的虚拟入口（首行固定加载 cordis）+ 插件手写独立 .d.ts”构造 ts.Program，
// 关闭 skipLibCheck，先校验语法错误（exit 2），再只保留插件仓内 .d.ts 文件的诊断（过滤外部 node_modules 诊断），有诊断即判 exit 1。

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findPackageDir, isPluginSourcePath } from './env.mjs';
import { UnverifiedError } from './errors.mjs';
import { MODULE_RE, isDeclarationFile, relPath } from './sources.mjs';
import { createCompilerSession, isCompilerSession } from './ts-compiler.mjs';

/** @typedef {import('./ts-compiler.mjs').CompilerSession} CompilerSession */
/** @typedef {typeof import('typescript')} TS */
/** @typedef {{ file: string, line: number, code: number, message: string }} DtsViolation */
/** @typedef {{ checked: number, violations: DtsViolation[] }} DtsCheckResult */

const CORDIS = '@deepseek-ai/cordis';
const DTS_ENTRY_BASENAME = '__dsh_seam_dts_entry__.mts';

/**
 * 判断某个 typeRoot 目录下是否存在有效的类型包目录（含 package.json 或 index.d.ts）。
 * @param {string} rootDir
 * @param {string} name
 */
function hasTypeInRoot(rootDir, name) {
  const dir = join(rootDir, name);
  return existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'index.d.ts'));
}

/**
 * 过滤插件 tsconfig 中显式声明的 `types` 列表，仅保留目标环境中实际存在的类型包，避免 TS2688 全局报错。
 * 若显式配置了 `typeRoots`，仅在 `typeRoots` 内查找（与 TypeScript 语义一致）。
 * @param {string} configDir
 * @param {string} envRoot
 * @param {readonly string[]} configured
 * @param {readonly string[] | undefined} typeRoots
 * @returns {string[]}
 */
function availableTypes(configDir, envRoot, configured, typeRoots) {
  if (configured.length === 0) return [];
  if (typeRoots !== undefined) {
    const roots = typeRoots.map((r) => resolve(configDir, r));
    return configured.filter((name) => roots.some((dir) => hasTypeInRoot(dir, name)));
  }
  return configured.filter(
    (name) =>
      findPackageDir(configDir, `@types/${name}`) !== null ||
      findPackageDir(configDir, name) !== null ||
      findPackageDir(envRoot, `@types/${name}`) !== null ||
      findPackageDir(envRoot, name) !== null,
  );
}

/**
 * 检查单个编译单元内插件手写独立 .d.ts 的语法正确性、引用完整性与声明合并冲突。
 * @param {CompilerSession | TS} compilerOrTs
 * @param {import('./env.mjs').Environment} env
 * @param {string} pluginRoot
 * @param {string} configDir
 * @param {string[]} imports 编译单元显式导入模块列表
 * @param {string[]} declarationFiles 绝对路径列表
 * @param {import('typescript').CompilerOptions} pluginOptions
 * @param {'plugin' | 'tool'} [tsSource]
 * @param {string | null} [tsconfigRel]
 * @returns {DtsCheckResult}
 */
export function runDtsCheck(compilerOrTs, env, pluginRoot, configDir, imports, declarationFiles, pluginOptions, tsSource = 'plugin', tsconfigRel = null) {
  if (declarationFiles.length === 0) {
    return { checked: 0, violations: [] };
  }
  const ownSession = isCompilerSession(compilerOrTs) ? null : createCompilerSession(compilerOrTs);
  const compiler = ownSession ?? /** @type {CompilerSession} */ (compilerOrTs);
  const { ts } = compiler;
  try {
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
    const hasCordis = imports.includes(CORDIS) || findPackageDir(env.envRoot, CORDIS) !== null || findPackageDir(configDir, CORDIS) !== null;
    if (hasCordis) {
      entryLines.push(`import type {} from ${JSON.stringify(CORDIS)};`);
      emitted.add(CORDIS);
    }
    for (const mod of imports) {
      if (!MODULE_RE.test(mod) || emitted.has(mod)) continue;
      emitted.add(mod);
      entryLines.push(`import type {} from ${JSON.stringify(mod)};`);
    }
    const virtualFile = join(env.mode === 'local' ? configDir : env.envRoot, DTS_ENTRY_BASENAME);
    const virtualContent = (entryLines.length > 0 ? entryLines.join('\n') : 'export {};') + '\n';

    /** @type {import('typescript').CompilerOptions} */
    const options = {
      target: pluginOptions.target ?? ts.ScriptTarget.ES2022,
      module: pluginOptions.module ?? ts.ModuleKind.NodeNext,
      moduleResolution: pluginOptions.moduleResolution ?? ts.ModuleResolutionKind.NodeNext,
      strict: pluginOptions.strict ?? true,
      skipLibCheck: false,
      noEmit: true,
    };
    if (pluginOptions.types !== undefined) {
      options.types = availableTypes(configDir, env.envRoot, pluginOptions.types, pluginOptions.typeRoots);
    }
    if (pluginOptions.typeRoots !== undefined) options.typeRoots = pluginOptions.typeRoots;
    if (pluginOptions.lib) options.lib = pluginOptions.lib;
    if (pluginOptions.jsx !== undefined) options.jsx = pluginOptions.jsx;
    if (pluginOptions.baseUrl) options.baseUrl = pluginOptions.baseUrl;
    if (pluginOptions.paths) {
      options.paths = pluginOptions.paths;
      const basePath = /** @type {{ pathsBasePath?: string }} */ (pluginOptions).pathsBasePath;
      if (basePath) /** @type {{ pathsBasePath?: string }} */ (options).pathsBasePath = basePath;
    }
    if (pluginOptions.ignoreDeprecations) {
      options.ignoreDeprecations = pluginOptions.ignoreDeprecations;
    } else if (tsSource === 'tool' && compiler.majorVersion >= 6) {
      options.ignoreDeprecations = '6.0';
    }
    if (pluginOptions.exactOptionalPropertyTypes) options.exactOptionalPropertyTypes = true;
    if (pluginOptions.noUncheckedIndexedAccess) options.noUncheckedIndexedAccess = true;

    // 虚拟显式导入入口放在最前面，保证上游模块声明先于插件独立 .d.ts 加载
    const program = compiler.createProgram({
      rootNames: [virtualFile, ...declarationFiles],
      options,
      configDir,
      env,
      virtualFiles: new Map([[virtualFile, virtualContent]]),
    });
    try {
      const canon = (/** @type {string} */ f) => program.getCanonicalFileName(resolve(f));
      const virtualCanon = canon(virtualFile);

      // 先检查独立 .d.ts 语法错误（exit 2）
      for (const file of declarationFiles) {
        const sf = program.getSourceFile(file);
        if (!sf) continue;
        const syn = program.getSyntacticDiagnostics(sf);
        if (syn.length > 0) {
          const d = syn[0];
          const line = d.start !== undefined ? d.line : 0;
          throw new UnverifiedError(`独立声明文件语法错误：${relPath(pluginRoot, sf.fileName)}:${line}（TS${d.code}: ${d.message}）`, {
            hint: '请先修复独立 .d.ts 语法错误后再运行 verify',
          });
        }
      }

      const diagnostics = program.getPreEmitErrorDiagnostics();

      /** @type {DtsViolation[]} */
      const violations = [];
      /** @type {Set<string>} */
      const seen = new Set();

      for (const d of diagnostics) {
        if (!d.fileName) {
          const file = tsconfigRel ?? 'tsconfig.json';
          const dedup = `<global>\0${d.code}\0${d.message}`;
          if (seen.has(dedup)) continue;
          seen.add(dedup);
          violations.push({ file, line: 0, code: d.code, message: d.message });
          continue;
        }
        if (canon(d.fileName) === virtualCanon) continue;
        if (!isPluginSourcePath(d.fileName, pluginRoot)) continue;
        if (!isDeclarationFile(d.fileName)) continue;

        const rel = relPath(pluginRoot, d.fileName);
        const dedup = `${rel}:${d.line}\0${d.code}\0${d.message}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        violations.push({ file: rel, line: d.line, code: d.code, message: d.message });
      }

      return { checked: declarationFiles.length, violations };
    } finally {
      program.dispose();
    }
  } finally {
    ownSession?.dispose();
  }
}
