// 耦合面提取：按编译单元在本地环境的 P / N 双世界中提取 tsc 编译层数据（显式耦合清单 + 参照基线）与隐含依赖。

import { IDENT_RE, isSafeLiteral, isSafeName } from './coupling.mjs';
import { UnverifiedError } from './errors.mjs';
import { detectImplicit, localContextInjectImplicitDeps, undeclaredContextImplicitDeps } from './implicit.mjs';
import { findLocalUpstreamDir } from './locate.mjs';
import { manifestName, upstreamDependencies } from './package-json.mjs';
import { CORDIS, createPathModel, partitionLocalOnlyAugmentations, resolveScriptDeclaredUpstreamFiles } from './path-model.mjs';
import {
  MODULE_RE,
  collectCompileUnits,
  collectDeclaredUpstreamModules,
  collectImportedPackages,
  collectLocalAmbientModules,
  collectSeamTestCandidateFiles,
  isDeclarationFile,
  packageOfModule,
  relPath,
} from './sources.mjs';
import { loadTypeScript } from './ts-loader.mjs';
import { createWorldPrograms } from './worlds.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./coupling.mjs').Anchor} Anchor */
/** @typedef {import('./coupling.mjs').Step} Step */
/** @typedef {import('./coupling.mjs').AugmentationMember} AugmentationMember */
/** @typedef {{ program: import('typescript').Program, host: import('typescript').CompilerHost, options: import('typescript').CompilerOptions, effectiveStrictNullChecks: boolean }} ReusableUnitProgram */
/**
 * @typedef {{ anchor: Anchor, steps: Step[], nonNull: boolean, file: string, line: number }} Contact
 * @typedef {{ id: string, kind: string, file: string, line: number, text: string }} ImplicitDep
 * @typedef {{ module: string, interface: string, members: AugmentationMember[], file: string }} Augmentation
 * @typedef {{ event: string, declared: boolean, file: string, line: number }} HookSite
 * @typedef {{ name: string, file: string, line: number }} PropertySite
 *
 * @typedef {object} ScanResult
 * @property {string} root
 * @property {string} packageName
 * @property {{ version: string, source: 'plugin' | 'tool', fallbackReason: import('./ts-loader.mjs').TsFallbackReason | null, pluginVersion: string | null }} typescript
 * @property {string[] | null} tsconfigs 显式指定的相对 tsconfig 路径列表（仅 --tsconfig 或沿用 coupling.json#tsconfig 时非空）
 * @property {(string | null)[]} activeTsconfigs 本次实际编译的 tsconfig 相对路径列表（供终端摘要展示）
 * @property {string[]} imports
 * @property {string[]} declarationFiles
 * @property {Augmentation[]} augmentations
 * @property {import('./path-model.mjs').AugmentationMemberSite[]} anchoredAugmentations
 * @property {import('./path-model.mjs').LocalOnlyAugmentationSite[]} localOnlyAugmentations
 * @property {string[]} injectedServices
 * @property {string[]} declaredContextProperties
 * @property {PropertySite[]} undeclaredContextProperties
 * @property {HookSite[]} hooks
 * @property {Contact[]} contacts
 * @property {ImplicitDep[]} implicit
 * @property {{ packages: string[] }} upstream
 * @property {string[]} seamTestFiles 供 scan --check --implicit 扫描的用户定义测试候选文件（绝对路径）
 * @property {string[]} manifestUpstream package.json 中声明的上游依赖
 * @property {Map<string, ReusableUnitProgram>} [unitPrograms] 仅供同进程零配置本地 verify 复用，不落盘
 */

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 扫描单个插件包（按编译单元分别构建 P/N 双世界并汇总结果）。
 * @param {{ root: string, manifest: import('./package-json.mjs').Manifest }} target
 * @param {{ explicitTsconfigs?: readonly string[] | null }} [scanOpts]
 * @returns {ScanResult}
 */
