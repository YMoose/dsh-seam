// 最小 SemVer 实现：parse / compare / 范围解析 / satisfies。
// 范围语义固定为 node-semver 的 includePrerelease=true（DSH 的 `<0.3.0-0` 写法即按此设计）。

/**
 * @typedef {{ major: number, minor: number, patch: number, prerelease: (string | number)[], raw: string }} SemVer
 * @typedef {{ op: '<' | '<=' | '>' | '>=' | '=', version: SemVer }} Comparator
 */

const VERSION_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * 解析精确版本号；非法时返回 null。
 * @param {string} input
 * @returns {SemVer | null}
 */
export function parseVersion(input) {
  if (typeof input !== 'string') return null;
  const m = VERSION_RE.exec(input.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [],
    raw: input.trim(),
  };
}

/** @param {string} input */
export function isExactVersion(input) {
  return parseVersion(input) !== null;
}

/**
 * @param {SemVer} a
 * @param {SemVer} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
  for (const key of /** @type {const} */ (['major', 'minor', 'patch'])) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const pa = a.prerelease;
  const pb = b.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** @param {number} major @param {number} minor @param {number} patch @param {(string|number)[]} [pre] @returns {SemVer} */
function mk(major, minor, patch, pre = []) {
  const raw = `${major}.${minor}.${patch}${pre.length ? '-' + pre.join('.') : ''}`;
  return { major, minor, patch, prerelease: pre, raw };
}

const ZERO = [0];

const PARTIAL_RE =
  /^v?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * @typedef {{ major: number | null, minor: number | null, patch: number | null, pre: (string|number)[] }} Partial
 */

