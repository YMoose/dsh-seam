// coupling.json（schemaVersion 2）：快照构建、规范化序列化、结构校验、漂移比对与目标上游包汇总。
// 隐含依赖不写入快照，每次都从源码重新扫描。

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { UnverifiedError } from './errors.mjs';
import { IDENT_RE, MODULE_RE, NAME_RE, isSafeName, packageOfModule } from './sources.mjs';
import { TOOL_VERSION } from './version.mjs';

export { IDENT_RE, NAME_RE, isSafeName };

/**
 * @typedef {{ kind: 'type', module: string, name: string } | { kind: 'event', event: string, param: number }} Anchor
 * @typedef {{ discriminant: { prop: string, values: (string | number | boolean)[] } } | { typeof: string[] }} Narrow
 * @typedef {string | { call: true } | { await: true } | { iter: true } | { index: 'number' | 'string' } | { narrow: Narrow }} Step
 * @typedef {{ kind: 'property' | 'method', name: string, optional?: true }} AugmentationMember
 * @typedef {{ module: string, interface: string, members: string[], file: string }} AnchoredAugmentation
 * @typedef {{ steps: Step[], nonNull: boolean, files: string[] }} SnapshotPath
 * @typedef {{ anchor: Anchor, paths: SnapshotPath[] }} SnapshotAnchor
 * @typedef {import('./extract.mjs').ScanResult} ScanResult
 * @typedef {object} Snapshot
 * @property {number} schemaVersion
 * @property {{ dshSeam: string, typescript: string }} [generator]
 * @property {string} [generatedAt]
 * @property {string} package
 * @property {string[]} [tsconfig]
 * @property {{ packages: string[] }} upstream
 * @property {string[]} imports
 * @property {string[]} declarationFiles
 * @property {{ module: string, interface: string, members: AugmentationMember[], file: string }[]} augmentations
 * @property {AnchoredAugmentation[]} anchoredAugmentations
 * @property {string[]} injectedServices
 * @property {{ declared: string[], undeclared: { name: string, injected: boolean, files: string[] }[] }} contextProperties
 * @property {{ event: string, declared: boolean, files: string[] }[]} hooks
 * @property {Record<string, SnapshotAnchor>} fieldPaths
 */

export const SCHEMA_VERSION = 2;
export const COUPLING_FILE = 'coupling.json';
const PACKAGE_RE = /^@deepseek-ai\/[a-z0-9][a-z0-9._-]*$/;
const TYPEOF_NAMES = ['string', 'number', 'boolean', 'bigint', 'symbol', 'undefined'];
const CORDIS = '@deepseek-ai/cordis';

/** @param {unknown} v */
export const isSafeLiteral = (v) =>
  (typeof v === 'string' && v.length <= 200 && !/[\u0000-\u001f]/.test(v)) ||
  (typeof v === 'number' && Number.isFinite(v)) ||
  typeof v === 'boolean';

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** @param {string[]} list */
const sortedUnique = (list) => [...new Set(list)].sort(cmp);

// ---------- 键与规范化 ----------

/** @param {Anchor} anchor */
export function anchorKey(anchor) {
  if (anchor.kind === 'event') return `event:${anchor.event}:${anchor.param}`;
  return `type:${anchor.module}:${anchor.name}`;
}

/** @param {Anchor} anchor @returns {Anchor} */
function canonicalAnchor(anchor) {
  if (anchor.kind === 'event') return { kind: 'event', event: anchor.event, param: anchor.param };
  return { kind: 'type', module: anchor.module, name: anchor.name };
}

/** @param {Step} step @returns {Step} */
export function canonicalStep(step) {
  if (typeof step === 'string') return step;
  if ('call' in step) return { call: true };
  if ('await' in step) return { await: true };
  if ('iter' in step) return { iter: true };
  if ('index' in step) return { index: step.index };
  const n = step.narrow;
  if ('discriminant' in n) return { narrow: { discriminant: { prop: n.discriminant.prop, values: [...n.discriminant.values] } } };
  return { narrow: { typeof: [...n.typeof] } };
}

/** @param {Step[]} steps */
export function stepsKey(steps) {
  return JSON.stringify(steps.map(canonicalStep));
}

/**
 * 组合锚点与步骤的唯一匹配键（用于 scan 提取与 verify 非空基线精确对齐）。
 * @param {Anchor} anchor
 * @param {Step[]} steps
 */
export function fieldPathKey(anchor, steps) {
  return `${anchorKey(anchor)}\0${stepsKey(steps)}`;
}