export function scanPlugin(target, scanOpts = {}) {
  const { root, manifest } = target;
  const { ts, source, fallbackReason, pluginVersion } = loadTypeScript(root);
  const plan = collectCompileUnits(ts, root, scanOpts.explicitTsconfigs ?? null);
  const manifestUp = [...upstreamDependencies(manifest).keys()].sort(cmp);
  const ambient = collectLocalAmbientModules(ts, root, plan.allDeclarationFiles, manifest);
  const hasProdUpstreamImport = plan.allFiles.some((f) => collectImportedPackages(ts, [f], ambient.modules).length > 0);
  if ((manifestUp.length > 0 || hasProdUpstreamImport) && !findLocalUpstreamDir(root)) {
    throw new UnverifiedError('未找到本地 @deepseek-ai/* 依赖目录（node_modules/@deepseek-ai）', {
      hint: '请先在插件仓或工作区根目录安装依赖后再扫描；若仅引用无真实上游 npm 包的宿主运行期注入模块，请将对应的 declare module 放入仓内独立 .d.ts 文件',
    });
  }

  /** @type {Set<string>} */
  const imports = new Set();
  /** @type {Augmentation[]} */
  const augmentations = [];
  /** @type {import('./path-model.mjs').AugmentationMemberSite[]} */
  const anchoredAugmentations = [];
  /** @type {Set<string>} */
  const anchoredAugSeen = new Set();
  /** @type {Set<string>} */
  const anchoredFileMemberKeys = new Set();
  /** @type {import('./path-model.mjs').LocalOnlyAugmentationSite[]} */
  const rawLocalOnlyAugmentations = [];
  /** @type {Set<string>} */
  const localOnlySeen = new Set();
  /** @type {Set<string>} */
  const injectedServices = new Set();
  /** @type {Set<string>} */
  const declaredContextProperties = new Set();
  /** @type {PropertySite[]} */
  const undeclaredContextProperties = [];
  /** @type {Set<string>} */
  const undeclaredSeen = new Set();
  /** @type {HookSite[]} */
  const hooks = [];
  /** @type {Contact[]} */
  const contacts = [];
  /** @type {Map<string, ImplicitDep>} */
  const implicitByKey = new Map();
  /** @type {Set<string>} */
  const packages = new Set();
  /** @type {NonNullable<ScanResult['unitPrograms']>} */
  const unitPrograms = new Map();

  for (const unit of plan.units) {
    if (unit.files.length === 0) continue;
    const effectiveStrictNullChecks = unit.tsconfigPath === null || (unit.options.strictNullChecks ?? Boolean(unit.options.strict));
    const options = scanCompilerOptionsFor(ts, source, unit.options, unit.tsconfigPath !== null);
    const localHost = Object.assign(Object.create(ts.createCompilerHost(options, true)), {
      getCurrentDirectory: () => unit.configDir,
    });
    const extraUpstreamFiles = resolveScriptDeclaredUpstreamFiles(
      ts,
      localHost,
      options,
      unit.configDir,
      unit.declarationFiles,
      ambient.modules,
    );
    const rootNames = extraUpstreamFiles.length > 0 ? [...unit.files, ...extraUpstreamFiles] : unit.files;
    const { real, nullable, host } = createWorldPrograms(ts, rootNames, options, unit.configDir);
    unitPrograms.set(unit.tsconfigPath ?? '<default>', { program: real, host, options, effectiveStrictNullChecks });
    const unitDeclSet = new Set(unit.declarationFiles.map((f) => relPath(root, f)));
    const unitAmbient = {
      decls: ambient.decls.filter((d) => unitDeclSet.has(d.file)),
      modules: ambient.modules,
    };
    const r = analyzeUnit(ts, real, nullable, host, options, root, unit.files, unitAmbient);
    for (const m of r.imports) imports.add(m);
    for (const a of r.augmentations) augmentations.push(a);
    for (const a of r.anchoredAugmentations) {
      const fmk = `${a.file}\0${a.module}\0${a.interface}\0${a.member}`;
      anchoredFileMemberKeys.add(fmk);
      const key = `${fmk}\0${a.line}`;
      if (!anchoredAugSeen.has(key)) {
        anchoredAugSeen.add(key);
        anchoredAugmentations.push(a);
      }
    }
    for (const l of r.localOnlyAugmentations) {
      const key = `${l.module}\0${l.interface}\0${l.member}\0${l.file}`;
      if (!localOnlySeen.has(key)) {
        localOnlySeen.add(key);
        rawLocalOnlyAugmentations.push(l);
      }
    }
    for (const svc of r.injectedServices) injectedServices.add(svc);
    for (const prop of r.declaredContextProperties) declaredContextProperties.add(prop);
    for (const u of r.undeclaredContextProperties) {
      const key = `${u.name}\0${u.file}\0${u.line}`;
      if (!undeclaredSeen.has(key)) {
        undeclaredSeen.add(key);
        undeclaredContextProperties.push(u);
      }
    }
    for (const h of r.hooks) hooks.push(h);
    for (const c of r.contacts) contacts.push(c);
    /** @type {Map<string, number>} */
    const sameLineCounts = new Map();
    for (const imp of r.implicit) {
      const siteKey = `${imp.file}:${imp.line}\0${imp.kind}\0${imp.text}`;
      const occ = (sameLineCounts.get(siteKey) ?? 0) + 1;
      sameLineCounts.set(siteKey, occ);
      const key = `${siteKey}\0${occ}`;
      if (!implicitByKey.has(key)) implicitByKey.set(key, imp);
    }
    for (const pkg of r.packages) packages.add(pkg);
  }

  // 若独立 .d.ts 未出现在任何含源码编译单元（如纯 .d.ts 插件或独立 ambient），仍需收录其 ambient 隐含依赖
  for (const decl of ambient.decls) {
    const text = `declare module ${JSON.stringify(decl.module)}`;
    const key = `${decl.file}:${decl.line}\0ambient\0${text}\0${1}`;
    if (!implicitByKey.has(key)) {
      implicitByKey.set(key, {
        id: `${decl.file}#<top>:ambient:${text}`,
        kind: 'ambient',
        file: decl.file,
        line: decl.line,
        text,
      });
    }
  }

  // 多编译单元共享文件时各单元独立计数的 ~2 后缀可能错位或冲突；合并后按 (file, line, kind, base) 统一重编唯一 ID
  const siteImplicit = [...implicitByKey.values()].sort(
    (a, b) =>
      cmp(a.file, b.file) ||
      a.line - b.line ||
      cmp(a.kind, b.kind) ||
      cmp(a.id.replace(/~\d+$/, ''), b.id.replace(/~\d+$/, '')) ||
      cmp(a.text, b.text),
  );
  /** @type {Map<string, number>} */
  const mergedBaseCounts = new Map();
  /** @type {ImplicitDep[]} */
  const mergedImplicit = siteImplicit.map((imp) => {
    const base = imp.id.replace(/~\d+$/, '');
    const n = (mergedBaseCounts.get(base) ?? 0) + 1;
    mergedBaseCounts.set(base, n);
    return { ...imp, id: n === 1 ? base : `${base}~${n}` };
  });

  // Context 未声明属性按属性名归并为单条隐含依赖（零配置与默认 --check 仅提示，--check --implicit 纳入门禁）
  for (const imp of undeclaredContextImplicitDeps(undeclaredContextProperties)) {
    mergedImplicit.push(imp);
  }

  // 多编译单元共享同一声明文件时按「文件 + 成员」跨单元聚合：只要该文件在包含它的任一单元存在上游声明锚定，即不再归入仅本地声明；
  // 另一单元独立文件中的未锚定手抄声明不被遮蔽；剩余仅本地声明按是否出现在 inject 分流至 local-context-inject 或终端披露
  const aggregatedLocalOnly = rawLocalOnlyAugmentations.filter(
    (l) => !anchoredFileMemberKeys.has(`${l.file}\0${l.module}\0${l.interface}\0${l.member}`),
  );
  const { injectedContext: localOnlyInjectedContext, disclosed: localOnlyAugmentations } = partitionLocalOnlyAugmentations(
    aggregatedLocalOnly,
    injectedServices,
  );
  const undeclaredPropNames = new Set(undeclaredContextProperties.map((u) => u.name));
  for (const imp of localContextInjectImplicitDeps(localOnlyInjectedContext, undeclaredPropNames)) {
    mergedImplicit.push(imp);
  }

  return {
    root,
    packageName: manifestName(manifest),
    typescript: { version: ts.version, source, fallbackReason, pluginVersion },
    tsconfigs: plan.explicitTsconfigs,
    activeTsconfigs: plan.units.map((u) => u.tsconfigRel),
    imports: [...imports].sort(cmp),
    declarationFiles: plan.allDeclarationFiles.map((f) => relPath(root, f)),
    augmentations,
    anchoredAugmentations,
    localOnlyAugmentations,
    injectedServices: [...injectedServices].sort(cmp),
    declaredContextProperties: [...declaredContextProperties].sort(cmp),
    undeclaredContextProperties,
    hooks,
    contacts,
    implicit: mergedImplicit.sort((a, b) => cmp(a.id, b.id)),
    upstream: { packages: [...packages].sort(cmp) },
    seamTestFiles: collectSeamTestCandidateFiles(root),
    manifestUpstream: manifestUp,
    unitPrograms,
  };
}

