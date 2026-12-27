// 收集插件包的编译单元、仓内手写独立 .d.ts 与用户定义测试候选文件，并解析三级优先级的 tsconfig 配置。

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { UnverifiedError } from './errors.mjs';
import { findPackageDir, toPosix } from './locate.mjs';
import { upstreamDependencies } from './package-json.mjs';
import { forEachChildNode, getNodeModifiers, hasQuestionToken, resolveProjectReferencePath } from './ts-compiler.mjs';

/** @typedef {import('./ts-compiler.mjs').CompilerSession} CompilerSession */
/** @typedef {typeof import('typescript')} TS */
/** @typedef {{ module: string, pkg: string, file: string, line: number }} AmbientModuleDecl */
/**
 * @typedef {object} CompileUnit
 * @property {string | null} tsconfigPath tsconfig 绝对路径（无 tsconfig.json 回退模式为 null）
 * @property {string | null} tsconfigRel  相对插件包根目录的 POSIX 路径（回退模式为 null）
 * @property {string} configDir           tsconfig 所在目录（回退模式为插件根目录）
 * @property {import('typescript').CompilerOptions} options tsconfig 解析后的编译选项
 * @property {string[]} files             单元内待编译源文件（含仓内手写独立 .d.ts），绝对路径、已排序
 * @property {string[]} declarationFiles  单元内仓内手写独立 .d.ts（files 子集），绝对路径、已排序
 *
 * @typedef {object} CompilePlan
 * @property {CompileUnit[]} units
 * @property {string[] | null} explicitTsconfigs 显式指定的相对 POSIX 路径列表（已去重排序；未显式指定时为 null）
 * @property {string[]} allFiles                 所有编译单元合并后的源文件列表（去重排序）
 * @property {string[]} allDeclarationFiles      所有编译单元合并后的独立 .d.ts 列表（去重排序）
 */