/** @param {Step} step */
export function stepLabel(step) {
  if (typeof step === 'string') return IDENT_RE.test(step) ? `.${step}` : `[${JSON.stringify(step)}]`;
  if ('call' in step) return '()';
  if ('await' in step) return '⟨await⟩';
  if ('iter' in step) return '⟨iter⟩';
  if ('index' in step) return `[${step.index}]`;
  const n = step.narrow;
  if ('discriminant' in n) return `⟨${n.discriminant.prop}∈${n.discriminant.values.map((v) => JSON.stringify(v)).join('|')}⟩`;
  return `⟨typeof ${n.typeof.join('|')}⟩`;
}

/** @param {Anchor} anchor */
export function anchorLabel(anchor) {
  if (anchor.kind === 'event') return `事件 ${anchor.event} 参数#${anchor.param}`;
  return `${anchor.module}:${anchor.name}`;
}

/** @param {Anchor} anchor @param {Step[]} steps */
export function pathLabel(anchor, steps) {
  return `${anchorLabel(anchor)}${steps.map(stepLabel).join('')}`;
}

/** @param {{ steps: Step[], nonNull: boolean }} p */
const pathSortKey = (p) => `${stepsKey(p.steps)}\0${p.nonNull ? 1 : 0}`;

// ---------- 构建 ----------

/**
 * 规范化 `augmentations` 清单（按 module/interface/file 合并并去重排序成员）。
 * @param {readonly { module: string, interface: string, members: readonly AugmentationMember[], file: string }[]} list
 */
function normalizeAugmentations(list) {
  /** @type {Map<string, { module: string, interface: string, file: string, members: Map<string, AugmentationMember> }>} */
  const augMap = new Map();
  for (const a of list) {
    const key = `${a.module}\0${a.interface}\0${a.file}`;
    let entry = augMap.get(key);
    if (!entry) {
      entry = { module: a.module, interface: a.interface, file: a.file, members: new Map() };
      augMap.set(key, entry);
    }
    for (const m of a.members) {
      const mk = `${m.name}\0${m.kind}\0${m.optional ? 1 : 0}`;
      entry.members.set(mk, m.optional ? { kind: m.kind, name: m.name, optional: /** @type {true} */ (true) } : { kind: m.kind, name: m.name });
    }
  }
  return [...augMap.values()]
    .map((a) => ({
      module: a.module,
      interface: a.interface,
      members: [...a.members.values()].sort((x, y) => cmp(`${x.name}\0${x.kind}\0${x.optional ? 1 : 0}`, `${y.name}\0${y.kind}\0${y.optional ? 1 : 0}`)),
      file: a.file,
    }))
    .sort((x, y) => cmp(`${x.module}\0${x.interface}\0${x.file}`, `${y.module}\0${y.interface}\0${y.file}`));
}

/**
 * @param {ScanResult} scan
 * @param {{ generatedAt?: string }} [options]
 * @returns {Snapshot}
 */