/**
 * 扫描期编译选项：保留编译单元自身 tsconfig 配置，强制 noEmit / strictNullChecks / skipLibCheck。
 * @param {TS} ts
 * @param {'plugin' | 'tool'} tsSource
 * @param {import('typescript').CompilerOptions} base
 * @param {boolean} hasTsconfig
 * @returns {import('typescript').CompilerOptions}
 */
function scanCompilerOptionsFor(ts, tsSource, base, hasTsconfig) {
  /** @type {import('typescript').CompilerOptions} */
  const opts = hasTsconfig
    ? { ...base }
    : {
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
        strict: true,
      };
  opts.noEmit = true;
  opts.strictNullChecks = true;
  opts.skipLibCheck = true;
  const major = Number(ts.versionMajorMinor.split('.')[0]);
  if (tsSource === 'tool' && major >= 6 && opts.ignoreDeprecations === undefined) {
    opts.ignoreDeprecations = '6.0';
  }
  delete opts.composite;
  delete opts.incremental;
  delete opts.tsBuildInfoFile;
  delete opts.emitDeclarationOnly;
  delete opts.declaration;
  delete opts.declarationMap;
  delete opts.declarationDir;
  delete opts.outDir;
  delete opts.outFile;
  delete opts.sourceMap;
  delete opts.inlineSourceMap;
  delete opts.inlineSources;
  delete opts.mapRoot;
  delete opts.sourceRoot;
  return opts;
}