export const MODULE_RE = /^@deepseek-ai\/[a-z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/;
export const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const NAME_RE = /^[^\u0000-\u001f\r\n]{1,200}$/;

/** @param {string} s */
export const isSafeName = (s) => typeof s === 'string' && NAME_RE.test(s);

const TS_EXT = ['.ts', '.tsx', '.mts', '.cts'];
const TEST_EXT = [...TS_EXT, '.js', '.jsx', '.mjs', '.cjs'];
const DTS_RE = /\.d\.(ts|mts|cts)$/;

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {string} file */
export function isDeclarationFile(file) {
  return DTS_RE.test(file);
}

/**
 * 判断相对路径（POSIX）是否属于 `dsh-seam sync` 写入的工具同步文件。
 * @param {string} rel
 */
export function isSyncedToolFile(rel) {
  return rel === 'scripts/dsh-seam.mjs' || rel.startsWith('scripts/lib/') || rel.startsWith('tests/seam/');
}

/** @param {string} child @param {string} parent */
function isWithin(child, parent) {
  const a = process.platform === 'win32' ? resolve(parent).toLowerCase() : resolve(parent);
  const b = process.platform === 'win32' ? resolve(child).toLowerCase() : resolve(child);
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** @param {string} file */
function hasSiblingJs(file) {
  const base = file.replace(DTS_RE, '');
  const m = DTS_RE.exec(file);
  const jsExt = m?.[1] === 'mts' ? '.mjs' : m?.[1] === 'cts' ? '.cjs' : '.js';
  return existsSync(base + jsExt);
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

/**
 * 校验并解析位于插件包根目录内的 tsconfig 文件路径；缺失、非文件或越出插件根目录 → exit 2。
 * @param {string} root
 * @param {string} rootReal
 * @param {string} rawPath
 * @param {string} sourceLabel
 * @returns {{ abs: string, rel: string, real: string }}
 */
function resolveConfigFileInRoot(root, rootReal, rawPath, sourceLabel) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new UnverifiedError(`${sourceLabel} 路径不能为空`);
  }
  const abs = resolve(root, rawPath);
  if (!isWithin(abs, root)) {
    throw new UnverifiedError(`${sourceLabel} 路径越出插件包根目录：${rawPath}`, {
      hint: '编译配置文件必须位于插件包根目录之内',
    });
  }
  if (!existsSync(abs)) {
    throw new UnverifiedError(`${sourceLabel} 不存在：${rawPath}`, {
      hint: '请确认编译配置路径正确，或更新 coupling.json 中的 tsconfig 字段',
    });
  }
  let st;
  try {
    st = statSync(abs);
  } catch (err) {
    throw new UnverifiedError(`${sourceLabel} 无法读取：${rawPath}（${/** @type {Error} */ (err).message}）`);
  }
  if (!st.isFile()) {
    throw new UnverifiedError(`${sourceLabel} 不是文件：${rawPath}`);
  }
  const real = realpathSync(abs);
  if (!isWithin(real, rootReal)) {
    throw new UnverifiedError(`${sourceLabel} 符号链接越出插件包根目录：${rawPath}`, {
      hint: '编译配置文件不得通过符号链接指向插件包外部',
    });
  }
  return { abs, rel: toPosix(relative(root, abs)), real };
}

/**
 * 解析单个 tsconfig 文件，剔除构建产物目录、带同名 .js 的编译产物 .d.ts 及 `dsh-seam sync` 同步文件。
 * @param {CompilerSession} compiler
 * @param {string} root
 * @param {{ abs: string, rel: string }} cfg
 * @returns {{ unit: CompileUnit, projectReferences: readonly import('typescript').ProjectReference[] }}
 */
function parseTsconfigUnit(compiler, root, cfg) {
  const parsed = compiler.readAndParseConfigFile(cfg.abs);
  if (parsed.error) {
    const label = parsed.error.stage === 'read' ? '无法解析' : '配置错误';
    throw new UnverifiedError(`${cfg.rel} ${label}：${parsed.error.message}`);
  }
  const configDir = dirname(cfg.abs);

  const options = parsed.options;
  const buildDirs = [options.outDir, options.declarationDir]
    .filter((d) => typeof d === 'string' && d !== '')
    .map((d) => resolve(configDir, /** @type {string} */ (d)));

  /** @type {Set<string>} */
  const fileSet = new Set();
  for (const rawFile of parsed.fileNames) {
    const absFile = resolve(rawFile);
    if (!isWithin(absFile, root)) continue;
    const rel = toPosix(relative(root, absFile));
    if (rel.split('/').includes('node_modules')) continue;
    if (buildDirs.some((b) => isWithin(absFile, b))) continue;
    if (DTS_RE.test(absFile) && hasSiblingJs(absFile)) continue;
    if (isSyncedToolFile(rel)) continue;
    fileSet.add(absFile);
  }
  const files = [...fileSet].sort(cmp);
  const declarationFiles = files.filter((f) => DTS_RE.test(f));

  return {
    unit: {
      tsconfigPath: cfg.abs,
      tsconfigRel: cfg.rel,
      configDir,
      options,
      files,
      declarationFiles,
    },
    projectReferences: parsed.projectReferences ?? [],
  };
}

/**
 * 按三级优先级收集插件包的编译单元：
 *   1. 显式传入的 `explicitTsconfigs`（来自 CLI `--tsconfig` 或 `coupling.json#tsconfig`）；
 *   2. 默认读取插件根目录 `tsconfig.json`（含其标准 `references`）；
 *   3. 无 `tsconfig.json` 时回退默认编译选项，扫描根目录 `*.d.ts`、`src/`、`types/`。
 *
 * 每个编译单元仅剔除 `outDir` / `declarationDir` 构建产物、带同名 `.js` 的生成 `.d.ts` 与 `dsh-seam sync` 同步文件，不做测试/脚本路径猜测。
 * @param {CompilerSession} compiler
 * @param {string} root
 * @param {readonly string[] | null} [explicitTsconfigs]
 * @returns {CompilePlan}
 */
export function collectCompileUnits(compiler, root, explicitTsconfigs = null) {
  const { ts } = compiler;
  const rootAbs = resolve(root);
  const rootReal = realpathSync(rootAbs);

  /** @type {{ abs: string, rel: string, real: string }[]} */
  const entryConfigs = [];
  /** @type {string[] | null} */
  let normalizedExplicit = null;

  if (explicitTsconfigs && explicitTsconfigs.length > 0) {
    /** @type {Map<string, { abs: string, rel: string, real: string }>} */
    const byRel = new Map();
    for (const rawPath of explicitTsconfigs) {
      const resolved = resolveConfigFileInRoot(rootAbs, rootReal, rawPath, '显式编译配置');
      if (!byRel.has(resolved.rel)) byRel.set(resolved.rel, resolved);
    }
    normalizedExplicit = [...byRel.keys()].sort(cmp);
    for (const rel of normalizedExplicit) {
      entryConfigs.push(/** @type {{ abs: string, rel: string, real: string }} */ (byRel.get(rel)));
    }
  } else {
    const defaultTsconfig = join(rootAbs, 'tsconfig.json');
    if (existsSync(defaultTsconfig)) {
      entryConfigs.push(resolveConfigFileInRoot(rootAbs, rootReal, 'tsconfig.json', 'tsconfig.json'));
    }
  }

  /** @type {CompileUnit[]} */
  const units = [];

  if (entryConfigs.length > 0) {
    /** @type {Set<string>} */
    const visited = new Set();
    /** @type {CompileUnit | null} */
    let firstEmptyUnit = null;

    /** @param {{ abs: string, rel: string, real: string }} cfg */
    const visitConfig = (cfg) => {
      const key = process.platform === 'win32' ? cfg.real.toLowerCase() : cfg.real;
      if (visited.has(key)) return;
      visited.add(key);

      const { unit, projectReferences } = parseTsconfigUnit(compiler, rootAbs, cfg);
      const isSolutionOnly = unit.files.length === 0 && projectReferences.length > 0;
      if (!isSolutionOnly) {
        if (unit.files.length > 0) units.push(unit);
        else if (firstEmptyUnit === null) firstEmptyUnit = unit;
      }

      for (const ref of projectReferences) {
        const resolvedRefPath = resolveProjectReferencePath(ref.path);
        const refCfg = resolveConfigFileInRoot(rootAbs, rootReal, resolvedRefPath, `${cfg.rel} 的 references 配置`);
        visitConfig(refCfg);
      }
    };

    for (const cfg of entryConfigs) visitConfig(cfg);
    if (units.length === 0 && firstEmptyUnit !== null) {
      units.push(firstEmptyUnit);
    }
  } else {
    // 回退模式：无 tsconfig.json 时收集根目录 *.d.ts、src/、types/
    /** @type {string[]} */
    const candidates = [];
    for (const entry of readdirSync(rootAbs, { withFileTypes: true })) {
      if (entry.isFile() && DTS_RE.test(entry.name)) candidates.push(join(rootAbs, entry.name));
    }
    for (const sub of ['src', 'types']) {
      const dir = join(rootAbs, sub);
      if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir, () => false, candidates);
    }
    const files = candidates
      .filter((f) => TS_EXT.includes(extname(f)))
      .filter((f) => !(DTS_RE.test(f) && hasSiblingJs(f)))
      .filter((f) => !isSyncedToolFile(toPosix(relative(rootAbs, f))))
      .sort(cmp);
    const declarationFiles = files.filter((f) => DTS_RE.test(f));
    /** @type {import('typescript').CompilerOptions} */
    const fallbackOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
    };
    units.push({
      tsconfigPath: null,
      tsconfigRel: null,
      configDir: rootAbs,
      options: fallbackOptions,
      files,
      declarationFiles,
    });
  }

  /** @type {Set<string>} */
  const allFileSet = new Set();
  /** @type {Set<string>} */
  const allDeclSet = new Set();
  for (const u of units) {
    for (const f of u.files) allFileSet.add(f);
    for (const d of u.declarationFiles) allDeclSet.add(d);
  }

  return {
    units,
    explicitTsconfigs: normalizedExplicit,
    allFiles: [...allFileSet].sort(cmp),
    allDeclarationFiles: [...allDeclSet].sort(cmp),
  };
}

