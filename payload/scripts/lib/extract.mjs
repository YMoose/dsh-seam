// 耦合面提取：AST 遍历 + TypeChecker，在 P / N 两个世界中提取 tsc 编译层静态耦合面与隐含依赖。

import { UnverifiedError } from './errors.mjs';
import { findLocalUpstreamDir } from './locate.mjs';
import { upstreamDependencies, manifestName } from './package-json.mjs';
import { collectLocalAmbientModules, collectSources, collectTestPackages, isDeclarationFile, packageOfModule, relPath } from './sources.mjs';
import { loadTypeScript } from './ts-loader.mjs';
import { ANY, IDENT_RE, MODULE_RE, NAME_RE, createTypeRefConverter, isSafeLiteral, isSafeName } from './typeref.mjs';
import { createWorldPrograms } from './worlds.mjs';
import { detectImplicit } from './implicit.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./typeref.mjs').TypeRef} TypeRef */
/**
 * @typedef {{ kind: 'type', module: string, name: string, args?: TypeRef[] } | { kind: 'event', event: string, param: number }} Anchor
 * @typedef {{ nonNull: 'null' | 'undefined' | 'both' } | { truthy: true } | { discriminant: { prop: string, values: (string | number | boolean)[] } } | { typeof: string[] }} Narrow
 * @typedef {string | { call: TypeRef[] } | { await: true } | { iter: true } | { index: 'number' | 'string' } | { narrow: Narrow }} Step
 * @typedef {{ anchor: Anchor, steps: Step[], final: boolean, from?: import('typescript').Node }} PathResult
 * @typedef {{ anchor: Anchor, steps: Step[], nonNull: boolean, file: string, line: number }} Contact
 * @typedef {{ id: string, kind: string, file: string, line: number, text: string }} ImplicitDep
 * @typedef {{ kind: 'property' | 'method', name: string, optional?: true, type: TypeRef }} AugmentationMember
 * @typedef {{ module: string, interface: string, members: AugmentationMember[], file: string }} Augmentation
 * @typedef {{ event: string, params: (TypeRef | null)[], declared: boolean, file: string, line: number }} HookSite
 * @typedef {{ name: string, file: string, line: number }} PropertySite
 *
 * @typedef {object} ScanResult
 * @property {string} root
 * @property {string} packageName
 * @property {{ version: string, source: 'plugin' | 'tool' }} typescript
 * @property {string[]} imports
 * @property {string[]} declarationFiles
 * @property {Augmentation[]} augmentations
 * @property {string[]} injectedServices
 * @property {string[]} declaredContextProperties
 * @property {PropertySite[]} undeclaredContextProperties
 * @property {HookSite[]} hooks
 * @property {Contact[]} contacts
 * @property {ImplicitDep[]} implicit
 * @property {{ packages: string[], testPackages: string[] }} upstream
 * @property {string[]} testFiles 绝对路径
 * @property {string[]} manifestUpstream package.json 中声明的 @deepseek-ai/* 依赖
 */

const CORDIS = '@deepseek-ai/cordis';
/** @type {Narrow} */
const NN_BOTH = { nonNull: 'both' };

/**
 * 扫描单个插件包。
 * @param {{ root: string, manifest: import('./package-json.mjs').Manifest }} target
 * @returns {ScanResult}
 */
export function scanPlugin(target) {
  const { root, manifest } = target;
  const { ts, source } = loadTypeScript(root);
  const sources = collectSources(ts, root);
  const manifestUp = [...upstreamDependencies(manifest).keys()].sort();
  const ambient = collectLocalAmbientModules(ts, root, sources.declarationFiles, manifest);
  const hasProdUpstreamImport = sources.production.some((f) => collectTestPackages(ts, [f], ambient.modules).length > 0);
  if ((manifestUp.length > 0 || hasProdUpstreamImport) && !findLocalUpstreamDir(root)) {
    throw new UnverifiedError('未找到本地 @deepseek-ai/* 依赖目录（node_modules/@deepseek-ai）', {
      hint: '请先在插件仓或工作区根目录安装依赖后再扫描',
    });
  }
  const options = compilerOptionsFor(ts, sources.options, sources.tsconfigPath !== null);
  const { real, nullable, host } = createWorldPrograms(ts, sources.production, options);
  const analyzer = createAnalyzer(ts, real, nullable, host, options, root, sources.production, ambient);
  const result = analyzer.run();
  return {
    root,
    packageName: manifestName(manifest),
    typescript: { version: ts.version, source },
    imports: result.imports,
    declarationFiles: sources.declarationFiles.map((f) => relPath(root, f)),
    augmentations: result.augmentations,
    injectedServices: result.injectedServices,
    declaredContextProperties: result.declaredContextProperties,
    undeclaredContextProperties: result.undeclaredContextProperties,
    hooks: result.hooks,
    contacts: result.contacts,
    implicit: result.implicit,
    upstream: { packages: result.packages, testPackages: collectTestPackages(ts, sources.testFiles) },
    testFiles: sources.testFiles,
    manifestUpstream: manifestUp,
  };
}

