// 收集插件包的生产源码、仓内手写独立 .d.ts 与测试文件，并解析插件 tsconfig。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { UnverifiedError } from './errors.mjs';
import { findPackageDir, toPosix } from './locate.mjs';
import { upstreamDependencies } from './package-json.mjs';
import { MODULE_RE } from './typeref.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {{ module: string, pkg: string, file: string, line: number }} AmbientModuleDecl */

const TS_EXT = ['.ts', '.tsx', '.mts', '.cts'];
const TEST_EXT = [...TS_EXT, '.js', '.jsx', '.mjs', '.cjs'];
const DTS_RE = /\.d\.(ts|mts|cts)$/;

/** @param {string} file */
export function isDeclarationFile(file) {
  return DTS_RE.test(file);
}

/** @param {string} name */
function isTestLike(name) {
  return /\.(test|spec)\.[^.]+$/.test(name) || /\.(test|spec)\.d\.[^.]+$/.test(name);
}

/**
 * @typedef {object} PluginSources
 * @property {string[]} production   生产源码（含独立 .d.ts），绝对路径、已排序
 * @property {string[]} declarationFiles 仓内手写独立 .d.ts（production 子集）
 * @property {string[]} testFiles    tests/**（不含 tests/seam）与 scripts/**（不含同步文件）
 * @property {import('typescript').CompilerOptions} options 插件 tsconfig 解析后的编译选项（未覆盖）
 * @property {string | null} tsconfigPath
 */

/**
 * 解析插件根目录下的 tsconfig.json；损坏 → exit 2；不存在返回 null。
 * @param {TS} ts
 * @param {string} root
 * @returns {{ options: import('typescript').CompilerOptions, path: string } | null}
 */
export function readTsconfig(ts, root) {
  const path = join(root, 'tsconfig.json');
  if (!existsSync(path)) return null;
  const read = ts.readConfigFile(path, ts.sys.readFile);
  if (read.error) {
    throw new UnverifiedError(`tsconfig.json 无法解析：${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`);
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, path);
  // TS18003（No inputs were found）与插件实际 include 无关：我们自行收集源码
  const errors = parsed.errors.filter((d) => d.code !== 18003);
  if (errors.length > 0) {
    throw new UnverifiedError(`tsconfig.json 配置错误：${ts.flattenDiagnosticMessageText(errors[0].messageText, ' ')}`);
  }
  return { options: parsed.options, path };
}

/**
 * 判断相对路径（POSIX）是否属于 `dsh-seam sync` 写入的工具同步文件。
 * @param {string} rel
 */
export function isSyncedToolFile(rel) {
  return rel === 'scripts/dsh-seam.mjs' || rel.startsWith('scripts/lib/') || rel.startsWith('tests/seam/');
}

/**
 * @param {string} dir
 * @param {(abs: string, name: string) => boolean} skipDir
 * @param {string[]} out
 */
function walk(dir, skipDir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || skipDir(abs, entry.name)) continue;
      walk(abs, skipDir, out);
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
}

/** @param {string} file */
function hasSiblingJs(file) {
  const base = file.replace(DTS_RE, '');
  const m = DTS_RE.exec(file);
  const jsExt = m?.[1] === 'mts' ? '.mjs' : m?.[1] === 'cts' ? '.cjs' : '.js';
  return existsSync(base + jsExt);
}