export function buildSnapshot(scan, options = {}) {
  /** @type {Map<string, { anchor: Anchor, paths: Map<string, { steps: Step[], nonNull: boolean, files: Set<string> }> }>} */
  const fp = new Map();
  for (const c of scan.contacts) {
    const key = anchorKey(c.anchor);
    let entry = fp.get(key);
    if (!entry) {
      entry = { anchor: canonicalAnchor(c.anchor), paths: new Map() };
      fp.set(key, entry);
    }
    const sk = stepsKey(c.steps);
    const p = entry.paths.get(sk);
    if (p) {
      p.nonNull = p.nonNull || c.nonNull;
      p.files.add(c.file);
    } else entry.paths.set(sk, { steps: c.steps.map(canonicalStep), nonNull: c.nonNull, files: new Set([c.file]) });
  }
  /** @type {Record<string, SnapshotAnchor>} */
  const fieldPaths = {};
  for (const key of [...fp.keys()].sort(cmp)) {
    const e = /** @type {NonNullable<ReturnType<typeof fp.get>>} */ (fp.get(key));
    fieldPaths[key] = {
      anchor: e.anchor,
      paths: [...e.paths.values()]
        .map((p) => ({ steps: p.steps, nonNull: p.nonNull, files: sortedUnique([...p.files]) }))
        .sort((a, b) => cmp(pathSortKey(a), pathSortKey(b))),
    };
  }

  /** @type {Map<string, { event: string, declared: boolean, files: Set<string> }>} */
  const hooks = new Map();
  for (const h of scan.hooks) {
    const key = `${h.event}\0${h.declared ? 1 : 0}`;
    const e = hooks.get(key);
    if (e) e.files.add(h.file);
    else hooks.set(key, { event: h.event, declared: h.declared, files: new Set([h.file]) });
  }

  /** @type {Map<string, Set<string>>} */
  const undeclared = new Map();
  for (const u of scan.undeclaredContextProperties) {
    const set = undeclared.get(u.name) ?? new Set();
    set.add(u.file);
    undeclared.set(u.name, set);
  }

  /** @type {Map<string, { module: string, interface: string, file: string, members: Set<string> }>} */
  const anchoredAugMap = new Map();
  for (const a of scan.anchoredAugmentations ?? []) {
    const key = `${a.module}\0${a.interface}\0${a.file}`;
    let entry = anchoredAugMap.get(key);
    if (!entry) {
      entry = { module: a.module, interface: a.interface, file: a.file, members: new Set() };
      anchoredAugMap.set(key, entry);
    }
    entry.members.add(a.member);
  }
  const anchoredAugmentations = [...anchoredAugMap.values()]
    .map((a) => ({ module: a.module, interface: a.interface, members: sortedUnique([...a.members]), file: a.file }))
    .filter((a) => a.members.length > 0)
    .sort((x, y) => cmp(`${x.module}\0${x.interface}\0${x.file}`, `${y.module}\0${y.interface}\0${y.file}`));

  /** @type {Snapshot} */
  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    generator: { dshSeam: TOOL_VERSION, typescript: scan.typescript.version },
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    package: scan.packageName,
    ...(scan.tsconfigs && scan.tsconfigs.length > 0 ? { tsconfig: sortedUnique(scan.tsconfigs) } : {}),
    upstream: { packages: sortedUnique(scan.upstream.packages) },
    imports: sortedUnique(scan.imports),
    declarationFiles: sortedUnique(scan.declarationFiles),
    augmentations: normalizeAugmentations(scan.augmentations),
    anchoredAugmentations,
    injectedServices: sortedUnique(scan.injectedServices),
    contextProperties: {
      declared: sortedUnique(scan.declaredContextProperties),
      undeclared: [...undeclared.keys()].sort(cmp).map((name) => ({
        name,
        injected: scan.injectedServices.includes(name),
        files: sortedUnique([.../** @type {Set<string>} */ (undeclared.get(name))]),
      })),
    },
    hooks: [...hooks.entries()]
      .sort((a, b) => cmp(a[0], b[0]))
      .map(([, h]) => ({ event: h.event, declared: h.declared, files: sortedUnique([...h.files]) })),
    fieldPaths,
  };
  return snapshot;
}

/** @param {Snapshot} snapshot */
export function serializeSnapshot(snapshot) {
  return JSON.stringify(snapshot, null, 2) + '\n';
}

/**
 * 比较内容（忽略 generatedAt 与 generator）。
 * @param {Snapshot} a
 * @param {Snapshot} b
 */
export function sameContent(a, b) {
  /** @param {Snapshot} s */
  const strip = (s) => {
    const { generatedAt: _g, generator: _v, ...rest } = s;
    return JSON.stringify(normalizeLoaded(/** @type {Snapshot} */ (rest)));
  };
  return strip(a) === strip(b);
}

/**
 * 把校验通过的快照规范化为与 buildSnapshot 一致的形态（键序、排序）。
 * @param {Snapshot} s
 * @returns {Snapshot}
 */
function normalizeLoaded(s) {
  /** @type {Record<string, SnapshotAnchor>} */
  const fieldPaths = {};
  for (const key of Object.keys(s.fieldPaths).sort(cmp)) {
    const e = s.fieldPaths[key];
    fieldPaths[key] = {
      anchor: canonicalAnchor(e.anchor),
      paths: e.paths
        .map((p) => ({ steps: p.steps.map(canonicalStep), nonNull: p.nonNull, files: sortedUnique(p.files) }))
        .sort((a, b) => cmp(pathSortKey(a), pathSortKey(b))),
    };
  }
  /** @type {AnchoredAugmentation[]} */
  const anchoredAugmentations = [];
  if (s.anchoredAugmentations.length > 0) {
    /** @type {Map<string, { module: string, interface: string, file: string, members: Set<string> }>} */
    const map = new Map();
    for (const a of s.anchoredAugmentations) {
      const key = `${a.module}\0${a.interface}\0${a.file}`;
      let entry = map.get(key);
      if (!entry) {
        entry = { module: a.module, interface: a.interface, file: a.file, members: new Set() };
        map.set(key, entry);
      }
      for (const m of a.members) entry.members.add(m);
    }
    for (const a of map.values()) {
      const members = sortedUnique([...a.members]);
      if (members.length > 0) anchoredAugmentations.push({ module: a.module, interface: a.interface, members, file: a.file });
    }
    anchoredAugmentations.sort((x, y) => cmp(`${x.module}\0${x.interface}\0${x.file}`, `${y.module}\0${y.interface}\0${y.file}`));
  }
  return {
    schemaVersion: s.schemaVersion,
    package: s.package,
    ...(s.tsconfig && s.tsconfig.length > 0 ? { tsconfig: sortedUnique(s.tsconfig) } : {}),
    upstream: { packages: sortedUnique(s.upstream.packages) },
    imports: sortedUnique(s.imports),
    declarationFiles: sortedUnique(s.declarationFiles),
    augmentations: normalizeAugmentations(s.augmentations),
    anchoredAugmentations,
    injectedServices: sortedUnique(s.injectedServices),
    contextProperties: {
      declared: sortedUnique(s.contextProperties.declared),
      undeclared: [...s.contextProperties.undeclared]
        .sort((a, b) => cmp(a.name, b.name))
        .map((u) => ({ name: u.name, injected: u.injected, files: sortedUnique(u.files) })),
    },
    hooks: s.hooks
      .map((h) => ({ event: h.event, declared: h.declared, files: sortedUnique(h.files) }))
      .sort((a, b) => cmp(`${a.event}\0${a.declared ? 1 : 0}`, `${b.event}\0${b.declared ? 1 : 0}`)),
    fieldPaths,
  };
}