/**
 * 编译选项：插件 tsconfig 解析结果，强制 noEmit / strictNullChecks / skipLibCheck。
 * @param {TS} ts
 * @param {import('typescript').CompilerOptions} base
 * @param {boolean} hasTsconfig
 * @returns {import('typescript').CompilerOptions}
 */
function compilerOptionsFor(ts, base, hasTsconfig) {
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
  delete opts.composite;
  delete opts.incremental;
  delete opts.tsBuildInfoFile;
  delete opts.emitDeclarationOnly;
  delete opts.declaration;
  delete opts.declarationMap;
  return opts;
}

/**
 * @param {TS} ts
 * @param {import('typescript').Program} real
 * @param {import('typescript').Program} nullable
 * @param {import('typescript').CompilerHost} host
 * @param {import('typescript').CompilerOptions} options
 * @param {string} root
 * @param {string[]} productionFiles
 * @param {{ decls: import('./sources.mjs').AmbientModuleDecl[], modules: Set<string> }} ambient
 */
function createAnalyzer(ts, real, nullable, host, options, root, productionFiles, ambient) {
  const checker = real.getTypeChecker();
  const nChecker = nullable.getTypeChecker();
  const SK = ts.SyntaxKind;
  const TF = ts.TypeFlags;

  /** @type {import('typescript').SourceFile[]} */
  const files = productionFiles.map((f) => {
    const sf = real.getSourceFile(f);
    if (!sf) throw new UnverifiedError(`生产源码未能载入 Program：${f}`);
    return sf;
  });
  for (const sf of files) {
    const syn = real.getSyntacticDiagnostics(sf).filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (syn.length > 0) {
      const d = syn[0];
      const line = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      throw new UnverifiedError(`生产源码语法错误：${relPath(root, sf.fileName)}:${line}（TS${d.code}: ${msg}）`, {
        hint: '请先修复源码语法错误后再运行 scan / verify',
      });
    }
  }
  const codeFiles = files.filter((sf) => !isDeclarationFile(sf.fileName));

  // ---------- 模块解析与导出名映射 ----------

  /**
   * @param {string} spec
   * @param {import('typescript').SourceFile} from
   * @param {import('typescript').StringLiteralLike} [usage]
   */
  function moduleSymbolOf(spec, from, usage) {
    const mode = usage ? real.getModeForUsageLocation(from, usage) : ts.ModuleKind.ESNext;
    const resolved = ts.resolveModuleName(spec, from.fileName, options, host, undefined, undefined, mode).resolvedModule;
    if (!resolved) return undefined;
    const sf = real.getSourceFile(resolved.resolvedFileName);
    if (!sf) return undefined;
    return checker.getSymbolAtLocation(sf) ?? /** @type {{ symbol?: import('typescript').Symbol }} */ (/** @type {unknown} */ (sf)).symbol;
  }

  /** @type {Map<string, { from: import('typescript').SourceFile, usage: import('typescript').StringLiteralLike }>} */
  const importUsages = new Map();
  for (const sf of files) {
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      /** @type {import('typescript').Expression | undefined} */
      let spec;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) spec = node.moduleReference.expression;
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = /** @type {import('typescript').Expression} */ (node.argument.literal);
      else if (ts.isCallExpression(node) && node.expression.kind === SK.ImportKeyword) spec = node.arguments[0];
      if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('@deepseek-ai/') && MODULE_RE.test(spec.text)) {
        if (!ambient.modules.has(spec.text) && !importUsages.has(spec.text)) importUsages.set(spec.text, { from: sf, usage: spec });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const imports = [...importUsages.keys()].sort();

  /** @type {Map<import('typescript').Symbol, { module: string, name: string }>} */
  const exportMap = new Map();
  /** @param {string} moduleName @param {import('typescript').Symbol | undefined} moduleSym */
  const addModule = (moduleName, moduleSym) => {
    if (!moduleSym) return;
    for (const e of checker.getExportsOfModule(moduleSym)) {
      const s = e.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(e) : e;
      if (!exportMap.has(s) && IDENT_RE.test(e.name)) exportMap.set(s, { module: moduleName, name: e.name });
    }
  };
  const anchorFile = files[0];
  const cordisSym = !ambient.modules.has(CORDIS) && anchorFile ? moduleSymbolOf(CORDIS, anchorFile) : undefined;
  addModule(CORDIS, cordisSym);
  for (const name of imports) {
    const u = /** @type {{ from: import('typescript').SourceFile, usage: import('typescript').StringLiteralLike }} */ (importUsages.get(name));
    addModule(name, moduleSymbolOf(name, u.from, u.usage));
  }

  /** @param {string} name */
  const cordisDeclared = (name) => {
    if (!cordisSym) return undefined;
    const sym = checker.getExportsOfModule(cordisSym).find((e) => e.name === name);
    if (!sym) return undefined;
    const s = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
    return checker.getDeclaredTypeOfSymbol(s);
  };
  const contextType = cordisDeclared('Context');
  const eventsType = cordisDeclared('Events');

  /** @param {import('typescript').Symbol} sym */
  const lookup = (sym) => exportMap.get(sym) ?? (sym.flags & ts.SymbolFlags.Alias ? exportMap.get(checker.getAliasedSymbol(sym)) : undefined);

  /** @param {import('typescript').Type} t */
  const targetOf = (t) => {
    const ot = /** @type {import('typescript').ObjectType} */ (t);
    return t.flags & TF.Object && ot.objectFlags & ts.ObjectFlags.Reference ? /** @type {import('typescript').TypeReference} */ (t).target : t;
  };

  /** @type {import('./typeref.mjs').TypeNamer} */
  function nameType(type) {
    if (type.aliasSymbol) {
      const hit = lookup(type.aliasSymbol);
      if (hit) return { ...hit, args: [...(type.aliasTypeArguments ?? [])] };
    }
    const sym = type.getSymbol();
    if (!sym) return null;
    if (!(sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum))) return null;
    const hit = lookup(sym);
    if (!hit) return null;
    const declared = checker.getDeclaredTypeOfSymbol(sym);
    if (targetOf(type) !== targetOf(declared)) return null;
    const ot = /** @type {import('typescript').ObjectType} */ (type);
    if (type.flags & TF.Object && ot.objectFlags & ts.ObjectFlags.Reference) {
      const target = /** @type {import('typescript').InterfaceType} */ (targetOf(declared));
      const n = target.typeParameters?.length ?? 0;
      return { ...hit, args: checker.getTypeArguments(/** @type {import('typescript').TypeReference} */ (type)).slice(0, n) };
    }
    return { ...hit, args: [] };
  }

  const { toTypeRef } = createTypeRefConverter(ts, checker, nameType);

  /** @param {import('typescript').Type} type @returns {Anchor | null} */
  function anchorOfType(type) {
    const named = nameType(type);
    if (!named) return null;
    if (named.args.length === 0) return { kind: 'type', module: named.module, name: named.name };
    return { kind: 'type', module: named.module, name: named.name, args: named.args.map(toTypeRef) };
  }

  /** @param {import('typescript').Type} type */
  const isContext = (type) => {
    const n = nameType(type);
    return !!n && n.module === CORDIS && n.name === 'Context';
  };

  // ---------- 类型工具 ----------

  /** @param {import('typescript').Type} t */
  const members = (t) => (t.isUnion() ? t.types : [t]);
  /** @param {import('typescript').Type} t */
  const isNullish = (t) => !!(t.flags & (TF.Null | TF.Undefined | TF.Void));
  /** @param {import('typescript').Type} t */
  const isAnyOrUnknown = (t) => !!(t.flags & (TF.Any | TF.Unknown));
  /** @param {import('typescript').Type} t */
  const hasNullish = (t) => members(t).some(isNullish);
  /** @param {import('typescript').Type} t */
  const nullishKinds = (t) => {
    let n = false;
    let u = false;
    for (const m of members(t)) {
      if (m.flags & TF.Null) n = true;
      if (m.flags & (TF.Undefined | TF.Void)) u = true;
    }
    return { n, u };
  };
  /** @param {import('typescript').Type} t */
  const isFalsyLiteral = (t) => {
    if (t.flags & TF.BooleanLiteral) return /** @type {{ intrinsicName?: string }} */ (t).intrinsicName === 'false';
    if (t.flags & (TF.StringLiteral | TF.NumberLiteral)) {
      const v = /** @type {import('typescript').LiteralType} */ (t).value;
      return v === '' || v === 0;
    }
    if (t.flags & TF.BigIntLiteral) return /** @type {import('typescript').BigIntLiteralType} */ (t).value.base10Value === '0';
    return false;
  };
  /** @param {import('typescript').Type} t */
  const typeofName = (t) => {
    if (t.flags & TF.StringLike) return 'string';
    if (t.flags & TF.NumberLike) return 'number';
    if (t.flags & TF.BooleanLike) return 'boolean';
    if (t.flags & TF.BigIntLike) return 'bigint';
    if (t.flags & TF.ESSymbolLike) return 'symbol';
    if (t.flags & (TF.Undefined | TF.Void)) return 'undefined';
    return null;
  };
  /** @param {import('typescript').Type} t @returns {string | number | boolean | undefined} */
  const literalValue = (t) => {
    if (t.flags & TF.BooleanLiteral) return /** @type {{ intrinsicName?: string }} */ (t).intrinsicName === 'true';
    if (t.flags & (TF.StringLiteral | TF.NumberLiteral)) {
      const v = /** @type {import('typescript').LiteralType} */ (t).value;
      return typeof v === 'string' || typeof v === 'number' ? v : undefined;
    }
    return undefined;
  };
  /** @param {import('typescript').Type} t */
  const isErrorType = (t) => !!(t.flags & TF.Any) && /** @type {{ intrinsicName?: string }} */ (t).intrinsicName === 'error';

  // ---------- 收窄分类 ----------

  /**
   * @param {import('typescript').Type[]} declaredMembers
   * @param {import('typescript').Type[]} remaining
   * @returns {Narrow | null}
   */
  function findDiscriminant(declaredMembers, remaining) {
    const removed = declaredMembers.filter((m) => !remaining.includes(m));
    if (removed.length === 0 || remaining.length === 0) return null;
    const candidates = checker
      .getPropertiesOfType(remaining[0])
      .map((p) => p.name)
      .filter((n) => isSafeName(n))
      .sort();
    for (const prop of candidates) {
      /** @param {import('typescript').Type[]} list */
      const valuesOf = (list) => {
        /** @type {(string | number | boolean)[]} */
        const out = [];
        for (const m of list) {
          const propSym = checker.getPropertyOfType(m, prop);
          if (!propSym) return null;
          const pt = checker.getTypeOfSymbol(propSym);
          const lits = members(pt).filter((x) => !isNullish(x));
          if (lits.length === 0) return null;
          for (const l of lits) {
            const v = literalValue(l);
            if (v === undefined || !isSafeLiteral(v)) return null;
            out.push(v);
          }
        }
        return out;
      };
      const keep = valuesOf(remaining);
      const drop = valuesOf(removed);
      if (!keep || !drop) continue;
      if (keep.some((v) => drop.includes(v))) continue;
      const values = [...new Set(keep)].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
      return { discriminant: { prop, values } };
    }
    return null;
  }

  /**
   * 对比声明类型与收窄后类型，返回需要等强重放的 narrow 步骤；无法等强重放返回 'truncate'。
   * 空值部分优先采用 N 世界的结论（能区分 null / undefined 守卫）。
   * @param {import('typescript').Node} node
   * @param {import('typescript').Type} pd
   * @param {import('typescript').Type} pn
   * @returns {Step[] | 'truncate'}
   */
  function guardSteps(node, pd, pn) {
    let removedNull = false;
    let removedUndef = false;
    /** @type {Narrow | null} */
    let rest = null;
    if (pd !== pn) {
      const D = members(pd);
      const N = members(pn);
      const added = N.filter((m) => !D.includes(m));
      if (added.length > 0) {
        if (isAnyOrUnknown(pd) && N.every((m) => typeofName(m) !== null)) {
          rest = { typeof: [...new Set(N.map((m) => /** @type {string} */ (typeofName(m))))].sort() };
        } else return 'truncate';
      } else {
        const removed = D.filter((m) => !N.includes(m));
        const nonNullish = removed.filter((m) => !isNullish(m));
        for (const m of removed) {
          if (m.flags & TF.Null) removedNull = true;
          if (m.flags & (TF.Undefined | TF.Void)) removedUndef = true;
        }
        if (nonNullish.length > 0) {
          if (nonNullish.every(isFalsyLiteral)) {
            return [{ narrow: { truthy: true } }];
          }
          const disc = findDiscriminant(D.filter((m) => !isNullish(m)), N.filter((m) => !isNullish(m)));
          if (disc) rest = disc;
          else if (N.every((m) => typeofName(m) !== null)) rest = { typeof: [...new Set(N.map((m) => /** @type {string} */ (typeofName(m))))].sort() };
          else return 'truncate';
        }
      }
    }
    const nd = declaredType(nChecker, node);
    if (nd) {
      const nn = nChecker.getTypeAtLocation(node);
      const before = nullishKinds(nd);
      const after = nullishKinds(nn);
      if (before.n && !after.n) removedNull = true;
      if (before.u && !after.u) removedUndef = true;
    }
    /** @type {Step[]} */
    const steps = [];
    if (removedNull || removedUndef) steps.push({ narrow: { nonNull: removedNull && removedUndef ? 'both' : removedNull ? 'null' : 'undefined' } });
    if (rest) steps.push({ narrow: rest });
    return steps;
  }

  /**
   * 引用的声明类型（未经控制流收窄）。
   * @param {import('typescript').TypeChecker} ck
   * @param {import('typescript').Node} node
   */
  function declaredType(ck, node) {
    /** @type {import('typescript').Symbol | undefined} */
    let sym;
    if (ts.isIdentifier(node)) sym = ck.getSymbolAtLocation(node);
    else if (ts.isPropertyAccessExpression(node)) sym = ck.getSymbolAtLocation(node.name);
    else if (ts.isElementAccessExpression(node)) sym = ck.getSymbolAtLocation(node.argumentExpression);
    if (!sym) return undefined;
    if (sym.flags & ts.SymbolFlags.Alias) sym = ck.getAliasedSymbol(sym);
    if (!(sym.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.Property | ts.SymbolFlags.Accessor))) return undefined;
    return ck.getTypeOfSymbol(sym);
  }

  // ---------- 事件 hook ----------

  /**
   * @param {import('typescript').CallExpression} call
   * @returns {{ event: string, method: string, declared: boolean } | null}
   */
  function hookInfo(call) {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return null;
    const method = callee.name.text;
    if (method !== 'on' && method !== 'once') return null;
    const first = call.arguments[0];
    if (!first || !ts.isStringLiteralLike(first)) return null;
    if (!isContext(checker.getTypeAtLocation(callee.expression))) return null;
    const event = first.text;
    if (!NAME_RE.test(event)) return null;
    const declared = !!eventsType && !!checker.getPropertyOfType(eventsType, event);
    return { event, method, declared };
  }

  /** @param {import('typescript').ParameterDeclaration} param @returns {Anchor | null} */
  function listenerAnchor(param) {
    if (param.dotDotDotToken) return null;
    const fn = param.parent;
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
    const call = fn.parent;
    if (!call || !ts.isCallExpression(call) || call.arguments[1] !== fn) return null;
    const hook = hookInfo(call);
    if (!hook || !hook.declared) return null;
    return { kind: 'event', event: hook.event, param: fn.parameters.indexOf(param) };
  }

  // ---------- 路径求取 ----------

  /** @type {Map<import('typescript').Node, PathResult | null>} */
  const memo = new Map();
  /** @type {Set<import('typescript').Node>} */
  const visiting = new Set();

  /** @param {import('typescript').Node} node */
  const isReference = (node) =>
    ts.isIdentifier(node) ||
    ts.isPropertyAccessExpression(node) ||
    (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression));

  /** @param {import('typescript').Node} node @returns {PathResult | null} */
  function pathOf(node) {
    if (memo.has(node)) return /** @type {PathResult | null} */ (memo.get(node));
    if (visiting.has(node)) return null;
    visiting.add(node);
    let r = null;
    try {
      r = computePath(node);
    } finally {
      visiting.delete(node);
    }
    memo.set(node, r);
    return r;
  }

  /** @param {import('typescript').Node} node @returns {PathResult | null} */
  function computePath(node) {
    if (ts.isParenthesizedExpression(node)) {
      const inner = pathOf(node.expression);
      return inner && { ...inner, from: node.expression };
    }
    if (!ts.isExpression(node)) return null;
    const pn = checker.getTypeAtLocation(node);
    const struct = structural(node);
    if (!isReference(node)) {
      if (struct) return struct;
      const direct = anchorOfType(pn);
      return direct ? { anchor: direct, steps: [], final: false } : null;
    }
    const pd = declaredType(checker, node) ?? pn;
    /** @type {PathResult | null} */
    let base = struct;
    if (!base) {
      const declaredAnchor = pd !== pn ? anchorOfType(pd) : null;
      if (declaredAnchor) base = { anchor: declaredAnchor, steps: [], final: false };
      else {
        const direct = anchorOfType(pn);
        return direct ? { anchor: direct, steps: [], final: false } : null;
      }
    }
    if (base.final) return base;
    const guard = guardSteps(node, pd, pn);
    if (guard === 'truncate') return { ...base, final: true };
    return guard.length > 0 ? { ...base, steps: [...base.steps, ...guard] } : base;
  }

  /**
   * @param {PathResult | null} q
   * @param {Step[]} extra
   * @param {import('typescript').Node} from
   * @returns {PathResult | null}
   */
  const extend = (q, extra, from) => (q && !q.final ? { anchor: q.anchor, steps: [...q.steps, ...extra], final: false, from } : null);

  /** @param {import('typescript').Node} node @returns {PathResult | null} */
  function structural(node) {
    if (ts.isPropertyAccessExpression(node)) {
      if (!ts.isIdentifier(node.name)) return null;
      return extend(pathOf(node.expression), [...(node.questionDotToken ? [{ narrow: NN_BOTH }] : []), node.name.text], node.expression);
    }
    if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      /** @type {Step} */
      let step;
      if (ts.isStringLiteralLike(arg)) {
        if (!isSafeName(arg.text)) return null;
        step = arg.text;
      } else {
        const at = checker.getTypeAtLocation(arg);
        if (at.flags & TF.NumberLike) step = { index: 'number' };
        else if (at.flags & TF.StringLike) step = { index: 'string' };
        else return null;
      }
      return extend(pathOf(node.expression), [...(node.questionDotToken ? [{ narrow: NN_BOTH }] : []), step], node.expression);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === SK.ImportKeyword || node.expression.kind === SK.SuperKeyword) return null;
      if (hookInfo(node)) return null;
      return extend(pathOf(node.expression), [...(node.questionDotToken ? [{ narrow: NN_BOTH }] : []), { call: node.arguments.map(argTypeRef) }], node.expression);
    }
    if (ts.isAwaitExpression(node)) return extend(pathOf(node.expression), [{ await: true }], node.expression);
    if (ts.isNonNullExpression(node)) return extend(pathOf(node.expression), [{ narrow: NN_BOTH }], node.expression);
    if (ts.isIdentifier(node)) return identifierRoot(node);
    return null;
  }

  /** @param {import('typescript').Expression} arg @returns {TypeRef} */
  function argTypeRef(arg) {
    if (ts.isSpreadElement(arg)) return ANY;
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      if (arg.parameters.some((p) => p.dotDotDotToken)) return ANY;
      const p = arg.parameters.map((param) => (param.type ? toTypeRef(checker.getTypeFromTypeNode(param.type)) : ANY));
      return { k: 'fn', n: p.length, p, r: ANY };
    }
    return toTypeRef(checker.getTypeAtLocation(arg));
  }

  /** @param {import('typescript').VariableDeclaration} decl */
  const isConstDecl = (decl) => ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0;

  /** @param {import('typescript').Type} t */
  const isArrayOrTuple = (t) => {
    const nonNull = checker.getNonNullableType(t);
    const c = /** @type {{ isArrayType?: (x: import('typescript').Type) => boolean, isTupleType?: (x: import('typescript').Type) => boolean }} */ (/** @type {unknown} */ (checker));
    if (typeof c.isArrayType === 'function' && c.isArrayType(nonNull)) return true;
    if (typeof c.isTupleType === 'function' && c.isTupleType(nonNull)) return true;
    const name = nonNull.getSymbol()?.name;
    return name === 'Array' || name === 'ReadonlyArray';
  };

  /**
   * 解析 `for (const x of expr)` 的数组/元组迭代源路径（含 `expr ?? []` 兜底形式）。
   * @param {import('typescript').ForOfStatement} stmt
   * @returns {PathResult | null}
   */
  function forOfElementPath(stmt) {
    if (stmt.awaitModifier) return null;
    let iterable = stmt.expression;
    while (ts.isParenthesizedExpression(iterable)) iterable = iterable.expression;
    let needsNonNull = false;
    if (
      ts.isBinaryExpression(iterable) &&
      (iterable.operatorToken.kind === SK.QuestionQuestionToken || iterable.operatorToken.kind === SK.BarBarToken) &&
      ts.isArrayLiteralExpression(iterable.right) &&
      iterable.right.elements.length === 0
    ) {
      iterable = iterable.left;
      needsNonNull = true;
    }
    const q = pathOf(iterable);
    if (!q || q.final) return null;
    if (!isArrayOrTuple(checker.getTypeAtLocation(iterable))) return null;
    /** @type {Step[]} */
    const extra = [...(needsNonNull ? [{ narrow: NN_BOTH }] : []), { iter: true }];
    return extend(q, extra, stmt.expression);
  }

  /** @param {import('typescript').Identifier} id @returns {PathResult | null} */
  function identifierRoot(id) {
    const sym = checker.getSymbolAtLocation(id);
    if (!sym) return null;
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    if (!decl) return null;
    if (ts.isParameter(decl) && ts.isIdentifier(decl.name)) {
      const ev = listenerAnchor(decl);
      return ev ? { anchor: ev, steps: [], final: false } : null;
    }
    if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && !decl.type && isConstDecl(decl)) {
      if (decl.initializer) {
        const q = pathOf(decl.initializer);
        return q && { anchor: q.anchor, steps: q.steps, final: q.final };
      }
      if (ts.isVariableDeclarationList(decl.parent) && ts.isForOfStatement(decl.parent.parent)) {
        const q = forOfElementPath(decl.parent.parent);
        return q && { anchor: q.anchor, steps: q.steps, final: q.final };
      }
    }
    if (ts.isBindingElement(decl)) return bindingPath(decl);
    return null;
  }

  /** @param {import('typescript').BindingElement} be @returns {PathResult | null} */
  function bindingPath(be) {
    if (memo.has(be)) return /** @type {PathResult | null} */ (memo.get(be));
    if (visiting.has(be)) return null;
    visiting.add(be);
    let r = null;
    try {
      r = computeBindingPath(be);
    } finally {
      visiting.delete(be);
    }
    memo.set(be, r);
    return r;
  }

  /** @param {import('typescript').BindingElement} be @returns {PathResult | null} */
  function computeBindingPath(be) {
    if (be.dotDotDotToken) return null;
    const pattern = be.parent;
    /** @type {Step} */
    let step;
    if (ts.isObjectBindingPattern(pattern)) {
      const key = be.propertyName ?? be.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) step = key.text;
      else return null;
      if (!isSafeName(/** @type {string} */ (step))) return null;
    } else step = { index: 'number' };
    const src = patternSource(pattern);
    const extra = /** @type {Step[]} */ ([step]);
    if (be.initializer) extra.push({ narrow: { nonNull: 'undefined' } });
    return extend(src, extra, pattern);
  }

  /** @param {import('typescript').BindingPattern} pattern @returns {PathResult | null} */
  function patternSource(pattern) {
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner)) {
      if (!isConstDecl(owner)) return null;
      if (owner.initializer) return pathOf(owner.initializer);
      if (ts.isVariableDeclarationList(owner.parent) && ts.isForOfStatement(owner.parent.parent)) {
        return forOfElementPath(owner.parent.parent);
      }
      return null;
    }
    if (ts.isParameter(owner)) {
      const direct = anchorOfType(checker.getTypeAtLocation(owner));
      if (direct) return { anchor: direct, steps: [], final: false };
      const ev = listenerAnchor(owner);
      return ev ? { anchor: ev, steps: [], final: false } : null;
    }
    if (ts.isBindingElement(owner)) return bindingPath(owner);
    return null;
  }

  // ---------- 空值宽容位置与别名追踪 ----------

  /** @param {import('typescript').Node} e */
  const climbParens = (e) => {
    let cur = e;
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    return cur;
  };

  const LOGICAL = new Set([
    SK.QuestionQuestionToken, SK.BarBarToken, SK.AmpersandAmpersandToken,
    SK.QuestionQuestionEqualsToken, SK.BarBarEqualsToken, SK.AmpersandAmpersandEqualsToken,
  ]);
  const EQUALITY = new Set([SK.EqualsEqualsEqualsToken, SK.ExclamationEqualsEqualsToken, SK.EqualsEqualsToken, SK.ExclamationEqualsToken]);

  /** @param {import('typescript').Node} e 已越过括号的表达式 @returns {boolean} */
  function isTolerantPosition(e) {
    const p = e.parent;
    if (!p) return false;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) return !!p.questionDotToken;
    if (ts.isCallExpression(p) && p.expression === e) return !!p.questionDotToken;
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'Boolean' && p.arguments.length === 1) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (LOGICAL.has(op)) return p.left === e ? true : op === SK.QuestionQuestionEqualsToken || op === SK.BarBarEqualsToken || op === SK.AmpersandAmpersandEqualsToken ? false : isTolerantPosition(climbParens(p));
      if (EQUALITY.has(op)) return true;
      if (op === SK.InstanceOfKeyword && p.left === e) return true;
      if (op === SK.EqualsToken && p.left === e) return true;
      return false;
    }
    if (ts.isPrefixUnaryExpression(p) && p.operator === SK.ExclamationToken) return true;
    if (ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isDeleteExpression(p) || ts.isNonNullExpression(p)) return true;
    if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === e) return true;
    if (ts.isForStatement(p) && p.condition === e) return true;
    if (ts.isConditionalExpression(p) && p.condition === e) return true;
    if (ts.isExpressionStatement(p)) return true;
    return false;
  }

  /** @param {import('typescript').Node} node */
  const containingFunction = (node) => {
    let cur = node.parent;
    while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) cur = cur.parent;
    return cur;
  };

  /** @type {Map<import('typescript').SourceFile, Map<import('typescript').Symbol, import('typescript').Identifier[]>>} */
  const refIndex = new Map();
  /** @param {import('typescript').SourceFile} sf */
  function referencesIn(sf) {
    let idx = refIndex.get(sf);
    if (idx) return idx;
    const map = new Map();
    /** @param {import('typescript').Node} n */
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const s = checker.getSymbolAtLocation(n);
        if (s) {
          const list = map.get(s) ?? [];
          list.push(n);
          map.set(s, list);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    refIndex.set(sf, map);
    return map;
  }

  /** @param {import('typescript').TypeNode} typeNode */
  const annotationNullable = (typeNode) => {
    const t = checker.getTypeFromTypeNode(typeNode);
    return hasNullish(t) || isAnyOrUnknown(t);
  };

  /** @param {import('typescript').Node} node N 世界读取位置类型是否含 undefined（未经空值守卫） */
  const unguardedInN = (node) => {
    const t = nChecker.getTypeAtLocation(node);
    if (isAnyOrUnknown(t)) return false;
    return nullishKinds(t).u;
  };

  /**
   * 读取结果的最终消费点是否要求非空。
   * @param {import('typescript').Node} expr
   * @param {Set<import('typescript').Symbol>} visited
   * @returns {boolean}
   */
  function consumptionNeedsNonNull(expr, visited) {
    if (!unguardedInN(expr)) return false;
    const e = climbParens(expr);
    const parent = e.parent;
    if (parent && ts.isVariableDeclaration(parent) && parent.initializer === e) {
      if (parent.type) return !annotationNullable(parent.type);
      if (!isConstDecl(parent)) return true;
      if (ts.isIdentifier(parent.name)) return aliasNeedsNonNull(parent.name, visited);
      return true;
    }
    return !isTolerantPosition(e);
  }

  /**
   * @param {import('typescript').Identifier} name 绑定名
   * @param {Set<import('typescript').Symbol>} visited
   */
  function aliasNeedsNonNull(name, visited) {
    const sym = checker.getSymbolAtLocation(name);
    if (!sym || visited.has(sym)) return false;
    visited.add(sym);
    const fn = containingFunction(name);
    const refs = referencesIn(name.getSourceFile()).get(sym) ?? [];
    for (const ref of refs) {
      if (ref === name) continue;
      if (containingFunction(ref) !== fn) return true;
      if (consumptionNeedsNonNull(ref, visited)) return true;
    }
    return false;
  }

  /** @param {import('typescript').Node} node */
  const inOptionalChain = (node) => (node.flags & ts.NodeFlags.OptionalChain) !== 0;

  /**
   * 属性读取 contact 是否需要 nonNull 标记。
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
    const key = be.propertyName ?? be.name;
    if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return false;
    const srcType = checker.getTypeAtLocation(be.parent);
    const prop = checker.getPropertyOfType(srcType, key.text);
    if (!prop) return false;
    const pd = checker.getTypeOfSymbol(prop);
    if (hasNullish(pd) || isAnyOrUnknown(pd)) return false;
    if (!ts.isIdentifier(be.name)) return true; // 嵌套解构：读取其成员，空值即抛错
    const owner = rootDeclarationOf(be);
    if (owner && ts.isVariableDeclaration(owner) && owner.type) {
      const annotated = checker.getTypeAtLocation(be.name);
      return !hasNullish(annotated) && !isAnyOrUnknown(annotated);
    }
    if (!unguardedInN(be.name)) return false;
    if (owner && ts.isVariableDeclaration(owner) && !isConstDecl(owner)) return true;
    return aliasNeedsNonNull(be.name, new Set());
  }

  /** @param {import('typescript').BindingElement} be */
  const rootDeclarationOf = (be) => {
    /** @type {import('typescript').Node} */
    let cur = be;
    while (ts.isBindingElement(cur) || ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur)) cur = cur.parent;
    return cur;
  };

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

  /** @param {import('typescript').Node} node */
  const isCandidate = (node) =>
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isNonNullExpression(node);

  /** @param {import('typescript').Node} node 节点是否为 ctx.on/once(...) 的被调用表达式 */
  function isHookCallee(node) {
    const cur = climbParens(node);
    const p = cur.parent;
    return !!p && ts.isCallExpression(p) && p.expression === cur && hookInfo(p) !== null;
  }

  /** @param {import('typescript').Node} node @returns {boolean} 节点路径是否被父节点直接延长 */
  function isExtendedByParent(node) {
    const p = node.parent;
    if (!p) return false;
    if (ts.isParenthesizedExpression(p)) return pathOf(p)?.from === node && isExtendedByParent(p);
    if (!isCandidate(p)) return false;
    return pathOf(p)?.from === node;
  }

  /**
   * @param {PathResult} r
   * @param {boolean} nonNull
   * @param {import('typescript').Node} site
   */
  function record(r, nonNull, site) {
    if (r.steps.length === 0) return;
    rawContacts.push({ anchor: r.anchor, steps: r.steps, nonNull, file: fileOf(site), line: lineOf(site) });
  }

  /** @param {import('typescript').Expression} e */
  const literalOf = (e) => {
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (ts.isPrefixUnaryExpression(e) && e.operator === SK.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
    if (e.kind === SK.TrueKeyword) return true;
    if (e.kind === SK.FalseKeyword) return false;
    return undefined;
  };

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
    const steps = [...q.steps];
    if (x.questionDotToken) steps.push({ narrow: NN_BOTH });
    steps.push({ narrow: { discriminant: { prop: x.name.text, values: [value] } } });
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
  const hasExport = (node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === SK.ExportKeyword);
  /** @param {import('typescript').Node} node */
  const hasStatic = (node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === SK.StaticKeyword);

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
            const type = m.type ? toTypeRef(checker.getTypeFromTypeNode(m.type)) : ANY;
            list.push(m.questionToken ? { kind: 'property', name: n.text, optional: true, type } : { kind: 'property', name: n.text, type });
          } else if (ts.isMethodSignature(m)) {
            const sym = checker.getSymbolAtLocation(n);
            const type = sym ? toTypeRef(checker.getTypeOfSymbol(sym)) : ANY;
            list.push({ kind: 'method', name: n.text, type });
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
        const listener = node.arguments[1];
        /** @type {(TypeRef | null)[]} */
        let params = [];
        if (listener && (ts.isArrowFunction(listener) || ts.isFunctionExpression(listener))) {
          params = listener.parameters.map((p) => (p.type && !p.dotDotDotToken ? toTypeRef(checker.getTypeFromTypeNode(p.type)) : null));
        }
        hooks.push({ event: hook.event, params, declared: hook.declared, file: fileOf(node), line: lineOf(node) });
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
      if (r && !isExtendedByParent(node)) {
        let idx = r.steps.length - 1;
        while (idx >= 0 && typeof r.steps[idx] === 'object' && 'narrow' in /** @type {object} */ (r.steps[idx])) idx--;
        const lastNonNarrow = idx >= 0 ? r.steps[idx] : undefined;
        const isRead =
          typeof lastNonNarrow === 'string' &&
          (ts.isPropertyAccessExpression(node) || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)));
        record(r, isRead ? readNeedsNonNull(/** @type {import('typescript').PropertyAccessExpression | import('typescript').ElementAccessExpression} */ (node)) : false, node);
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

  function run() {
    for (const sf of codeFiles) {
      collectAugmentations(sf);
      visit(sf);
    }

    // Context 属性归属：已声明保留，未声明（L3/L4）移出 contact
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
    for (const m of imports) packages.add(/** @type {string} */ (packageOfModule(m)));
    for (const c of contacts) {
      if (c.anchor.kind === 'type') packages.add(/** @type {string} */ (packageOfModule(c.anchor.module)));
      else packages.add(CORDIS);
    }
    for (const a of augmentations) packages.add(/** @type {string} */ (packageOfModule(a.module)));
    if (hooks.length > 0 || declaredProps.size > 0 || undeclared.length > 0) packages.add(CORDIS);

    return {
      imports,
      augmentations,
      injectedServices: [...injected].sort(),
      declaredContextProperties: [...declaredProps].sort(),
      undeclaredContextProperties: undeclared,
      hooks,
      contacts,
      implicit,
      packages: [...packages].sort(),
    };
  }

  return { run };
}