/** @param {string} text @returns {Partial} */
function parsePartial(text) {
  if (text === '' || text === '*' || text === 'x' || text === 'X') return { major: null, minor: null, patch: null, pre: [] };
  const m = PARTIAL_RE.exec(text);
  if (!m) throw new SyntaxError(`非法版本：${text}`);
  /** @param {string | undefined} s */
  const num = (s) => (s === undefined || /^[xX*]$/.test(s) ? null : Number(s));
  let major = num(m[1]);
  let minor = major === null ? null : num(m[2]);
  let patch = minor === null ? null : num(m[3]);
  if (m[4] && patch === null) throw new SyntaxError(`非法版本：${text}`);
  const pre = m[4] ? m[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [];
  return { major, minor, patch, pre };
}

/**
 * 把单个带运算符的项展开为比较器（includePrerelease 语义）。
 * @param {string} op
 * @param {Partial} p
 * @returns {Comparator[]}
 */
function desugar(op, p) {
  const { major: M, minor: m, patch: pt, pre } = p;
  if (op === '^') {
    if (M === null) return [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
    if (m === null) return [{ op: '>=', version: mk(M, 0, 0, ZERO) }, { op: '<', version: mk(M + 1, 0, 0, ZERO) }];
    if (pt === null) {
      if (M === 0) return [{ op: '>=', version: mk(0, m, 0, ZERO) }, { op: '<', version: mk(0, m + 1, 0, ZERO) }];
      return [{ op: '>=', version: mk(M, m, 0, ZERO) }, { op: '<', version: mk(M + 1, 0, 0, ZERO) }];
    }
    const low = mk(M, m, pt, pre);
    if (M !== 0) return [{ op: '>=', version: low }, { op: '<', version: mk(M + 1, 0, 0, ZERO) }];
    if (m !== 0) return [{ op: '>=', version: low }, { op: '<', version: mk(0, m + 1, 0, ZERO) }];
    return [{ op: '>=', version: low }, { op: '<', version: mk(0, 0, pt + 1, ZERO) }];
  }
  if (op === '~') {
    if (M === null) return [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
    if (m === null) return [{ op: '>=', version: mk(M, 0, 0, ZERO) }, { op: '<', version: mk(M + 1, 0, 0, ZERO) }];
    const low = pt === null ? mk(M, m, 0, ZERO) : mk(M, m, pt, pre);
    return [{ op: '>=', version: low }, { op: '<', version: mk(M, m + 1, 0, ZERO) }];
  }
  if (op === '' || op === '=') {
    if (M === null) return [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
    if (m === null) return [{ op: '>=', version: mk(M, 0, 0, ZERO) }, { op: '<', version: mk(M + 1, 0, 0, ZERO) }];
    if (pt === null) return [{ op: '>=', version: mk(M, m, 0, ZERO) }, { op: '<', version: mk(M, m + 1, 0, ZERO) }];
    return [{ op: '=', version: mk(M, m, pt, pre) }];
  }
  if (M === null) {
    // `>*` / `<*` 不可满足；`>=*` / `<=*` 等价于任意
    if (op === '<' || op === '>') return [{ op: '<', version: mk(0, 0, 0, ZERO) }];
    return [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
  }
  if (pt !== null && m !== null) {
    return [{ op: /** @type {Comparator['op']} */ (op), version: mk(M, m, pt, pre) }];
  }
  // 部分版本：按 x-range 上下界换算
  const nextUp = m === null ? mk(M + 1, 0, 0, ZERO) : mk(M, m + 1, 0, ZERO);
  const floor = mk(M, m ?? 0, 0, ZERO);
  switch (op) {
    case '>':
      return [{ op: '>=', version: nextUp }];
    case '>=':
      return [{ op: '>=', version: floor }];
    case '<':
      return [{ op: '<', version: floor }];
    case '<=':
      return [{ op: '<', version: nextUp }];
  }
  throw new SyntaxError(`非法运算符：${op}`);
}

/**
 * 解析版本范围为比较器集合的析取（`||`）；非法时抛 SyntaxError。
 * @param {string} range
 * @returns {Comparator[][]}
 */
export function parseRange(range) {
  if (typeof range !== 'string') throw new SyntaxError('版本范围必须是字符串');
  const parts = range.split('||');
  return parts.map((part) => {
    const set = part.trim();
    if (parts.length > 1 && set === '') throw new SyntaxError(`版本范围存在空的 || 分支：${range}`);
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set);
    if (hyphen) {
      const lo = parsePartial(hyphen[1]);
      const hi = parsePartial(hyphen[2]);
      /** @type {Comparator[]} */
      const out = [];
      if (lo.major !== null) {
        out.push({ op: '>=', version: lo.patch !== null && lo.minor !== null ? mk(lo.major, lo.minor, lo.patch, lo.pre) : mk(lo.major, lo.minor ?? 0, 0, ZERO) });
      }
      if (hi.major !== null) {
        if (hi.minor === null) out.push({ op: '<', version: mk(hi.major + 1, 0, 0, ZERO) });
        else if (hi.patch === null) out.push({ op: '<', version: mk(hi.major, hi.minor + 1, 0, ZERO) });
        else out.push({ op: '<=', version: mk(hi.major, hi.minor, hi.patch, hi.pre) });
      }
      return out.length ? out : [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
    }
    const normalized = set.replace(/(<=|>=|<|>|=|~>?|\^)\s+/g, '$1');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [{ op: '>=', version: mk(0, 0, 0, ZERO) }];
    return tokens.flatMap((tok) => {
      const m = /^(<=|>=|<|>|=|~>?|\^)?(.*)$/.exec(tok);
      if (!m) throw new SyntaxError(`非法范围项：${tok}`);
      const op = (m[1] ?? '').replace('~>', '~');
      if (m[2] === '' && op !== '') throw new SyntaxError(`非法范围项：${tok}`);
      return desugar(op, parsePartial(m[2]));
    });
  });
}

/** @param {string} range */
export function isValidRange(range) {
  try {
    parseRange(range);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {SemVer} v
 * @param {Comparator} c
 */
function test(v, c) {
  const r = compareVersions(v, c.version);
  switch (c.op) {
    case '<':
      return r < 0;
    case '<=':
      return r <= 0;
    case '>':
      return r > 0;
    case '>=':
      return r >= 0;
    case '=':
      return r === 0;
  }
}

/**
 * includePrerelease 语义下判断版本是否落在范围内。范围非法时抛 SyntaxError。
 * @param {string | SemVer} version
 * @param {string} range
 */
export function satisfies(version, range) {
  const v = typeof version === 'string' ? parseVersion(version) : version;
  if (!v) throw new SyntaxError(`非法版本：${String(version)}`);
  return parseRange(range).some((set) => set.every((c) => test(v, c)));
}