/**
 * 收集 `scan --check --implicit` 所需的用户定义测试候选文件（tests/ 不含 tests/seam/，scripts/ 不含同步文件）。
 * @param {string} root
 * @returns {string[]}
 */
export function collectSeamTestCandidateFiles(root) {
  const rootAbs = resolve(root);
  /** @type {string[]} */
  const found = [];
  const seamDir = join(rootAbs, 'tests', 'seam');
  const scriptsLibDir = join(rootAbs, 'scripts', 'lib');
  walk(join(rootAbs, 'tests'), (abs) => isWithin(abs, seamDir), found);
  walk(join(rootAbs, 'scripts'), (abs) => isWithin(abs, scriptsLibDir), found);
  return found
    .filter((f) => TEST_EXT.includes(extname(f)))
    .filter((f) => !isSyncedToolFile(toPosix(relative(rootAbs, f))))
    .sort(cmp);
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
    if (getNodeModifiers(ts, stmt).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      return true;
    }
  }
  return false;
}

/**
 * 提取仓内独立 `.d.ts` 中的无真实上游锚定本地自定义 `@deepseek-ai/*` 模块声明：
 * - 已在 `package.json` 依赖段声明（或在 `knownUpstreamPackages` 中）时按真实上游包处理；
 * - 未在 `package.json` 声明但本地 `node_modules`（含父级 workspace）已存在该包时，
 *   因归类结果会随依赖树提升状态漂移，直接抛出 `UnverifiedError`（exit 2）；
 * - 既未在 `package.json` 声明也未在本地 `node_modules` 安装时，归入本地自定义模块声明。
 * @param {CompilerSession} compiler
 * @param {string} root
 * @param {string[]} declarationFiles 绝对路径
 * @param {import('./package-json.mjs').Manifest} manifest
 * @param {readonly string[]} [knownUpstreamPackages]
 * @returns {{ decls: AmbientModuleDecl[], modules: Set<string> }}
 */
