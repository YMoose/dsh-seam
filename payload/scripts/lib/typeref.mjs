// TypeRef：白名单友好的结构化类型表示。ts.Type → TypeRef（扫描期），TypeRef → TS 代码（探针合成期）。
// 无法表达的类型一律写成 { k: 'prim', n: 'any' }（即不检查）。

/** @typedef {typeof import('typescript')} TS */

/**
 * @typedef {{ k: 'prim', n: PrimName }
 *   | { k: 'lit', v: string | number | boolean }
 *   | { k: 'ref', m: string, n: string, a?: TypeRef[] }
 *   | { k: 'arr', e: TypeRef }
 *   | { k: 'union', t: TypeRef[] }
 *   | { k: 'obj', p: { n: string, o?: true, t: TypeRef }[] }
 *   | { k: 'fn', n: number, p: TypeRef[], r: TypeRef }} TypeRef
 * @typedef {'string'|'number'|'boolean'|'bigint'|'symbol'|'undefined'|'null'|'void'|'unknown'|'any'|'never'|'object'} PrimName
 * @typedef {(type: import('typescript').Type) => { module: string, name: string, args: import('typescript').Type[] } | null} TypeNamer
 */

export const MODULE_RE = /^@deepseek-ai\/[a-z0-9][a-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/;
export const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const NAME_RE = /^[A-Za-z0-9_$./:@-]+$/;
export const PRIM_NAMES = /** @type {const} */ ([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'undefined', 'null', 'void', 'unknown', 'any', 'never', 'object',
]);
export const MAX_OBJ_DEPTH = 3;
export const MAX_TYPEREF_DEPTH = 10;
export const MAX_OBJ_PROPS = 20;
const MAX_LITERAL = 200;

/** @type {TypeRef} */
export const ANY = Object.freeze({ k: 'prim', n: 'any' });

/** @param {PrimName} n @returns {TypeRef} */
const prim = (n) => ({ k: 'prim', n });

/**
 * 字面量是否可安全写入快照/代码。
 * @param {unknown} v
 */
export function isSafeLiteral(v) {
  if (typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.length <= MAX_LITERAL && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(v);
  return false;
}

/** @param {string} n */
export function isSafeName(n) {
  return typeof n === 'string' && (IDENT_RE.test(n) || NAME_RE.test(n));
}

/**
 * @param {TS} ts
 * @param {import('typescript').TypeChecker} checker
 * @param {TypeNamer} namer
 */
export function createTypeRefConverter(ts, checker, namer) {
  const F = ts.TypeFlags;
  /** @type {Set<import('typescript').Type>} */
  const visiting = new Set();

  /**
   * @param {import('typescript').Type} type
   * @param {number} depth
   * @param {number} objDepth
   * @returns {TypeRef}
   */
  function convert(type, depth, objDepth) {
    if (depth >= MAX_TYPEREF_DEPTH) return ANY;
    const f = type.flags;
    if (f & F.Any) return ANY;
    if (f & F.Unknown) return prim('unknown');
    if (f & F.Never) return prim('never');
    if (f & F.Void) return prim('void');
    if (f & F.Undefined) return prim('undefined');
    if (f & F.Null) return prim('null');
    if (visiting.has(type)) return ANY;
    visiting.add(type);
    try {
      if (f & F.EnumLiteral || f & F.Enum) {
        const named = namer(type);
        return named ? refOf(named, depth, objDepth) : ANY;
      }
      if (f & F.StringLiteral || f & F.NumberLiteral) {
        const v = /** @type {import('typescript').LiteralType} */ (type).value;
        return isSafeLiteral(v) ? { k: 'lit', v: /** @type {string | number} */ (v) } : f & F.StringLiteral ? prim('string') : prim('number');
      }
      if (f & F.BooleanLiteral) return { k: 'lit', v: /** @type {{ intrinsicName?: string }} */ (type).intrinsicName === 'true' };
      if (f & F.Boolean) return prim('boolean');
      if (f & F.String) return prim('string');
      if (f & F.Number) return prim('number');
      if (f & F.BigInt || f & F.BigIntLiteral) return prim('bigint');
      if (f & F.ESSymbolLike) return prim('symbol');
      if (f & F.NonPrimitive) return prim('object');
      const named = namer(type);
      if (named) return refOf(named, depth, objDepth);
      if (type.isUnion()) return unionOf(type.types.map((t) => convert(t, depth + 1, objDepth)));
      if (f & F.Intersection) return ANY;
      if (f & F.Object) {
        if (isArray(type)) {
          const [elem] = checker.getTypeArguments(/** @type {import('typescript').TypeReference} */ (type));
          return { k: 'arr', e: elem ? convert(elem, depth + 1, objDepth + 1) : ANY };
        }
        if (objDepth >= MAX_OBJ_DEPTH) return ANY;
        const calls = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
        const ctors = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
        const props = checker.getPropertiesOfType(type);
        const indexes = checker.getIndexInfosOfType(type);
        if (ctors.length > 0 || indexes.length > 0) return ANY;
        if (calls.length === 1 && props.length === 0) return fnOf(calls[0], depth, objDepth);
        if (calls.length === 0 && props.length <= MAX_OBJ_PROPS) {
          if (
            type.getSymbol()?.flags &&
            !(/** @type {import('typescript').ObjectType} */ (type).objectFlags & ts.ObjectFlags.Anonymous) &&
            !(/** @type {import('typescript').ObjectType} */ (type).objectFlags & ts.ObjectFlags.ObjectLiteral)
          ) {
            // 具名但不可按上游导出名命名的对象类型（插件本地 interface 等）：不展开
            return ANY;
          }
          /** @type {{ n: string, o?: true, t: TypeRef }[]} */
          const p = [];
          for (const sym of props) {
            if (!isSafeName(sym.name)) return ANY;
            const t = convert(checker.getTypeOfSymbol(sym), depth + 1, objDepth + 1);
            p.push(sym.flags & ts.SymbolFlags.Optional ? { n: sym.name, o: true, t } : { n: sym.name, t });
          }
          p.sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
          return { k: 'obj', p };
        }
      }
      return ANY;
    } finally {
      visiting.delete(type);
    }
  }

  /** @param {import('typescript').Type} type */
  function isArray(type) {
    const c = /** @type {{ isArrayType?: (t: import('typescript').Type) => boolean }} */ (/** @type {unknown} */ (checker));
    if (typeof c.isArrayType === 'function') return c.isArrayType(type);
    const name = type.getSymbol()?.name;
    return name === 'Array' || name === 'ReadonlyArray';
  }

  /**
   * @param {{ module: string, name: string, args: import('typescript').Type[] }} named
   * @param {number} depth
   * @param {number} objDepth
   * @returns {TypeRef}
   */
  function refOf(named, depth, objDepth) {
    if (!MODULE_RE.test(named.module) || !IDENT_RE.test(named.name)) return ANY;
    if (named.args.length === 0) return { k: 'ref', m: named.module, n: named.name };
    return { k: 'ref', m: named.module, n: named.name, a: named.args.map((t) => convert(t, depth + 1, objDepth + 1)) };
  }

  /**
   * @param {import('typescript').Signature} sig
   * @param {number} depth
   * @param {number} objDepth
   * @returns {TypeRef}
   */
  function fnOf(sig, depth, objDepth) {
    /** @type {TypeRef[]} */
    const p = [];
    for (const param of sig.getParameters()) {
      const decl = param.valueDeclaration;
      if (decl && ts.isParameter(decl) && decl.dotDotDotToken) return ANY;
      p.push(convert(checker.getTypeOfSymbol(param), depth + 1, objDepth + 1));
    }
    return { k: 'fn', n: p.length, p, r: convert(checker.getReturnTypeOfSignature(sig), depth + 1, objDepth + 1) };
  }

  return {
    /** @param {import('typescript').Type} type */
    toTypeRef: (type) => convert(type, 0, 0),
  };
}

/**
 * 合并联合成员：含 any 即 any；true|false 折叠为 boolean；去重并排序。
 * @param {TypeRef[]} members
 * @returns {TypeRef}
 */
export function unionOf(members) {
  /** @type {TypeRef[]} */
  const flat = [];
  for (const m of members) {
    if (m.k === 'prim' && m.n === 'any') return ANY;
    if (m.k === 'union') flat.push(...m.t);
    else flat.push(m);
  }
  const hasTrue = flat.some((m) => m.k === 'lit' && m.v === true);
  const hasFalse = flat.some((m) => m.k === 'lit' && m.v === false);
  let list = flat;
  if (hasTrue && hasFalse) {
    list = flat.filter((m) => !(m.k === 'lit' && typeof m.v === 'boolean'));
    list.push(prim('boolean'));
  }
  /** @type {Map<string, TypeRef>} */
  const byKey = new Map();
  for (const m of list) byKey.set(typeRefKey(m), m);
  const sorted = [...byKey.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, v]) => v);
  if (sorted.length === 1) return sorted[0];
  return { k: 'union', t: sorted };
}