/**
 * 从快照（及可选补充包清单）汇总参与验证所需的全部 `@deepseek-ai/*` 上游包名。
 * @param {Snapshot} snapshot
 * @param {readonly string[]} [extraPackages]
 * @returns {string[]}
 */
export function requiredPackages(snapshot, extraPackages = []) {
  /** @type {Set<string>} */
  const pkgs = new Set(snapshot.upstream.packages);
  for (const m of snapshot.imports) {
    const p = packageOfModule(m);
    if (p) pkgs.add(p);
  }
  for (const a of snapshot.augmentations) {
    const p = packageOfModule(a.module);
    if (p) pkgs.add(p);
  }
  for (const a of snapshot.anchoredAugmentations) {
    const p = packageOfModule(a.module);
    if (p) pkgs.add(p);
  }
  for (const entry of Object.values(snapshot.fieldPaths)) {
    if (entry.anchor.kind === 'type') {
      const p = packageOfModule(entry.anchor.module);
      if (p) pkgs.add(p);
    } else {
      pkgs.add(CORDIS);
    }
  }
  if (snapshot.hooks.length > 0 || snapshot.contextProperties.declared.length > 0 || snapshot.contextProperties.undeclared.length > 0) {
    pkgs.add(CORDIS);
  }
  for (const p of extraPackages) {
    if (PACKAGE_RE.test(p)) pkgs.add(p);
  }
  return [...pkgs].sort(cmp);
}

// ---------- 读取与校验 ----------

/**
 * 读取原始 JSON（不做结构校验）；文件不存在返回 null；语法损坏 → exit 2。
 * @param {string} root
 * @returns {unknown}
 */
export function readRawSnapshot(root) {
  const file = join(root, COUPLING_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UnverifiedError(`${COUPLING_FILE} 语法损坏：${/** @type {Error} */ (err).message}`, {
      hint: `请修复该文件，或删除后运行 scan --write 重新生成`,
    });
  }
}

/**
 * 核对快照的 schemaVersion：
 * - 非法或高于当前支持版本（> 2）→ 无论读写一律拒绝（exit 2）；
 * - 缺失或低于当前支持版本（< 2）：默认拒绝（exit 2，提示用 `scan --write` 迁移）；
 *   传 `allowLegacy: true`（仅 `scan --write` 使用）时允许原地迁移覆写。
 * @param {unknown} raw
 * @param {{ allowLegacy?: boolean }} [options]
 */
export function checkSchemaVersion(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UnverifiedError(`${COUPLING_FILE} 不是合法对象`);
  }
  const v = /** @type {Record<string, unknown>} */ (raw).schemaVersion;
  if (v === undefined) {
    if (options.allowLegacy) return 0;
    throw new UnverifiedError(`${COUPLING_FILE} 缺少 schemaVersion（当前支持版本 ${SCHEMA_VERSION}）`, {
      hint: '请重新运行 scan --write 迁移为当前格式',
    });
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new UnverifiedError(`${COUPLING_FILE} 的 schemaVersion 非法：${JSON.stringify(v)}`);
  }
  if (v > SCHEMA_VERSION) {
    throw new UnverifiedError(`${COUPLING_FILE} 的 schemaVersion ${v} 高于当前工具支持的 ${SCHEMA_VERSION}`, {
      hint: '请升级 dsh-seam 后再执行',
    });
  }
  if (v < SCHEMA_VERSION) {
    if (options.allowLegacy) return v;
    throw new UnverifiedError(`${COUPLING_FILE} 的旧版格式（schemaVersion ${v}）与当前支持版本 ${SCHEMA_VERSION} 不兼容`, {
      hint: '请重新运行 scan --write 迁移为当前格式',
    });
  }
  return v;
}