export function collectLocalAmbientModules(compiler, root, declarationFiles, manifest, knownUpstreamPackages = []) {
  const { ts } = compiler;
  const manifestUp = upstreamDependencies(manifest);
  const knownSet = new Set(knownUpstreamPackages);
  /** @type {AmbientModuleDecl[]} */
  const decls = [];
  /** @type {Set<string>} */
  const modules = new Set();

  for (const file of declarationFiles) {
    const sf = compiler.createSourceFile(file, readFileSync(file, 'utf8'));
    if (isExternalModuleFile(ts, sf)) continue;
    const rel = relPath(root, file);
    for (const stmt of sf.statements) {
      if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
      const moduleName = stmt.name.text;
      if (!MODULE_RE.test(moduleName)) continue;
      const pkg = packageOfModule(moduleName);
      if (!pkg) continue;
      if (manifestUp.has(pkg) || knownSet.has(pkg)) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      if (findPackageDir(root, pkg) !== null) {
        throw new UnverifiedError(
          `包内独立声明文件 ${rel}:${line} 对未在 package.json 声明的 ${moduleName} 编写了 declare module，但本地 node_modules 已存在 ${pkg}（分类结果将随依赖树提升状态漂移）`,
          {
            hint: `若依赖真实上游包，请将 ${pkg} 写入 package.json 依赖段（或为 ${rel} 添加顶层 import/export 改为模块扩展）；若意在编写本地自定义模块声明，请清理未声明的提升依赖或使用隔离依赖安装`,
          },
        );
      }
      decls.push({ module: moduleName, pkg, file: rel, line });
      modules.add(moduleName);
    }
  }

  return { decls, modules };
}