/**
 * 规范化（固定键序），用于序列化与比较。
 * @param {TypeRef} t
 * @returns {TypeRef}
 */
export function canonicalTypeRef(t) {
  switch (t.k) {
    case 'prim':
      return { k: 'prim', n: t.n };
    case 'lit':
      return { k: 'lit', v: t.v };
    case 'ref':
      return t.a && t.a.length > 0 ? { k: 'ref', m: t.m, n: t.n, a: t.a.map(canonicalTypeRef) } : { k: 'ref', m: t.m, n: t.n };
    case 'arr':
      return { k: 'arr', e: canonicalTypeRef(t.e) };
    case 'union':
      return { k: 'union', t: t.t.map(canonicalTypeRef) };
    case 'obj':
      return { k: 'obj', p: t.p.map((x) => (x.o ? { n: x.n, o: true, t: canonicalTypeRef(x.t) } : { n: x.n, t: canonicalTypeRef(x.t) })) };
    case 'fn':
      return { k: 'fn', n: t.n, p: t.p.map(canonicalTypeRef), r: canonicalTypeRef(t.r) };
  }
}

/** @param {TypeRef} t */
export function typeRefKey(t) {
  return JSON.stringify(canonicalTypeRef(t));
}

/**
 * 白名单校验；合法返回 null，否则返回错误描述。
 * @param {unknown} x
 * @param {number} [depth]
 * @returns {string | null}
 */