/**
 * 读取并校验快照；不存在返回 null。
 * @param {string} root
 * @returns {Snapshot | null}
 */
export function loadSnapshot(root) {
  const raw = readRawSnapshot(root);
  if (raw === null) return null;
  return validateSnapshot(raw);
}

/**
 * 结构与白名单校验；失败 → exit 2。
 * @param {unknown} raw
 * @returns {Snapshot}
 */
export function validateSnapshot(raw) {
  const version = checkSchemaVersion(raw);
  const o = /** @type {Record<string, unknown>} */ (raw);
  /** @param {string} where @param {string} msg @returns {never} */
  const fail = (where, msg) => {
    throw new UnverifiedError(`${COUPLING_FILE} 校验失败：${where}：${msg}`, { hint: '请修复该文件，或重新运行 scan --write' });
  };
  /** @param {unknown} v @param {string} where */
  const obj = (v, where) => {
    if (v === undefined) fail(where, '缺少必需对象');
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, '必须是对象');
    return /** @type {Record<string, unknown>} */ (v);
  };
  /** @param {unknown} v @param {string} where */
  const arr = (v, where) => {
    if (v === undefined) fail(where, '缺少必需数组');
    if (!Array.isArray(v)) fail(where, '必须是数组');
    return /** @type {unknown[]} */ (v);
  };
  /** @param {unknown} v @param {string} where @param {(s: string) => boolean} ok @returns {string[]} */
  const strings = (v, where, ok) =>
    arr(v, where).map((s, i) => {
      if (typeof s !== 'string' || !ok(s)) fail(`${where}[${i}]`, `非法取值 ${JSON.stringify(s)}`);
      return /** @type {string} */ (s);
    });
  /** @param {string} s */
  const safePath = (s) =>
    s.length > 0 && s.length <= 500 && !isAbsolute(s) && !s.startsWith('/') && !s.includes('\\') && !s.split('/').includes('..') && !/[\u0000-\u001f]/.test(s);
  /** @param {unknown} v @param {string} where */
  const bool = (v, where) => {
    if (v === undefined) fail(where, '缺少必需布尔值');
    if (typeof v !== 'boolean') fail(where, '必须是布尔值');
    return /** @type {boolean} */ (v);
  };

  if (o.fieldPaths === undefined) fail('fieldPaths', '缺少 fieldPaths 对象');
  const fpRaw = obj(o.fieldPaths, 'fieldPaths');

  /** @param {unknown} v @param {string} where @returns {Anchor} */
  const anchor = (v, where) => {
    const a = obj(v, where);
    if (a.kind === 'event') {
      if (typeof a.event !== 'string' || !NAME_RE.test(a.event)) fail(`${where}.event`, `非法事件名 ${JSON.stringify(a.event)}`);
      if (typeof a.param !== 'number' || !Number.isInteger(a.param) || a.param < 0 || a.param > 64) fail(`${where}.param`, '非法参数序号');
      return { kind: 'event', event: /** @type {string} */ (a.event), param: /** @type {number} */ (a.param) };
    }
    if (a.kind === 'type') {
      if (typeof a.module !== 'string' || !MODULE_RE.test(a.module)) fail(`${where}.module`, `非法模块名 ${JSON.stringify(a.module)}`);
      if (typeof a.name !== 'string' || !IDENT_RE.test(a.name)) fail(`${where}.name`, `非法类型名 ${JSON.stringify(a.name)}`);
      return { kind: 'type', module: /** @type {string} */ (a.module), name: /** @type {string} */ (a.name) };
    }
    return fail(`${where}.kind`, `未知锚点种类 ${JSON.stringify(a.kind)}`);
  };

  /** @param {unknown} v @param {string} where @returns {Step} */
  const step = (v, where) => {
    if (typeof v === 'string') {
      if (!isSafeName(v)) fail(where, `非法属性名 ${JSON.stringify(v)}`);
      return v;
    }
    const s = obj(v, where);
    const keys = Object.keys(s);
    if (keys.length !== 1) fail(where, '步骤对象必须恰有一个键');
    if ('call' in s) {
      if (s.call !== true) fail(where, 'call 只能为 true');
      return { call: true };
    }
    if ('await' in s) {
      if (s.await !== true) fail(where, 'await 只能为 true');
      return { await: true };
    }
    if ('iter' in s) {
      if (s.iter !== true) fail(where, 'iter 只能为 true');
      return { iter: true };
    }
    if ('index' in s) {
      if (s.index !== 'number' && s.index !== 'string') fail(where, 'index 只能为 number 或 string');
      return { index: /** @type {'number' | 'string'} */ (s.index) };
    }
    if ('narrow' in s) {
      const n = obj(s.narrow, `${where}.narrow`);
      const nk = Object.keys(n);
      if (nk.length !== 1) fail(`${where}.narrow`, '必须恰有一个键');
      if ('discriminant' in n) {
        const d = obj(n.discriminant, `${where}.narrow.discriminant`);
        if (typeof d.prop !== 'string' || !isSafeName(d.prop)) fail(`${where}.narrow.discriminant.prop`, '非法属性名');
        const values = arr(d.values, `${where}.narrow.discriminant.values`);
        if (values.length === 0 || !values.every(isSafeLiteral)) fail(`${where}.narrow.discriminant.values`, '必须是非空的合法字面量数组');
        return { narrow: { discriminant: { prop: /** @type {string} */ (d.prop), values: /** @type {(string | number | boolean)[]} */ (values) } } };
      }
      if ('typeof' in n) {
        const list = arr(n.typeof, `${where}.narrow.typeof`);
        if (list.length === 0 || !list.every((x) => typeof x === 'string' && TYPEOF_NAMES.includes(x))) fail(`${where}.narrow.typeof`, '非法取值');
        return { narrow: { typeof: /** @type {string[]} */ (list) } };
      }
      return fail(`${where}.narrow`, `未知收窄种类 ${nk[0]}`);
    }
    return fail(where, `未知步骤种类 ${keys[0]}`);
  };

  /** @type {Record<string, SnapshotAnchor>} */
  const fieldPaths = {};
  for (const [key, value] of Object.entries(fpRaw)) {
    const where = `fieldPaths[${JSON.stringify(key)}]`;
    const e = obj(value, where);
    const a = anchor(e.anchor, `${where}.anchor`);
    if (anchorKey(a) !== key) fail(where, `锚点键与 anchor 不一致（应为 ${JSON.stringify(anchorKey(a))}）`);
    const paths = arr(e.paths, `${where}.paths`).map((p, i) => {
      const pw = `${where}.paths[${i}]`;
      const po = obj(p, pw);
      const steps = arr(po.steps, `${pw}.steps`).map((s, j) => step(s, `${pw}.steps[${j}]`));
      if (steps.length === 0) fail(`${pw}.steps`, '不能为空');
      const nonNull = bool(po.nonNull, `${pw}.nonNull`);
      return { steps, nonNull, files: strings(po.files, `${pw}.files`, safePath) };
    });
    fieldPaths[key] = { anchor: a, paths };
  }

  if (o.package === undefined) fail('package', '缺少必需字符串');
  if (typeof o.package !== 'string') fail('package', '必须是字符串');
  const upstreamRaw = obj(o.upstream, 'upstream');
  const cpRaw = obj(o.contextProperties, 'contextProperties');

  /** @type {string[] | undefined} */
  let tsconfig;
  if (o.tsconfig !== undefined) {
    const list = strings(o.tsconfig, 'tsconfig', safePath);
    if (list.length === 0) fail('tsconfig', '显式 tsconfig 数组不能为空');
    tsconfig = list;
  }

  const anchoredAugmentations = arr(o.anchoredAugmentations, 'anchoredAugmentations').map((v, i) => {
    const w = `anchoredAugmentations[${i}]`;
    const a = obj(v, w);
    if (typeof a.module !== 'string' || !MODULE_RE.test(a.module)) fail(`${w}.module`, '非法模块名');
    if (typeof a.interface !== 'string' || !IDENT_RE.test(a.interface)) fail(`${w}.interface`, '非法接口名');
    if (typeof a.file !== 'string' || !safePath(a.file)) fail(`${w}.file`, '非法文件路径');
    const members = strings(a.members, `${w}.members`, isSafeName);
    if (members.length === 0) fail(`${w}.members`, '不能为空');
    return { module: /** @type {string} */ (a.module), interface: /** @type {string} */ (a.interface), members, file: /** @type {string} */ (a.file) };
  });

  /** @type {Snapshot} */
  const snapshot = {
    schemaVersion: version,
    package: o.package,
    ...(tsconfig ? { tsconfig } : {}),
    upstream: {
      packages: strings(upstreamRaw.packages, 'upstream.packages', (s) => PACKAGE_RE.test(s)),
    },
    imports: strings(o.imports, 'imports', (s) => MODULE_RE.test(s)),
    declarationFiles: strings(o.declarationFiles, 'declarationFiles', (s) => safePath(s) && /\.d\.(ts|mts|cts)$/.test(s)),
    augmentations: arr(o.augmentations, 'augmentations').map((v, i) => {
      const w = `augmentations[${i}]`;
      const a = obj(v, w);
      if (typeof a.module !== 'string' || !MODULE_RE.test(a.module)) fail(`${w}.module`, '非法模块名');
      if (typeof a.interface !== 'string' || !IDENT_RE.test(a.interface)) fail(`${w}.interface`, '非法接口名');
      if (typeof a.file !== 'string' || !safePath(a.file)) fail(`${w}.file`, '非法文件路径');
      const members = arr(a.members, `${w}.members`).map((m, j) => {
        const mw = `${w}.members[${j}]`;
        const mo = obj(m, mw);
        if (mo.kind !== 'property' && mo.kind !== 'method') fail(`${mw}.kind`, '只能为 property 或 method');
        if (typeof mo.name !== 'string' || !isSafeName(mo.name)) fail(`${mw}.name`, '非法成员名');
        if (mo.optional !== undefined && mo.optional !== true) fail(`${mw}.optional`, '只能为 true');
        const kind = /** @type {'property' | 'method'} */ (mo.kind);
        const name = /** @type {string} */ (mo.name);
        return mo.optional ? { kind, name, optional: /** @type {true} */ (true) } : { kind, name };
      });
      return { module: /** @type {string} */ (a.module), interface: /** @type {string} */ (a.interface), members, file: /** @type {string} */ (a.file) };
    }),
    anchoredAugmentations,
    injectedServices: strings(o.injectedServices, 'injectedServices', isSafeName),
    contextProperties: {
      declared: strings(cpRaw.declared, 'contextProperties.declared', isSafeName),
      undeclared: arr(cpRaw.undeclared, 'contextProperties.undeclared').map((v, i) => {
        const w = `contextProperties.undeclared[${i}]`;
        const u = obj(v, w);
        if (typeof u.name !== 'string' || !isSafeName(u.name)) fail(`${w}.name`, '非法属性名');
        return { name: /** @type {string} */ (u.name), injected: bool(u.injected, `${w}.injected`), files: strings(u.files, `${w}.files`, safePath) };
      }),
    },
    hooks: arr(o.hooks, 'hooks').map((v, i) => {
      const w = `hooks[${i}]`;
      const h = obj(v, w);
      if (typeof h.event !== 'string' || !NAME_RE.test(h.event)) fail(`${w}.event`, '非法事件名');
      return { event: /** @type {string} */ (h.event), declared: bool(h.declared, `${w}.declared`), files: strings(h.files, `${w}.files`, safePath) };
    }),
    fieldPaths,
  };
  if (o.generator !== undefined) {
    const g = obj(o.generator, 'generator');
    if (typeof g.dshSeam !== 'string') fail('generator.dshSeam', '必须是字符串');
    if (typeof g.typescript !== 'string') fail('generator.typescript', '必须是字符串');
    snapshot.generator = { dshSeam: g.dshSeam, typescript: g.typescript };
  }
  if (o.generatedAt !== undefined) {
    if (typeof o.generatedAt !== 'string') fail('generatedAt', '必须是字符串');
    snapshot.generatedAt = /** @type {string} */ (o.generatedAt);
  }
  return snapshot;
}

