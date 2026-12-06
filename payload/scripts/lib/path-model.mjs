// 共享的 AST + TypeChecker 上游路径模型与空值宽容/局部别名分析。
// 供 extract.mjs（扫描期提取耦合面与参照基线）与 verify-source.mjs（验证期核对 nonNull 基线与 Context TS2339 归因）共用，
// 从结构上保证扫描与验证生成的路径键完全一致。

import { dirname, join } from 'node:path';
import { IDENT_RE, NAME_RE, isSafeLiteral, isSafeName } from './coupling.mjs';
import { MODULE_RE, collectDeclaredUpstreamModules, relPath } from './sources.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./coupling.mjs').Anchor} Anchor */
/** @typedef {import('./coupling.mjs').Narrow} Narrow */
/** @typedef {import('./coupling.mjs').Step} Step */
/** @typedef {(type: import('typescript').Type) => { module: string, name: string } | null} TypeNamer */
/** @typedef {{ anchor: Anchor, steps: Step[], final: boolean, from?: import('typescript').Node }} PathResult */
/** @typedef {{ module: string, interface: string, member: string, file: string, line: number }} AugmentationMemberSite */
/** @typedef {AugmentationMemberSite} LocalOnlyAugmentationSite */
/** @typedef {{ module: string, interface: string, members: string[], files: string[] }} LocalOnlyAugmentationGroup */

export const CORDIS = '@deepseek-ai/cordis';

/**
 * 为编译单元中无顶层 `import`/`export` 的独立 `.d.ts` 针对真实 `@deepseek-ai/*` 包编写的 `declare module`
 * 预解析真实上游 `.d.ts` 文件路径，供构建 `ts.Program` 时一并载入（避免源码未显式 `import` 时丢失上游声明锚定）。
 * @param {TS} ts
 * @param {import('typescript').CompilerHost} host
 * @param {import('typescript').CompilerOptions} options
 * @param {string} configDir
 * @param {string[]} declarationFiles
 * @param {ReadonlySet<string>} ambientModules
 * @returns {string[]}
 */