/**
 * 提取文件中顶层 `declare module '@deepseek-ai/...'` 声明的真实上游模块说明符（排除本地自定义模块声明）。
 * @param {CompilerSession} compiler
 * @param {string[]} files
 * @param {ReadonlySet<string>} [excludedModules]
 * @param {{ scriptOnly?: boolean }} [opts]
 * @returns {string[]}
 */
export function collectDeclaredUpstreamModules(compiler, files, excludedModules, opts = {}) {
  const { ts } = compiler;
  /** @type {Set<string>} */
  const out = new Set();
  for (const file of files) {
    const sf = compiler.createSourceFile(file, readFileSync(file, 'utf8'));
    if (opts.scriptOnly && isExternalModuleFile(ts, sf)) continue;
    for (const stmt of sf.statements) {
      if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
      const moduleName = stmt.name.text;
      if (!MODULE_RE.test(moduleName) || excludedModules?.has(moduleName)) continue;
      out.add(moduleName);
    }
  }
  return [...out].sort(cmp);
}

/**
 * 提取文件中通过静态 import/export/import()/require() 或顶层真实 `declare module` 引用的 `@deepseek-ai/*` 包名（去掉子路径；可选排除本地自定义模块说明符）。
 * @param {CompilerSession} compiler
 * @param {string[]} files
 * @param {ReadonlySet<string>} [excludedModules]
 * @returns {string[]}
 */
export function collectImportedPackages(compiler, files, excludedModules) {
  const { ts } = compiler;
  const SK = ts.SyntaxKind;
  /** @type {Set<string>} */
  const out = new Set();
  for (const file of files) {
    const sf = compiler.createSourceFile(file, readFileSync(file, 'utf8'));
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      /** @type {import('typescript').Expression | undefined} */
      let spec;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) spec = node.moduleReference.expression;
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = /** @type {import('typescript').Expression} */ (node.argument.literal);
      else if (ts.isCallExpression(node)) {
        if (node.expression.kind === SK.ImportKeyword) spec = node.arguments[0];
        else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1) spec = node.arguments[0];
      }
      if (spec && ts.isStringLiteralLike(spec) && !excludedModules?.has(spec.text)) {
        const pkg = packageOfModule(spec.text);
        if (pkg) out.add(pkg);
      }
      forEachChildNode(ts, node, visit);
    };
    visit(sf);
    for (const stmt of sf.statements) {
      if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
      const moduleName = stmt.name.text;
      if (!MODULE_RE.test(moduleName) || excludedModules?.has(moduleName)) continue;
      const pkg = packageOfModule(moduleName);
      if (pkg) out.add(pkg);
    }
  }
  return [...out].sort(cmp);
}

/**
 * `@deepseek-ai/x/sub` → `@deepseek-ai/x`；非上游模块返回 null。
 * @param {string} spec
 */
export function packageOfModule(spec) {
  const m = /^(@deepseek-ai\/[^/]+)/.exec(spec);
  return m ? m[1] : null;
}

/**
 * 从单个 SourceFile AST 提取引用的真实 `@deepseek-ai/*` 模块说明符（不含本地自定义模块声明）。
 * @param {TS} ts
 * @param {import('typescript').SourceFile} sf
 * @param {ReadonlySet<string>} [ambientModules]
 * @returns {string[]}
 */
export function collectImportsFromSourceFile(ts, sf, ambientModules) {
  const SK = ts.SyntaxKind;
  /** @type {Set<string>} */
  const out = new Set();
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    /** @type {import('typescript').Expression | undefined} */
    let spec;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) spec = node.moduleReference.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = /** @type {import('typescript').Expression} */ (node.argument.literal);
    else if (ts.isCallExpression(node) && node.expression.kind === SK.ImportKeyword) spec = node.arguments[0];
    if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('@deepseek-ai/') && MODULE_RE.test(spec.text)) {
      if (!ambientModules?.has(spec.text)) out.add(spec.text);
    }
    forEachChildNode(ts, node, visit);
  };
  visit(sf);
  return [...out].sort(cmp);
}