// ---------- 漂移比对 ----------

/**
 * @typedef {{ section: string, added: string[], removed: string[] }} SectionDiff
 */

/**
 * 仅比对快照与纯源码 AST 提取的与上游版本无关的结构字段（`declarationFiles`、`imports`、`augmentations`），
 * 供快照模式 `verify` 拦截源码结构漂移而不误伤「仅升级本地 node_modules、未改源码」的离线验证路径。
 * @param {Snapshot} disk
 * @param {{ declarationFiles: string[], imports: string[], augmentations: { module: string, interface: string, members: AugmentationMember[], file: string }[] }} structure
 * @returns {SectionDiff[]}
 */
export function diffSourceStructure(disk, structure) {
  const a = normalizeLoaded(disk);
  const freshImports = sortedUnique(structure.imports);
  const freshDeclFiles = sortedUnique(structure.declarationFiles);
  const freshAugs = normalizeAugmentations(structure.augmentations);
  /** @type {SectionDiff[]} */
  const out = [];
  /**
   * @param {string} name
   * @param {{ key: string, label: string }[]} before
   * @param {{ key: string, label: string }[]} after
   */
  const section = (name, before, after) => {
    const bk = new Set(before.map((x) => x.key));
    const ak = new Set(after.map((x) => x.key));
    const added = after.filter((x) => !bk.has(x.key)).map((x) => x.label);
    const removed = before.filter((x) => !ak.has(x.key)).map((x) => x.label);
    if (added.length || removed.length) out.push({ section: name, added, removed });
  };
  /** @param {string[]} list */
  const plain = (list) => list.map((s) => ({ key: s, label: s }));
  /** @param {readonly { module: string, interface: string, members: readonly AugmentationMember[], file: string }[]} list */
  const augs = (list) =>
    list.flatMap((g) =>
      g.members
        .map((m) => ({
          key: JSON.stringify([g.module, g.interface, g.file, m]),
          label: `${g.module} ${g.interface}.${m.name}${m.optional ? '?' : ''} (${m.kind}) @ ${g.file}`,
        }))
        .concat(g.members.length === 0 ? [{ key: JSON.stringify([g.module, g.interface, g.file]), label: `${g.module} ${g.interface} @ ${g.file}` }] : []),
    );

  section('declarationFiles', plain(a.declarationFiles), plain(freshDeclFiles));
  section('imports', plain(a.imports), plain(freshImports));
  section('augmentations', augs(a.augmentations), augs(freshAugs));
  return out;
}