export function resolveScriptDeclaredUpstreamFiles(ts, host, options, configDir, declarationFiles, ambientModules) {
  if (declarationFiles.length === 0) return [];
  const specs = collectDeclaredUpstreamModules(ts, declarationFiles, ambientModules, { scriptOnly: true });
  if (specs.length === 0) return [];
  const anchorFile = declarationFiles[0] ?? join(configDir, '__dsh_seam_anchor__.mts');
  const dummySf = ts.createSourceFile(anchorFile, '', ts.ScriptTarget.Latest, true);
  /** @type {Set<string>} */
  const out = new Set();
  for (const spec of specs) {
    /** @type {import('typescript').ResolvedModuleFull | undefined} */
    let resolved;
    if (typeof host.resolveModuleNameLiterals === 'function') {
      const lit = ts.factory.createStringLiteral(spec);
      resolved = host.resolveModuleNameLiterals([lit], anchorFile, undefined, options, dummySf, undefined)[0]?.resolvedModule;
    } else {
      resolved = ts.resolveModuleName(spec, anchorFile, options, host, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
    }
    if (resolved?.resolvedFileName && resolved.resolvedFileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/')) {
      out.add(resolved.resolvedFileName);
    }
  }
  return [...out].sort();
}

/**
 * 将仅本地声明的上游接口扩展成员按是否属于 `inject` 声明的 `Context` 属性分流（N2）：
 * - `injectedContext`：属于 `@deepseek-ai/cordis#Context` 且在 `injectedSet` 中 → 归入隐含依赖（`local-context-inject`）；
 * - `disclosed`：其余仅本地声明成员（未在 `inject` 中的 `Context` 成员及 `Events`/`SlotMap` 等其他接口成员）→ 仅终端披露。
 * @param {readonly LocalOnlyAugmentationSite[]} sites
 * @param {ReadonlySet<string>} injectedSet
 * @returns {{ injectedContext: LocalOnlyAugmentationSite[], disclosed: LocalOnlyAugmentationSite[] }}
 */
export function partitionLocalOnlyAugmentations(sites, injectedSet) {
  /** @type {LocalOnlyAugmentationSite[]} */
  const injectedContext = [];
  /** @type {LocalOnlyAugmentationSite[]} */
  const disclosed = [];
  for (const s of sites) {
    if (s.module === CORDIS && s.interface === 'Context' && injectedSet.has(s.member)) {
      injectedContext.push(s);
    } else {
      disclosed.push(s);
    }
  }
  return { injectedContext, disclosed };
}

/**
 * 将按位置收集的仅本地声明上游接口扩展成员按「模块#接口」去重归组并排序。
 * @param {readonly LocalOnlyAugmentationSite[]} sites
 * @returns {{ totalMembers: number, groups: LocalOnlyAugmentationGroup[] }}
 */
export function groupLocalOnlyAugmentations(sites) {
  /** @type {Map<string, { module: string, interface: string, members: Set<string>, files: Set<string> }>} */
  const map = new Map();
  for (const s of sites) {
    const key = `${s.module}#${s.interface}`;
    let g = map.get(key);
    if (!g) {
      g = { module: s.module, interface: s.interface, members: new Set(), files: new Set() };
      map.set(key, g);
    }
    g.members.add(s.member);
    g.files.add(s.file);
  }
  /** @param {string} a @param {string} b */
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const groups = [...map.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([, g]) => ({
      module: g.module,
      interface: g.interface,
      members: [...g.members].sort(cmp),
      files: [...g.files].sort(cmp),
    }));
  let totalMembers = 0;
  for (const g of groups) totalMembers += g.members.length;
  return { totalMembers, groups };
}

/**
 * 格式化单组「模块#接口」仅本地声明扩展成员的终端披露明细行。
 * @param {LocalOnlyAugmentationGroup} group
 * @param {ReadonlySet<string>} injectedSet
 * @returns {string}
 */
export function formatLocalOnlyAugmentationGroup(group, injectedSet) {
  const isCordisContext = group.module === CORDIS && group.interface === 'Context';
  const members = group.members.map((m) => {
    if (!isCordisContext) return m;
    return injectedSet.has(m) ? `${m}（inject 已声明）` : `${m}（未在 inject 声明）`;
  });
  return `${group.module}#${group.interface}: ${members.join(', ')} @ ${group.files.join(', ')}`;
}

/**
 * 在已有 Program 上解析上游模块导出符号、Context / Events 类型、AST 路径推导与空值宽容位置判定。
 * @param {object} api
 * @param {TS} api.ts
 * @param {import('typescript').Program} api.program
 * @param {import('typescript').CompilerHost} api.host
 * @param {import('typescript').CompilerOptions} api.options
 * @param {import('typescript').SourceFile[]} api.files
 * @param {ReadonlySet<string>} api.ambientModules
 */
export function createPathModel(api) {
  const { ts, program, host, options, files, ambientModules } = api;
  const checker = program.getTypeChecker();
  const SK = ts.SyntaxKind;
  const TF = ts.TypeFlags;

  const LOGICAL = new Set([
    SK.QuestionQuestionToken,
    SK.BarBarToken,
    SK.AmpersandAmpersandToken,
    SK.QuestionQuestionEqualsToken,
    SK.BarBarEqualsToken,
    SK.AmpersandAmpersandEqualsToken,
  ]);
  const EQUALITY = new Set([
    SK.EqualsEqualsEqualsToken,
    SK.ExclamationEqualsEqualsToken,
    SK.EqualsEqualsToken,
    SK.ExclamationEqualsToken,
  ]);

  // ---------- 显式上游导入与导出符号映射 ----------

  /**
   * 通过 Program 自身的模块解析获取模块符号（兼容跨版本 CompilerHost.resolveModuleNameLiterals）。
   * @param {string} spec
   * @param {import('typescript').SourceFile} from
   * @param {import('typescript').StringLiteralLike} [usage]
   */
  function moduleSymbolOf(spec, from, usage) {
    if (usage) {
      const direct = checker.getSymbolAtLocation(usage);
      if (direct) return direct;
    }
    /** @type {import('typescript').ResolvedModuleFull | undefined} */
    let resolved;
    if (typeof host.resolveModuleNameLiterals === 'function') {
      const lit = usage ?? ts.factory.createStringLiteral(spec);
      resolved = host.resolveModuleNameLiterals([lit], from.fileName, undefined, options, from, undefined)[0]?.resolvedModule;
    } else {
      const mode = usage ? program.getModeForUsageLocation(from, usage) : ts.ModuleKind.ESNext;
      resolved = ts.resolveModuleName(spec, from.fileName, options, host, undefined, undefined, mode).resolvedModule;
    }
    if (!resolved) return undefined;
    const sf = program.getSourceFile(resolved.resolvedFileName);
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
        if (!ambientModules.has(spec.text) && !importUsages.has(spec.text)) importUsages.set(spec.text, { from: sf, usage: spec });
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
  const cordisUsage = importUsages.get(CORDIS);
  const cordisSym = !ambientModules.has(CORDIS) && anchorFile ? moduleSymbolOf(CORDIS, cordisUsage?.from ?? anchorFile, cordisUsage?.usage) : undefined;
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

  /** @type {TypeNamer} */
  function nameType(type) {
    if (type.aliasSymbol) {
      const hit = lookup(type.aliasSymbol);
      if (hit) return hit;
    }
    const sym = type.getSymbol();
    if (!sym) return null;
    if (!(sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum))) return null;
    const hit = lookup(sym);
    if (!hit) return null;
    const declared = checker.getDeclaredTypeOfSymbol(sym);
    if (targetOf(type) !== targetOf(declared)) return null;
    return hit;
  }

  /** @param {import('typescript').Type} type @returns {Anchor | null} */
  function anchorOfType(type) {
    const named = nameType(type);
    if (!named) return null;
    return { kind: 'type', module: named.module, name: named.name };
  }

  /** @param {import('typescript').Type} type */
  const isContext = (type) => {
    const n = nameType(type);
    if (n && n.module === CORDIS && n.name === 'Context') return true;
    const sym = type.getSymbol();
    if (
      sym?.name === 'Context' &&
      (sym.declarations ?? []).some((d) => d.getSourceFile().fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/cordis/'))
    ) {
      return true;
    }
    return false;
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

  /** @param {import('typescript').Expression} e */
  const literalOf = (e) => {
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (ts.isPrefixUnaryExpression(e) && e.operator === SK.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
    if (e.kind === SK.TrueKeyword) return true;
    if (e.kind === SK.FalseKeyword) return false;
    return undefined;
  };

  // ---------- 收窄分类（仅保留判别字面量与 typeof，不记录随可空变化而漂移的 nonNull/truthy 步骤） ----------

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
   * 仅区分不同联合分支（discriminant / typeof）；纯空值/truthy 收窄返回空数组以保证跨版本路径键稳定。
   * @param {import('typescript').Type} pd
   * @param {import('typescript').Type} pn
   * @returns {Step[] | 'truncate'}
   */
  function branchNarrowSteps(pd, pn) {
    if (pd === pn) return [];
    const D = members(pd);
    const N = members(pn);
    const added = N.filter((m) => !D.includes(m));
    if (added.length > 0) {
      if (isAnyOrUnknown(pd) && N.every((m) => typeofName(m) !== null)) {
        return [{ narrow: { typeof: [...new Set(N.map((m) => /** @type {string} */ (typeofName(m))))].sort() } }];
      }
      return 'truncate';
    }
    const removed = D.filter((m) => !N.includes(m));
    const nonNullish = removed.filter((m) => !isNullish(m));
    if (nonNullish.length === 0 || nonNullish.every(isFalsyLiteral)) return [];
    const disc = findDiscriminant(
      D.filter((m) => !isNullish(m)),
      N.filter((m) => !isNullish(m)),
    );
    if (disc) return [{ narrow: disc }];
    if (N.every((m) => typeofName(m) !== null)) {
      return [{ narrow: { typeof: [...new Set(N.map((m) => /** @type {string} */ (typeofName(m))))].sort() } }];
    }
    return 'truncate';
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

  // ---------- 事件监听 ----------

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
    const guard = branchNarrowSteps(pd, pn);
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
      return extend(pathOf(node.expression), [node.name.text], node.expression);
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
      return extend(pathOf(node.expression), [step], node.expression);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === SK.ImportKeyword || node.expression.kind === SK.SuperKeyword) return null;
      if (hookInfo(node)) return null;
      return extend(pathOf(node.expression), [{ call: true }], node.expression);
    }
    if (ts.isAwaitExpression(node)) return extend(pathOf(node.expression), [{ await: true }], node.expression);
    if (ts.isNonNullExpression(node)) return extend(pathOf(node.expression), [], node.expression);
    if (ts.isIdentifier(node)) return identifierRoot(node);
    return null;
  }

  /** @param {import('typescript').VariableDeclaration} decl */
  const isConstDecl = (decl) => ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0;

  /** @param {import('typescript').Type} t */
  const isArrayOrTuple = (t) => {
    const nonNull = checker.getNonNullableType(t);
    const c = /** @type {{ isArrayType?: (x: import('typescript').Type) => boolean, isTupleType?: (x: import('typescript').Type) => boolean }} */ (
      /** @type {unknown} */ (checker)
    );
    if (typeof c.isArrayType === 'function' && c.isArrayType(nonNull)) return true;
    if (typeof c.isTupleType === 'function' && c.isTupleType(nonNull)) return true;
    const name = nonNull.getSymbol()?.name;
    return name === 'Array' || name === 'ReadonlyArray';
  };

  /**
   * 解析 `for (const x of expr)` 的数组/元组迭代源路径（含 `expr ?? []` 写法）。
   * @param {import('typescript').ForOfStatement} stmt
   * @returns {PathResult | null}
   */
  function forOfElementPath(stmt) {
    if (stmt.awaitModifier) return null;
    let iterable = stmt.expression;
    while (ts.isParenthesizedExpression(iterable)) iterable = iterable.expression;
    if (
      ts.isBinaryExpression(iterable) &&
      (iterable.operatorToken.kind === SK.QuestionQuestionToken || iterable.operatorToken.kind === SK.BarBarToken) &&
      ts.isArrayLiteralExpression(iterable.right) &&
      iterable.right.elements.length === 0
    ) {
      iterable = iterable.left;
    }
    const q = pathOf(iterable);
    if (!q || q.final) return null;
    if (!isArrayOrTuple(checker.getTypeAtLocation(iterable))) return null;
    return extend(q, [{ iter: true }], stmt.expression);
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
    return extend(src, [step], pattern);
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

  // ---------- 空值宽容位置与同函数不可变别名追踪 ----------

  /** @param {import('typescript').Node} e */
  const climbParens = (e) => {
    let cur = e;
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    return cur;
  };

  /** @param {import('typescript').Node} e 已越过括号的表达式 @returns {boolean} */
  function isTolerantPosition(e) {
    const p = e.parent;
    if (!p) return false;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) return !!p.questionDotToken;
    if (ts.isCallExpression(p) && p.expression === e) return !!p.questionDotToken;
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'Boolean' && p.arguments.length === 1) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (LOGICAL.has(op)) {
        return p.left === e
          ? true
          : op === SK.QuestionQuestionEqualsToken || op === SK.BarBarEqualsToken || op === SK.AmpersandAmpersandEqualsToken
            ? false
            : isTolerantPosition(climbParens(p));
      }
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

  /** @param {import('typescript').Node} node */
  const inOptionalChain = (node) => (node.flags & ts.NodeFlags.OptionalChain) !== 0;

  /** @param {import('typescript').BindingElement} be */
  const rootDeclarationOf = (be) => {
    /** @type {import('typescript').Node} */
    let cur = be;
    while (ts.isBindingElement(cur) || ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur)) cur = cur.parent;
    return cur;
  };

  /**
   * 解析对象解构绑定元素对应上游源属性的实际类型（外层声明带显式类型注解时沿 initializer 逐层求取真实源属性类型）。
   * @param {import('typescript').BindingElement} be
   * @returns {import('typescript').Type | undefined}
   */
  function sourcePropertyTypeOfBinding(be) {
    const owner = rootDeclarationOf(be);
    if (owner && ts.isVariableDeclaration(owner) && owner.type && owner.initializer) {
      /** @type {import('typescript').BindingElement[]} */
      const chain = [];
      /** @type {import('typescript').Node} */
      let cur = be;
      while (ts.isBindingElement(cur)) {
        chain.unshift(cur);
        cur = cur.parent.parent;
      }
      let curType = checker.getTypeAtLocation(owner.initializer);
      for (const step of chain) {
        const nonNull = checker.getNonNullableType(curType);
        if (ts.isObjectBindingPattern(step.parent)) {
          const key = step.propertyName ?? step.name;
          if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return undefined;
          const prop = checker.getPropertyOfType(nonNull, key.text);
          if (!prop) return undefined;
          curType = checker.getTypeOfSymbol(prop);
        } else {
          const idx = checker.getIndexTypeOfType(nonNull, ts.IndexKind.Number);
          if (!idx) return undefined;
          curType = idx;
        }
      }
      return curType;
    }
    if (!ts.isObjectBindingPattern(be.parent)) return undefined;
    const key = be.propertyName ?? be.name;
    if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return undefined;
    const srcType = checker.getTypeAtLocation(be.parent);
    const prop = checker.getPropertyOfType(checker.getNonNullableType(srcType), key.text);
    return prop ? checker.getTypeOfSymbol(prop) : undefined;
  }

  /**
   * 构造通用的非空消费检查器，支持在扫描期（用 N 世界检查 `nullishKinds.u`）或验证期（用目标 checker 检查 `hasNullish`）复用。
   * @param {(node: import('typescript').Node) => boolean} isUnguarded
   */
  function createNonNullConsumer(isUnguarded) {
    /**
     * @param {import('typescript').Node} expr
     * @param {Set<import('typescript').Symbol>} visited
     * @returns {boolean}
     */
    function consumptionNeedsNonNull(expr, visited) {
      if (!isUnguarded(expr)) return false;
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
     * @param {import('typescript').Identifier} name
     * @param {Set<import('typescript').Symbol>} visited
     * @returns {boolean}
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

    return { consumptionNeedsNonNull, aliasNeedsNonNull };
  }

  /** @param {import('typescript').Node} node */
  const isCandidate = (node) =>
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isNonNullExpression(node);

  /** @param {import('typescript').Node} node */
  function isHookCallee(node) {
    const cur = climbParens(node);
    const p = cur.parent;
    return !!p && ts.isCallExpression(p) && p.expression === cur && hookInfo(p) !== null;
  }

  /** @param {import('typescript').Node} node @returns {boolean} */
  function isExtendedByParent(node) {
    const p = node.parent;
    if (!p) return false;
    if (ts.isParenthesizedExpression(p)) return pathOf(p)?.from === node && isExtendedByParent(p);
    if (!isCandidate(p)) return false;
    return pathOf(p)?.from === node;
  }

  /**
   * 通过模块解析器直接定位真实上游模块文件符号（绕过 script 模式 .d.ts 中本地 declare module 的遮蔽）。
   * @param {string} spec
   * @param {import('typescript').SourceFile} from
   */
  function resolveRealModuleSymbol(spec, from) {
    /** @type {import('typescript').ResolvedModuleFull | undefined} */
    let resolved;
    if (typeof host.resolveModuleNameLiterals === 'function') {
      const lit = ts.factory.createStringLiteral(spec);
      resolved = host.resolveModuleNameLiterals([lit], from.fileName, undefined, options, from, undefined)[0]?.resolvedModule;
    } else {
      resolved = ts.resolveModuleName(spec, from.fileName, options, host, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
    }
    if (!resolved) return undefined;
    const sf = program.getSourceFile(resolved.resolvedFileName);
    if (!sf) return undefined;
    return checker.getSymbolAtLocation(sf) ?? /** @type {{ symbol?: import('typescript').Symbol }} */ (/** @type {unknown} */ (sf)).symbol;
  }

  /** @param {import('typescript').Declaration} d */
  const isUpstreamDeclaration = (d) => d.getSourceFile().fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/');

  /**
   * 检查接口类型自身及其继承的父接口链（含多层继承、泛型基接口与交叉基类型）上是否存在来自
   * `node_modules/@deepseek-ai/` 的同名成员声明，避免子接口本地重声明遮蔽上游父接口定义。
   * @param {import('typescript').Type} rootType
   * @param {string} memberName
   * @returns {boolean}
   */
  function hasUpstreamMemberInType(rootType, memberName) {
    /** @type {Set<import('typescript').Type>} */
    const visited = new Set();
    /** @type {import('typescript').Type[]} */
    const queue = [rootType];
    while (queue.length > 0) {
      const cur = /** @type {import('typescript').Type} */ (queue.shift());
      if (visited.has(cur)) continue;
      visited.add(cur);
      const propSym = checker.getPropertyOfType(cur, memberName);
      if ((propSym?.declarations ?? []).some(isUpstreamDeclaration)) return true;
      const target =
        cur.flags & ts.TypeFlags.Object &&
        /** @type {import('typescript').ObjectType} */ (cur).objectFlags & ts.ObjectFlags.Reference
          ? /** @type {import('typescript').TypeReference} */ (cur).target
          : cur;
      if (target !== cur && !visited.has(target)) queue.push(target);
      if (target.isClassOrInterface()) {
        for (const base of checker.getBaseTypes(target)) {
          if (!visited.has(base)) queue.push(base);
        }
      } else if (cur.isIntersection()) {
        for (const part of cur.types) {
          if (!visited.has(part)) queue.push(part);
        }
      }
    }
    return false;
  }

  /**
   * 收集编译单元内所有插件源码（含 .ts 与包内独立 .d.ts，不含已归入隐含依赖的本地自定义模块声明）
   * 针对真实 `@deepseek-ai/*` 包编写的 `declare module` 接口成员，按是否存在 `node_modules/@deepseek-ai/` 上游声明分为：
   * - `anchored`：存在上游声明锚定的成员（用于基线记录与目标版本上游删字段拦截）；
   * - `localOnly`：在已加载 `node_modules/@deepseek-ai/` `.d.ts` 中均无定义的仅本地声明成员。
   * @param {string} root
   * @returns {{ anchored: AugmentationMemberSite[], localOnly: AugmentationMemberSite[] }}
   */
  function collectAugmentationMembers(root) {
    /** @type {AugmentationMemberSite[]} */
    const anchored = [];
    /** @type {AugmentationMemberSite[]} */
    const localOnly = [];
    /** @type {Map<string, import('typescript').Symbol | undefined>} */
    const realModCache = new Map();
    /** @param {string} spec @param {import('typescript').SourceFile} from */
    const getRealModSym = (spec, from) => {
      const key = `${spec}\0${dirname(from.fileName)}`;
      if (!realModCache.has(key)) realModCache.set(key, resolveRealModuleSymbol(spec, from));
      return realModCache.get(key);
    };

    for (const sf of files) {
      const rel = relPath(root, sf.fileName);
      for (const stmt of sf.statements) {
        if (!ts.isModuleDeclaration(stmt) || !ts.isStringLiteral(stmt.name)) continue;
        const moduleName = stmt.name.text;
        if (!MODULE_RE.test(moduleName) || ambientModules.has(moduleName) || !stmt.body || !ts.isModuleBlock(stmt.body)) continue;
        const realModSym = getRealModSym(moduleName, sf);
        for (const decl of stmt.body.statements) {
          if (!ts.isInterfaceDeclaration(decl) || !IDENT_RE.test(decl.name.text)) continue;
          /** @type {import('typescript').Type[]} */
          const candidateTypes = [];
          const declSym = checker.getSymbolAtLocation(decl.name);
          if (declSym) candidateTypes.push(checker.getDeclaredTypeOfSymbol(declSym));
          if (realModSym) {
            const expSym = checker.getExportsOfModule(realModSym).find((e) => e.name === decl.name.text);
            if (expSym) {
              const target = expSym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(expSym) : expSym;
              const expType = checker.getDeclaredTypeOfSymbol(target);
              if (!candidateTypes.includes(expType)) candidateTypes.push(expType);
            }
          }
          for (const m of decl.members) {
            if (
              !ts.isPropertySignature(m) &&
              !ts.isMethodSignature(m) &&
              !ts.isGetAccessorDeclaration(m) &&
              !ts.isSetAccessorDeclaration(m)
            ) {
              continue;
            }
            const n = m.name;
            if (!n || !(ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n))) continue;
            const memberName = n.text;
            if (!isSafeName(memberName)) continue;
            const line = sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1;
            const site = { module: moduleName, interface: decl.name.text, member: memberName, file: rel, line };
            const hasUpstream = candidateTypes.some((ifaceType) => hasUpstreamMemberInType(ifaceType, memberName));
            if (hasUpstream) anchored.push(site);
            else localOnly.push(site);
          }
        }
      }
    }
    return { anchored, localOnly };
  }

  /**
   * 仅返回无上游声明锚定的仅本地声明成员（兼容调用方）。
   * @param {string} root
   * @returns {LocalOnlyAugmentationSite[]}
   */
  function collectLocalOnlyAugmentations(root) {
    return collectAugmentationMembers(root).localOnly;
  }

  return {
    checker,
    imports,
    contextType,
    eventsType,
    nameType,
    anchorOfType,
    isContext,
    hookInfo,
    pathOf,
    bindingPath,
    hasNullish,
    nullishKinds,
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
    collectAugmentationMembers,
    collectLocalOnlyAugmentations,
    EQUALITY,
  };
}