/** @param {string} child @param {string} parent */
function isWithin(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * @param {TS} ts
 * @param {string} root
 * @returns {PluginSources}
 */
export function collectSources(ts, root) {
  const tsconfig = readTsconfig(ts, root);
  const options = tsconfig?.options ?? {};
  const buildDirs = [options.outDir, options.declarationDir].filter((d) => typeof d === 'string').map((d) => resolve(root, /** @type {string} */ (d)));
  /** @param {string} abs @param {string} name */
  const skipProdDir = (abs, name) => name === '__tests__' || buildDirs.some((b) => isWithin(abs, b));

  /** @type {string[]} */
  const candidates = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && DTS_RE.test(entry.name)) candidates.push(join(root, entry.name));
  }
  for (const sub of ['src', 'types']) {
    const dir = join(root, sub);
    if (existsSync(dir) && statSync(dir).isDirectory() && !buildDirs.some((b) => isWithin(dir, b))) walk(dir, skipProdDir, candidates);
  }
  const production = candidates
    .filter((f) => TS_EXT.includes(extname(f)) && !isTestLike(basename(f)))
    .filter((f) => !buildDirs.some((b) => isWithin(f, b)))
    .filter((f) => !(DTS_RE.test(f) && hasSiblingJs(f)))
    .sort();
  const declarationFiles = production.filter((f) => DTS_RE.test(f));

  /** @type {string[]} */
  const tests = [];
  const seamDir = join(root, 'tests', 'seam');
  const scriptsLibDir = join(root, 'scripts', 'lib');
  walk(join(root, 'tests'), (abs) => isWithin(abs, seamDir), tests);
  walk(join(root, 'scripts'), (abs) => isWithin(abs, scriptsLibDir), tests);
  const testFiles = tests
    .filter((f) => TEST_EXT.includes(extname(f)))
    .filter((f) => !isSyncedToolFile(toPosix(relative(root, f))))
    .sort();

  return { production, declarationFiles, testFiles, options, tsconfigPath: tsconfig?.path ?? null };
}

/**
 * 判断独立 `.d.ts` 是否为外部模块文件（含顶层 import/export 时，`declare module` 是模块增强而非环境模块声明）。
 * @param {TS} ts
 * @param {import('typescript').SourceFile} sf
 */
function isExternalModuleFile(ts, sf) {
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isImportEqualsDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isExportAssignment(stmt)
    ) {
      return true;
    }
    if (ts.canHaveModifiers(stmt) && (ts.getModifiers(stmt) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      return true;
    }
  }
  return false;
}

/**
 * 提取仓内独立 `.d.ts` 中的无真实上游锚定本地自定义 `@deepseek-ai/*` 模块声明：
 * 仅当目标包既未在 `package.json` 依赖段声明、也未在本地 `node_modules` 安装（且不在已知真实上游包集合中）时归入。
 * @param {TS} ts
 * @param {string} root
 * @param {string[]} declarationFiles 绝对路径
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {readonly string[]} [knownUpstreamPackages]
 * @returns {{ decls: AmbientModuleDecl[], modules: Set<string> }}
 */
export function collectLocalAmbientModules(ts, root, declarationFiles, manifest, knownUpstreamPackages = []) {
  const manifestUp = upstreamDependencies(manifest);
  const knownSet = new Set(knownUpstreamPackages);
  /** @type {AmbientModuleDecl[]} */
  const decls = [];
  /** @type {Set<string>} */
  const modules = new Set();

  for (const file of declarationFiles) {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    if (isExternalModuleFile(ts, sf)) continue;
    const rel = relPath(root, file);
    for (const stmt of sf.statements) {
      if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
      const moduleName = stmt.name.text;
      if (!MODULE_RE.test(moduleName)) continue;
      const pkg = packageOfModule(moduleName);
      if (!pkg) continue;
      if (manifestUp.has(pkg) || knownSet.has(pkg) || findPackageDir(root, pkg) !== null) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      decls.push({ module: moduleName, pkg, file: rel, line });
      modules.add(moduleName);
    }
  }

  return { decls, modules };
}

/**
 * 文件中导入的 `@deepseek-ai/*` 包名（去掉子路径；可选排除本地自定义模块说明符）。
 * @param {TS} ts
 * @param {string[]} files
 * @param {ReadonlySet<string>} [excludedModules]
 * @returns {string[]}
 */
export function collectTestPackages(ts, files, excludedModules) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const file of files) {
    const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const ref of info.importedFiles) {
      if (excludedModules?.has(ref.fileName)) continue;
      const pkg = packageOfModule(ref.fileName);
      if (pkg) out.add(pkg);
    }
  }
  return [...out].sort();
}

/**
 * `@deepseek-ai/x/sub` → `@deepseek-ai/x`；非上游模块返回 null。
 * @param {string} spec
 */
export function packageOfModule(spec) {
  const m = /^(@deepseek-ai\/[^/]+)/.exec(spec);
  return m ? m[1] : null;
}

/** @param {string} root @param {string} file */
export function relPath(root, file) {
  return toPosix(relative(root, file));
}