/**
 * 按区块列出新增与删除的条目（忽略 generatedAt 与 generator）。
 * @param {Snapshot} disk
 * @param {Snapshot} fresh
 * @returns {SectionDiff[]}
 */
export function diffSnapshots(disk, fresh) {
  const a = normalizeLoaded(disk);
  const b = normalizeLoaded(fresh);
  /** @type {SectionDiff[]} */
  const out = [];
  /**
   * @param {string} section
   * @param {{ key: string, label: string }[]} before
   * @param {{ key: string, label: string }[]} after
   */
  const section = (section, before, after) => {
    const bk = new Set(before.map((x) => x.key));
    const ak = new Set(after.map((x) => x.key));
    const added = after.filter((x) => !bk.has(x.key)).map((x) => x.label);
    const removed = before.filter((x) => !ak.has(x.key)).map((x) => x.label);
    if (added.length || removed.length) out.push({ section, added, removed });
  };
  /** @param {string[]} list */
  const plain = (list) => list.map((s) => ({ key: s, label: s }));
  /** @param {string[]} files */
  const at = (files) => (files.length ? ` @ ${files.join(', ')}` : '');

  section('package', plain([a.package]), plain([b.package]));
  section('tsconfig', plain(a.tsconfig ?? []), plain(b.tsconfig ?? []));
  section('upstream.packages', plain(a.upstream.packages), plain(b.upstream.packages));
  section('imports', plain(a.imports), plain(b.imports));
  section('declarationFiles', plain(a.declarationFiles), plain(b.declarationFiles));
  /** @param {Snapshot} s */
  const augs = (s) =>
    s.augmentations.flatMap((g) =>
      g.members
        .map((m) => ({
          key: JSON.stringify([g.module, g.interface, g.file, m]),
          label: `${g.module} ${g.interface}.${m.name}${m.optional ? '?' : ''} (${m.kind}) @ ${g.file}`,
        }))
        .concat(g.members.length === 0 ? [{ key: JSON.stringify([g.module, g.interface, g.file]), label: `${g.module} ${g.interface} @ ${g.file}` }] : []),
    );
  section('augmentations', augs(a), augs(b));
  /** @param {Snapshot} s */
  const anchoredAugs = (s) =>
    s.anchoredAugmentations.flatMap((g) =>
      g.members.map((m) => ({
        key: JSON.stringify([g.module, g.interface, g.file, m]),
        label: `${g.module}#${g.interface}.${m} @ ${g.file}`,
      })),
    );
  section('anchoredAugmentations', anchoredAugs(a), anchoredAugs(b));
  section('injectedServices', plain(a.injectedServices), plain(b.injectedServices));
  section('contextProperties.declared', plain(a.contextProperties.declared), plain(b.contextProperties.declared));
  /** @param {Snapshot} s */
  const und = (s) => s.contextProperties.undeclared.map((u) => ({ key: JSON.stringify(u), label: `${u.name}${u.injected ? '（inject 已声明）' : ''}${at(u.files)}` }));
  section('contextProperties.undeclared', und(a), und(b));
  /** @param {Snapshot} s */
  const hk = (s) =>
    s.hooks.map((h) => ({
      key: JSON.stringify(h),
      label: `${h.event}${h.declared ? '' : '（Events 未声明）'}${at(h.files)}`,
    }));
  section('hooks', hk(a), hk(b));
  /** @param {Snapshot} s */
  const fps = (s) =>
    Object.entries(s.fieldPaths).flatMap(([key, e]) =>
      e.paths.map((p) => ({ key: JSON.stringify([key, p]), label: `${pathLabel(e.anchor, p.steps)}${p.nonNull ? ' [nonNull]' : ''}${at(p.files)}` })),
    );
  section('fieldPaths', fps(a), fps(b));
  return out;
}