/**
 * 从单个 SourceFile（.ts 或包内独立 .d.ts）AST 提取针对真实 `@deepseek-ai/*` 模块编写的 `declare module` 接口扩展。
 * @param {TS} ts
 * @param {import('typescript').SourceFile} sf
 * @param {string} root
 * @param {ReadonlySet<string>} [ambientModules]
 * @returns {{ module: string, interface: string, members: { kind: 'property' | 'method', name: string, optional?: true }[], file: string }[]}
 */
export function collectAugmentationsFromSourceFile(ts, sf, root, ambientModules) {
  /** @type {{ module: string, interface: string, members: { kind: 'property' | 'method', name: string, optional?: true }[], file: string }[]} */
  const out = [];
  const file = relPath(root, sf.fileName);
  for (const stmt of sf.statements) {
    if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
    const moduleName = stmt.name.text;
    if (!MODULE_RE.test(moduleName) || ambientModules?.has(moduleName) || !stmt.body || !ts.isModuleBlock(stmt.body)) continue;
    for (const decl of stmt.body.statements) {
      if (!ts.isInterfaceDeclaration(decl) || !IDENT_RE.test(decl.name.text)) continue;
      /** @type {{ kind: 'property' | 'method', name: string, optional?: true }[]} */
      const list = [];
      for (const m of decl.members) {
        const n = m.name;
        if (!n || !(ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) || !isSafeName(n.text)) continue;
        if (ts.isPropertySignature(m)) {
          list.push(hasQuestionToken(ts, m) ? { kind: 'property', name: n.text, optional: true } : { kind: 'property', name: n.text });
        } else if (ts.isMethodSignature(m)) {
          list.push({ kind: 'method', name: n.text });
        } else if (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
          list.push({ kind: 'property', name: n.text });
        }
      }
      out.push({ module: moduleName, interface: decl.name.text, members: list, file });
    }
  }
  return out;
}

/**
 * 仅基于纯源码 AST（不构造 Program、不读取 node_modules）提取与上游版本无关的源码结构清单，
 * 供快照模式 `verify` 在前置阶段拦截相对 `coupling.json` 的结构漂移。
 * @param {CompilerSession} compiler
 * @param {string} root
 * @param {readonly string[]} files 全部编译单元的源码与独立 .d.ts 绝对路径
 * @param {readonly string[]} declarationFiles 全部编译单元的独立 .d.ts 绝对路径
 * @param {ReadonlySet<string>} [ambientModules]
 * @returns {{ declarationFiles: string[], imports: string[], augmentations: { module: string, interface: string, members: { kind: 'property' | 'method', name: string, optional?: true }[], file: string }[] }}
 */
export function collectSourceStructure(compiler, root, files, declarationFiles, ambientModules) {
  const { ts } = compiler;
  /** @type {Set<string>} */
  const imports = new Set();
  /** @type {{ module: string, interface: string, members: { kind: 'property' | 'method', name: string, optional?: true }[], file: string }[]} */
  const augmentations = [];
  for (const file of files) {
    const sf = compiler.createSourceFile(file, readFileSync(file, 'utf8'));
    for (const m of collectImportsFromSourceFile(ts, sf, ambientModules)) imports.add(m);
    for (const a of collectAugmentationsFromSourceFile(ts, sf, root, ambientModules)) augmentations.push(a);
  }
  return {
    declarationFiles: [...new Set(declarationFiles.map((f) => relPath(root, f)))].sort(cmp),
    imports: [...imports].sort(cmp),
    augmentations,
  };
}

/** @param {string} root @param {string} file */
export function relPath(root, file) {
  return toPosix(relative(root, file));
}
