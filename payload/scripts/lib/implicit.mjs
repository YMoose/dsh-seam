// 隐含依赖（闭合集合）检测与 defineSeamTest 标识对账。
// 检测八类写法（前五类在生产 .ts 中检测，ambient 以包内独立 .d.ts 的单个 declare module 为单位，
// undeclared-context 与 local-context-inject 按属性名分别合并）：
//   as                   —— `as` / `<T>` 断言（排除 `as const`），操作数或目标类型牵涉上游
//   any                  —— 显式 `: any` 参数/变量，其上下文类型或初值牵涉上游
//   widen                —— `: string` / `: number` 标注的变量，初值是上游字面量联合字段
//   unstructured         —— 上游锚定接收者上经索引签名或 any 继续读属性
//   nonnull              —— 对上游锚定表达式使用 `!`
//   ambient              —— 独立 .d.ts 中无真实上游包锚定的 `@deepseek-ai/*` 本地自定义模块声明
//   undeclared-context   —— 当前编译单元未在 Context 上声明的属性（按属性名合并为单条）
//   local-context-inject —— 仅本地声明于 @deepseek-ai/cordis#Context 且出现在 inject 中的属性（按属性名合并为单条）
// ID：`相对路径#外层函数链:kind:规范化表达式文本`（不含行号；同文件重复依次加 ~2、~3；
//     undeclared-context 固定为 `context#<top>:undeclared-context:<属性名>`；
//     local-context-inject 固定为 `context#<top>:local-context-inject:<属性名>`）。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { IDENT_RE } from './coupling.mjs';
import { UnverifiedError } from './errors.mjs';
import { relPath } from './sources.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./extract.mjs').ImplicitDep} ImplicitDep */

const MAX_TEXT = 120;

/** @param {string} text */
export function normalizeText(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= MAX_TEXT) return t;
  const hash = createHash('sha256').update(t).digest('hex').slice(0, 8);
  return `${t.slice(0, MAX_TEXT)}..${hash}`;
}

/**
 * @param {object} api
 * @param {TS} api.ts
 * @param {import('typescript').TypeChecker} api.checker
 * @param {import('typescript').SourceFile[]} api.files
 * @param {string} api.root
 * @param {(node: import('typescript').Node) => unknown} api.pathOf
 * @param {import('./path-model.mjs').TypeNamer} api.nameType
 * @param {(call: import('typescript').CallExpression) => { event: string, method: string } | null} api.hookInfo
 * @param {(t: import('typescript').Type) => boolean} api.isErrorType
 * @param {readonly import('./sources.mjs').AmbientModuleDecl[]} [api.ambientDeclarations]
 * @returns {ImplicitDep[]}
 */