/**
 * @param {TS} ts
 * @param {import('typescript').Program} real
 * @param {import('typescript').Program} nullable
 * @param {import('typescript').CompilerHost} host
 * @param {import('typescript').CompilerOptions} options
 * @param {string} root
 * @param {string[]} unitFiles
 * @param {{ decls: import('./sources.mjs').AmbientModuleDecl[], modules: Set<string> }} ambient
 */
function analyzeUnit(ts, real, nullable, host, options, root, unitFiles, ambient) {
  const nChecker = nullable.getTypeChecker();
  const SK = ts.SyntaxKind;

  /** @type {import('typescript').SourceFile[]} */
  const files = unitFiles.map((f) => {
    const sf = real.getSourceFile(f);
    if (!sf) throw new UnverifiedError(`源码未能载入编译单元 Program：${relPath(root, f)}`);
    return sf;
  });
  for (const sf of files) {
    const syn = real.getSyntacticDiagnostics(sf).filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (syn.length > 0) {
      const d = syn[0];
      const line = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      throw new UnverifiedError(`源码语法错误：${relPath(root, sf.fileName)}:${line}（TS${d.code}: ${msg}）`, {
        hint: '请先修复源码语法错误后再运行 scan / verify',
      });
    }
  }
  const codeFiles = files.filter((sf) => !isDeclarationFile(sf.fileName));

  const model = createPathModel({
    ts,
    program: real,
    host,
    options,
    files,
    ambientModules: ambient.modules,
  });
  const {
    checker,
    imports,
    contextType,
    nameType,
    isContext,
    hookInfo,
    pathOf,
    bindingPath,
    hasNullish,
    isAnyOrUnknown,
    isErrorType,
    literalValue,
    literalOf,
    isConstDecl,
    inOptionalChain,
    rootDeclarationOf,
    sourcePropertyTypeOfBinding,
    createNonNullConsumer,
    isCandidate,
    isHookCallee,
    isExtendedByParent,
    EQUALITY,
  } = model;

  /** @param {import('typescript').Node} node N 世界读取位置类型是否含 null 或 undefined（未经完整空值守卫） */
  const unguardedInN = (node) => {
    const t = nChecker.getTypeAtLocation(node);
    if (isAnyOrUnknown(t)) return false;
    return hasNullish(t);
  };
  const { consumptionNeedsNonNull, aliasNeedsNonNull } = createNonNullConsumer(unguardedInN);

  /**
   * 属性读取是否需要 nonNull 参照基线标记。
   * @param {import('typescript').PropertyAccessExpression | import('typescript').ElementAccessExpression} node
   */
  function readNeedsNonNull(node) {
    if (inOptionalChain(node)) return false;
    const nameNode = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
    const sym = checker.getSymbolAtLocation(nameNode);
    if (!sym) return false;
    const pd = checker.getTypeOfSymbol(sym);
    if (hasNullish(pd) || isAnyOrUnknown(pd)) return false;
    return consumptionNeedsNonNull(node, new Set());
  }

  /** @param {import('typescript').BindingElement} be */
  function bindingNeedsNonNull(be) {
    if (be.initializer || !ts.isObjectBindingPattern(be.parent)) return false;
    const pd = sourcePropertyTypeOfBinding(be);
    if (!pd || hasNullish(pd) || isAnyOrUnknown(pd)) return false;
    if (!ts.isIdentifier(be.name)) return true;
    const owner = rootDeclarationOf(be);
    if (owner && ts.isVariableDeclaration(owner) && owner.type) {
      const annotated = checker.getTypeAtLocation(be.name);
      return !hasNullish(annotated) && !isAnyOrUnknown(annotated);
    }
    if (!unguardedInN(be.name)) return false;
    if (owner && ts.isVariableDeclaration(owner) && !isConstDecl(owner)) return true;
    return aliasNeedsNonNull(be.name, new Set());
  }

  // ---------- 遍历与记录 ----------

  /** @type {Contact[]} */
  const rawContacts = [];
  /** @type {HookSite[]} */
  const hooks = [];
  /** @type {Set<string>} */
  const injected = new Set();
  /** @type {Augmentation[]} */
  const augmentations = [];

  /** @param {import('typescript').Node} node */
  const lineOf = (node) => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
  /** @param {import('typescript').Node} node */
  const fileOf = (node) => relPath(root, node.getSourceFile().fileName);

  /**
   * @param {import('./path-model.mjs').PathResult} r
   * @param {boolean} nonNull
   * @param {import('typescript').Node} site
   */
  function record(r, nonNull, site) {
    if (r.steps.length === 0) return;
    rawContacts.push({ anchor: r.anchor, steps: r.steps, nonNull, file: fileOf(site), line: lineOf(site) });
  }

  /**
   * @param {import('typescript').Expression} subject 形如 X.p
   * @param {string | number | boolean} value
   * @param {import('typescript').Node} site
   */
  function recordDiscriminant(subject, value, site) {
    const x = ts.isParenthesizedExpression(subject) ? subject.expression : subject;
    if (!ts.isPropertyAccessExpression(x) || !ts.isIdentifier(x.name)) return;
    if (!isSafeLiteral(value) || !isSafeName(x.name.text)) return;
    const sym = checker.getSymbolAtLocation(x.name);
    if (!sym) return;
    const pt = checker.getTypeOfSymbol(sym);
    if (!pt.isUnion() || !pt.types.some((m) => literalValue(m) !== undefined)) return;
    const q = pathOf(x.expression);
    if (!q || q.final) return;
    /** @type {Step[]} */
    const steps = [...q.steps, { narrow: { discriminant: { prop: x.name.text, values: [value] } } }];
    rawContacts.push({ anchor: q.anchor, steps, nonNull: false, file: fileOf(site), line: lineOf(site) });
  }

  /** @param {import('typescript').Expression | undefined} init */
  function addInjectNames(init) {
    if (!init) return;
    let e = init;
    while (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isArrayLiteralExpression(e)) {
      for (const el of e.elements) if (ts.isStringLiteralLike(el) && isSafeName(el.text)) injected.add(el.text);
    } else if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) {
        const n = p.name;
        if (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && isSafeName(n.text)) injected.add(n.text);
      }
    }
  }

  /** @param {import('typescript').Node} node */
  const hasExport = (node) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === SK.ExportKeyword);
  /** @param {import('typescript').Node} node */
  const hasStatic = (node) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === SK.StaticKeyword);

  /** @param {import('typescript').SourceFile} sf */
  function collectAugmentations(sf) {
    for (const stmt of sf.statements) {
      if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
      const moduleName = stmt.name.text;
      if (!MODULE_RE.test(moduleName) || ambient.modules.has(moduleName) || !stmt.body || !ts.isModuleBlock(stmt.body)) continue;
      for (const decl of stmt.body.statements) {
        if (!ts.isInterfaceDeclaration(decl) || !IDENT_RE.test(decl.name.text)) continue;
        /** @type {AugmentationMember[]} */
        const list = [];
        for (const m of decl.members) {
          const n = m.name;
          if (!n || !(ts.isIdentifier(n) || ts.isStringLiteralLike(n)) || !isSafeName(n.text)) continue;
          if (ts.isPropertySignature(m)) {
            list.push(m.questionToken ? { kind: 'property', name: n.text, optional: true } : { kind: 'property', name: n.text });
          } else if (ts.isMethodSignature(m)) {
            list.push({ kind: 'method', name: n.text });
          }
        }
        augmentations.push({ module: moduleName, interface: decl.name.text, members: list, file: relPath(root, sf.fileName) });
      }
    }
  }

  /** @param {import('typescript').Node} node */
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const hook = hookInfo(node);
      if (hook) {
        hooks.push({ event: hook.event, declared: hook.declared, file: fileOf(node), line: lineOf(node) });
      }
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'inject' && isContext(checker.getTypeAtLocation(callee.expression))) {
        addInjectNames(node.arguments[0]);
      }
    }
    if (ts.isVariableStatement(node) && hasExport(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === 'inject') addInjectNames(d.initializer);
      }
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals && ts.isObjectLiteralExpression(node.expression)) {
      for (const p of node.expression.properties) {
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'inject') addInjectNames(p.initializer);
      }
    }
    if (ts.isPropertyDeclaration(node) && hasStatic(node) && ts.isIdentifier(node.name) && node.name.text === 'inject') {
      addInjectNames(node.initializer);
    }

    if (isCandidate(node) && !isHookCallee(node)) {
      const r = pathOf(node);
      if (r) {
        let idx = r.steps.length - 1;
        while (idx >= 0 && typeof r.steps[idx] === 'object' && 'narrow' in /** @type {object} */ (r.steps[idx])) idx--;
        const lastNonNarrow = idx >= 0 ? r.steps[idx] : undefined;
        const isRead =
          typeof lastNonNarrow === 'string' &&
          (ts.isPropertyAccessExpression(node) || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)));
        const nonNull = isRead
          ? readNeedsNonNull(/** @type {import('typescript').PropertyAccessExpression | import('typescript').ElementAccessExpression} */ (node))
          : false;
        if (!isExtendedByParent(node) || nonNull) {
          record(r, nonNull, node);
        }
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const r = bindingPath(node);
      if (r) record(r, bindingNeedsNonNull(node), node);
    }
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      const lv = literalOf(node.right);
      const rv = literalOf(node.left);
      if (lv !== undefined) recordDiscriminant(node.left, lv, node);
      else if (rv !== undefined) recordDiscriminant(node.right, rv, node);
    }
    if (ts.isSwitchStatement(node)) {
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const v = literalOf(clause.expression);
        if (v !== undefined) recordDiscriminant(node.expression, v, clause);
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const sf of codeFiles) {
    collectAugmentations(sf);
    visit(sf);
  }

  // Context 属性归属：已声明保留进基线，未声明属性移出 fieldPaths
  /** @type {Set<string>} */
  const declaredProps = new Set();
  /** @type {PropertySite[]} */
  const undeclared = [];
  /** @type {Contact[]} */
  const contacts = [];
  for (const c of rawContacts) {
    const first = c.steps[0];
    if (c.anchor.kind === 'type' && c.anchor.module === CORDIS && c.anchor.name === 'Context' && typeof first === 'string') {
      if (contextType && checker.getPropertyOfType(contextType, first)) declaredProps.add(first);
      else {
        if (!undeclared.some((u) => u.name === first && u.file === c.file && u.line === c.line)) undeclared.push({ name: first, file: c.file, line: c.line });
        continue;
      }
    }
    contacts.push(c);
  }

  const implicit = detectImplicit({
    ts,
    checker,
    files: codeFiles,
    root,
    pathOf,
    nameType,
    hookInfo,
    isErrorType,
    ambientDeclarations: ambient.decls,
  });

  /** @type {Set<string>} */
  const packages = new Set();
  for (const m of imports) {
    const p = packageOfModule(m);
    if (p) packages.add(p);
  }
  for (const c of contacts) {
    if (c.anchor.kind === 'type') {
      const p = packageOfModule(c.anchor.module);
      if (p) packages.add(p);
    } else packages.add(CORDIS);
  }
  for (const a of augmentations) {
    const p = packageOfModule(a.module);
    if (p) packages.add(p);
  }
  if (hooks.length > 0 || declaredProps.size > 0 || undeclared.length > 0) packages.add(CORDIS);

  const augMembers = model.collectAugmentationMembers(root);
  for (const a of [...augMembers.anchored, ...augMembers.localOnly]) {
    const p = packageOfModule(a.module);
    if (p) packages.add(p);
  }
  for (const mod of collectDeclaredUpstreamModules(ts, unitFiles, ambient.modules)) {
    const p = packageOfModule(mod);
    if (p) packages.add(p);
  }

  return {
    imports,
    augmentations,
    anchoredAugmentations: augMembers.anchored,
    localOnlyAugmentations: augMembers.localOnly,
    injectedServices: [...injected].sort(cmp),
    declaredContextProperties: [...declaredProps].sort(cmp),
    undeclaredContextProperties: undeclared,
    hooks,
    contacts,
    implicit,
    packages: [...packages].sort(cmp),
  };
}