export function checkTypeRef(x, depth = 0) {
  if (depth > 12) return 'TypeRef 嵌套过深';
  if (!x || typeof x !== 'object' || Array.isArray(x)) return 'TypeRef 必须是对象';
  const t = /** @type {Record<string, unknown>} */ (x);
  switch (t.k) {
    case 'prim':
      return PRIM_NAMES.includes(/** @type {PrimName} */ (t.n)) ? null : `非法原始类型 ${String(t.n)}`;
    case 'lit':
      return isSafeLiteral(t.v) ? null : '非法字面量';
    case 'ref': {
      if (typeof t.m !== 'string' || !MODULE_RE.test(t.m)) return `非法模块名 ${String(t.m)}`;
      if (typeof t.n !== 'string' || !IDENT_RE.test(t.n)) return `非法类型名 ${String(t.n)}`;
      if (t.a === undefined) return null;
      if (!Array.isArray(t.a)) return 'ref.a 必须是数组';
      for (const a of t.a) {
        const e = checkTypeRef(a, depth + 1);
        if (e) return e;
      }
      return null;
    }
    case 'arr':
      return checkTypeRef(t.e, depth + 1);
    case 'union': {
      if (!Array.isArray(t.t) || t.t.length === 0) return 'union.t 必须是非空数组';
      for (const a of t.t) {
        const e = checkTypeRef(a, depth + 1);
        if (e) return e;
      }
      return null;
    }
    case 'obj': {
      if (!Array.isArray(t.p) || t.p.length > MAX_OBJ_PROPS) return 'obj.p 必须是数组且属性数不超过 20';
      for (const p of t.p) {
        if (!p || typeof p !== 'object') return 'obj 属性必须是对象';
        if (!isSafeName(p.n)) return `非法属性名 ${String(p.n)}`;
        if (p.o !== undefined && p.o !== true) return 'obj 属性的 o 只能为 true';
        const e = checkTypeRef(p.t, depth + 1);
        if (e) return e;
      }
      return null;
    }
    case 'fn': {
      if (!Number.isInteger(t.n) || /** @type {number} */ (t.n) < 0 || /** @type {number} */ (t.n) > 64) return 'fn.n 非法';
      if (!Array.isArray(t.p) || t.p.length !== t.n) return 'fn.p 长度必须等于 fn.n';
      for (const a of t.p) {
        const e = checkTypeRef(a, depth + 1);
        if (e) return e;
      }
      return checkTypeRef(t.r, depth + 1);
    }
    default:
      return `未知 TypeRef 种类 ${String(t.k)}`;
  }
}

/** @param {string} n */
export function propertyKeyCode(n) {
  return IDENT_RE.test(n) ? n : JSON.stringify(n);
}

/**
 * TypeRef → TS 类型代码（调用方须先通过 checkTypeRef）。
 * @param {TypeRef} t
 * @returns {string}
 */
export function typeRefToCode(t) {
  switch (t.k) {
    case 'prim':
      return t.n;
    case 'lit':
      return JSON.stringify(t.v);
    case 'ref': {
      const base = `import(${JSON.stringify(t.m)}).${t.n}`;
      return t.a && t.a.length > 0 ? `${base}<${t.a.map(typeRefToCode).join(', ')}>` : base;
    }
    case 'arr':
      return `(${typeRefToCode(t.e)})[]`;
    case 'union':
      return `(${t.t.map(typeRefToCode).join(' | ')})`;
    case 'obj':
      return `{ ${t.p.map((p) => `${propertyKeyCode(p.n)}${p.o ? '?' : ''}: ${typeRefToCode(p.t)}`).join('; ')} }`;
    case 'fn':
      return `((${t.p.map((p, i) => `a${i}: ${typeRefToCode(p)}`).join(', ')}) => ${typeRefToCode(t.r)})`;
  }
}

/**
 * 人类可读的简写（终端展示用）。
 * @param {TypeRef} t
 * @returns {string}
 */
export function typeRefLabel(t) {
  switch (t.k) {
    case 'ref':
      return t.a && t.a.length ? `${t.n}<${t.a.map(typeRefLabel).join(', ')}>` : t.n;
    case 'union':
      return t.t.map(typeRefLabel).join(' | ');
    case 'arr':
      return `${typeRefLabel(t.e)}[]`;
    case 'obj':
      return `{ ${t.p.map((p) => `${p.n}${p.o ? '?' : ''}: ${typeRefLabel(p.t)}`).join('; ')} }`;
    case 'fn':
      return `(${t.p.map(typeRefLabel).join(', ')}) => ${typeRefLabel(t.r)}`;
    default:
      return typeRefToCode(t);
  }
}