export function detectImplicit(api) {
  const { ts, checker, files, root, pathOf, nameType, hookInfo, isErrorType, ambientDeclarations = [] } = api;
  const SK = ts.SyntaxKind;
  const TF = ts.TypeFlags;

  /** @param {import('typescript').Declaration} d */
  const inUpstream = (d) => d.getSourceFile().fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/');

  /** @param {import('typescript').Type} type @param {number} [depth] @returns {boolean} */
  function involvesUpstream(type, depth = 0) {
    if (depth > 4) return false;
    if (nameType(type)) return true;
    const syms = [type.aliasSymbol, type.getSymbol()].filter((s) => s !== undefined);
    if (syms.some((s) => (s.declarations ?? []).some(inUpstream))) return true;
    if (type.isUnionOrIntersection()) return type.types.some((t) => involvesUpstream(t, depth + 1));
    if (type.flags & TF.Object && /** @type {import('typescript').ObjectType} */ (type).objectFlags & ts.ObjectFlags.Reference) {
      return checker.getTypeArguments(/** @type {import('typescript').TypeReference} */ (type)).some((t) => involvesUpstream(t, depth + 1));
    }
    return false;
  }

  /** @param {import('typescript').Type} t */
  const isArrayOrTuple = (t) => {
    const c = /** @type {{ isArrayType?: (x: import('typescript').Type) => boolean, isTupleType?: (x: import('typescript').Type) => boolean }} */ (/** @type {unknown} */ (checker));
    if (typeof c.isArrayType === 'function' && c.isArrayType(t)) return true;
    if (typeof c.isTupleType === 'function' && c.isTupleType(t)) return true;
    const name = t.getSymbol()?.name;
    return name === 'Array' || name === 'ReadonlyArray';
  };

  /** @param {import('typescript').Node} n */
  const anchored = (n) => pathOf(n) !== null;
  /** @param {import('typescript').Type} t */
  const isRealAny = (t) => !!(t.flags & TF.Any) && !isErrorType(t);

  /** @param {import('typescript').Node} fn */
  function functionName(fn) {
    if (ts.isConstructorDeclaration(fn)) return 'constructor';
    if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) {
      const n = fn.name;
      return n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n)) ? n.text : '<anonymous>';
    }
    if (ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) {
      const p = fn.parent;
      if (p && ts.isCallExpression(p) && p.arguments.includes(/** @type {import('typescript').Expression} */ (fn))) {
        const hook = hookInfo(p);
        if (hook && p.arguments[1] === fn) return `${hook.method}(${hook.event})`;
      }
      if (ts.isFunctionExpression(fn) && fn.name) return fn.name.text;
      if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
      if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) return p.name.text;
    }
    return '<anonymous>';
  }

  /** @param {import('typescript').Node} node */
  function functionChain(node) {
    /** @type {string[]} */
    const names = [];
    let cur = node.parent;
    while (cur && !ts.isSourceFile(cur)) {
      if (ts.isFunctionLike(cur) && !ts.isFunctionTypeNode(cur) && !ts.isMethodSignature(cur)) names.unshift(functionName(cur));
      cur = cur.parent;
    }
    return names.length ? names.join('>') : '<top>';
  }

  /**
   * @param {import('typescript').ParameterDeclaration} param
   */
  function parameterContextInvolvesUpstream(param) {
    const fn = param.parent;
    if (!ts.isFunctionExpression(fn) && !ts.isArrowFunction(fn)) return false;
    const p = fn.parent;
    if (p && ts.isCallExpression(p) && p.arguments[1] === fn && hookInfo(p)) return true;
    const ctxType = checker.getContextualType(fn);
    if (!ctxType) return false;
    const index = fn.parameters.indexOf(param);
    for (const sig of checker.getSignaturesOfType(ctxType, ts.SignatureKind.Call)) {
      const ps = sig.getParameters();
      if (index < ps.length && involvesUpstream(checker.getTypeOfSymbol(ps[index]))) return true;
    }
    return false;
  }

  /** @param {import('typescript').Type} t */
  const isLiteralUnion = (t) => {
    const ms = t.isUnion() ? t.types : [t];
    return ms.length > 0 && ms.every((m) => !!(m.flags & (TF.StringLiteral | TF.NumberLiteral)));
  };

  /** @type {ImplicitDep[]} */
  const out = [];
  for (const sf of files) {
    const rel = relPath(root, sf.fileName);
    /** @type {Map<string, number>} */
    const seen = new Map();
    /**
     * @param {string} kind
     * @param {import('typescript').Node} node
     * @param {string} text
     */
    const add = (kind, node, text) => {
      const base = `${rel}#${functionChain(node)}:${kind}:${normalizeText(text)}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      out.push({
        id: n === 1 ? base : `${base}~${n}`,
        kind,
        file: rel,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        text: normalizeText(text),
      });
    };

    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const isConst = ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const';
        const outer = node.parent && (ts.isAsExpression(node.parent) || ts.isTypeAssertionExpression(node.parent));
        if (!isConst && !outer) {
          let operand = node.expression;
          while (ts.isAsExpression(operand) || ts.isTypeAssertionExpression(operand) || ts.isParenthesizedExpression(operand)) operand = operand.expression;
          if (anchored(operand) || involvesUpstream(checker.getTypeAtLocation(operand)) || involvesUpstream(checker.getTypeFromTypeNode(node.type))) {
            add('as', node, node.getText(sf));
          }
        }
      }
      if (ts.isParameter(node) && node.type && node.type.kind === SK.AnyKeyword && parameterContextInvolvesUpstream(node)) {
        add('any', node, `${node.name.getText(sf)}: any`);
      }
      if (ts.isVariableDeclaration(node) && node.type && node.initializer) {
        if (node.type.kind === SK.AnyKeyword) {
          if (anchored(node.initializer) || involvesUpstream(checker.getTypeAtLocation(node.initializer))) add('any', node, `${node.name.getText(sf)}: any`);
        } else if ((node.type.kind === SK.StringKeyword || node.type.kind === SK.NumberKeyword) && anchored(node.initializer)) {
          if (isLiteralUnion(checker.getTypeAtLocation(node.initializer))) add('widen', node, node.getText(sf));
        }
      }
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && anchored(node.expression)) {
        const recvType = checker.getTypeAtLocation(node.expression);
        let hit = false;
        if (isRealAny(recvType)) {
          const r = node.expression;
          const parentAny =
            (ts.isPropertyAccessExpression(r) || ts.isElementAccessExpression(r)) && isRealAny(checker.getTypeAtLocation(r.expression));
          hit = !parentAny;
        } else if (ts.isPropertyAccessExpression(node)) {
          hit = !checker.getSymbolAtLocation(node.name) && checker.getIndexInfosOfType(recvType).length > 0;
        } else if (!ts.isStringLiteralLike(node.argumentExpression)) {
          hit = !isArrayOrTuple(recvType) && checker.getIndexInfosOfType(recvType).length > 0;
        } else {
          hit = !checker.getPropertyOfType(recvType, node.argumentExpression.text) && checker.getIndexInfosOfType(recvType).length > 0;
        }
        if (hit) add('unstructured', node, node.getText(sf));
      }
      if (ts.isNonNullExpression(node) && (anchored(node.expression) || involvesUpstream(checker.getTypeAtLocation(node.expression)))) {
        add('nonnull', node, node.getText(sf));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  /** @type {Map<string, number>} */
  const ambientSeen = new Map();
  for (const decl of ambientDeclarations) {
    const text = `declare module ${JSON.stringify(decl.module)}`;
    const base = `${decl.file}#<top>:ambient:${text}`;
    const n = (ambientSeen.get(base) ?? 0) + 1;
    ambientSeen.set(base, n);
    out.push({
      id: n === 1 ? base : `${base}~${n}`,
      kind: 'ambient',
      file: decl.file,
      line: decl.line,
      text,
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 将未声明的 `Context` 属性按属性名归并为单条隐含依赖（跨文件重复访问只生成 1 条，ID 不绑具体文件路径与行号）。
 * @param {readonly { name: string, file: string, line: number }[]} sites
 * @returns {ImplicitDep[]}
 */
export function undeclaredContextImplicitDeps(sites) {
  /** @type {Map<string, { name: string, file: string, line: number }>} */
  const earliest = new Map();
  for (const s of sites) {
    const prev = earliest.get(s.name);
    if (!prev || s.file < prev.file || (s.file === prev.file && s.line < prev.line)) {
      earliest.set(s.name, s);
    }
  }
  return [...earliest.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((s) => ({
      id: `context#<top>:undeclared-context:${s.name}`,
      kind: 'undeclared-context',
      file: s.file,
      line: s.line,
      text: IDENT_RE.test(s.name) ? `ctx.${s.name}` : `ctx[${JSON.stringify(s.name)}]`,
    }));
}

/**
 * 将出现在 `inject` 中的仅本地声明 `Context` 扩展成员按属性名归并为单条隐含依赖（N2 方案 A）。
 * 若同名属性已进入 `undeclared-context`（多编译单元混合场景），跳过以避免对同一属性重复拆条。
 * @param {readonly { member: string, file: string, line: number }[]} sites
 * @param {ReadonlySet<string>} [excludedNames]
 * @returns {ImplicitDep[]}
 */
export function localContextInjectImplicitDeps(sites, excludedNames) {
  /** @type {Map<string, { member: string, file: string, line: number }>} */
  const earliest = new Map();
  for (const s of sites) {
    if (excludedNames?.has(s.member)) continue;
    const prev = earliest.get(s.member);
    if (!prev || s.file < prev.file || (s.file === prev.file && s.line < prev.line)) {
      earliest.set(s.member, s);
    }
  }
  return [...earliest.values()]
    .sort((a, b) => (a.member < b.member ? -1 : a.member > b.member ? 1 : 0))
    .map((s) => ({
      id: `context#<top>:local-context-inject:${s.member}`,
      kind: 'local-context-inject',
      file: s.file,
      line: s.line,
      text: IDENT_RE.test(s.member) ? `Context.${s.member}` : `Context[${JSON.stringify(s.member)}]`,
    }));
}

/**
 * 在测试文件中收集 `defineSeamTest('id', ...)` 的 ID 及用户定义测试文件列表。
 * 语法错误或第一个参数不是字符串字面量 → exit 2。
 * @param {TS} ts
 * @param {string} root
 * @param {string[]} files
 * @returns {{ ids: Map<string, string[]>, seamTestFiles: string[] }}
 */
export function collectSeamTestIds(ts, root, files) {
  /** @type {Map<string, string[]>} */
  const ids = new Map();
  /** @type {string[]} */
  const seamTestFiles = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('defineSeamTest') && !text.includes('runSeamTests')) continue;
    const rel = relPath(root, file);
    seamTestFiles.push(rel);
    const check = ts.transpileModule(text, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
    });
    const syntax = (check.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (syntax.length > 0) {
      const d = syntax[0];
      const line = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
      throw new UnverifiedError(`测试文件语法错误：${rel}:${line}（${ts.flattenDiagnosticMessageText(d.messageText, ' ')}）`);
    }
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const c = node.expression;
        const isDefine = (ts.isIdentifier(c) && c.text === 'defineSeamTest') || (ts.isPropertyAccessExpression(c) && c.name.text === 'defineSeamTest');
        if (isDefine) {
          const first = node.arguments[0];
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (!first || !ts.isStringLiteralLike(first)) {
            throw new UnverifiedError(`defineSeamTest 的第一个参数必须是字符串字面量：${rel}:${line}`);
          }
          const list = ids.get(first.text) ?? [];
          list.push(`${rel}:${line}`);
          ids.set(first.text, list);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { ids, seamTestFiles };
}
