// 探针合成、隔离编译与诊断归因。
// 根据校验通过的 Snapshot 在内存中合成虚拟探针（不写盘），
// 编译后按行号将每条诊断归因到具体的 import / augmentation / anchor / contact / hook；
// 无法归因的诊断或全局/选项诊断一律按工具异常返回 exit 2。

import { resolve } from 'node:path';
import { anchorKey, anchorLabel, pathLabel, stepsKey, validateSnapshot } from './coupling.mjs';
import { createVirtualHost, findPackageDir, isPluginSourcePath } from './env.mjs';
import { UnverifiedError } from './errors.mjs';
import { packageOfModule, relPath } from './sources.mjs';
import { IDENT_RE, canonicalTypeRef, propertyKeyCode, typeRefLabel, typeRefToCode } from './typeref.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./coupling.mjs').Snapshot} Snapshot */
/** @typedef {import('./extract.mjs').Anchor} Anchor */
/** @typedef {import('./extract.mjs').Step} Step */
/** @typedef {import('./extract.mjs').ScanResult} ScanResult */
/** @typedef {import('./typeref.mjs').TypeRef} TypeRef */

/**
 * @typedef {{ contacts: Map<string, string[]>, hooks: Map<string, string[]> }} SiteIndex
 * @typedef {'import' | 'augmentation' | 'anchor' | 'contact' | 'hook' | 'declaration'} ProbeKind
 * @typedef {{ kind: ProbeKind, label: string, sites: string[], nonNull?: boolean }} ProbeEntry
 * @typedef {{ kind: ProbeKind, label: string, sites: string[], code: number, message: string, nonNull?: boolean }} ProbeViolation
 * @typedef {{ imports: number, augmentations: number, contacts: number, hooks: number, total: number }} ProbeCounts
 * @typedef {{ code: string, lineMap: Map<number, ProbeEntry>, counts: ProbeCounts }} SynthesizedProbe
 * @typedef {{ counts: ProbeCounts, violations: ProbeViolation[], probeCode: string }} ProbeResult
 */

const CORDIS = '@deepseek-ai/cordis';

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 收集 TypeRef 中引用的全部 `@deepseek-ai/*` 包名。
 * @param {TypeRef} t
 * @param {Set<string>} out
 */
function collectTypeRefPackages(t, out) {
  switch (t.k) {
    case 'ref': {
      const pkg = packageOfModule(t.m);
      if (pkg) out.add(pkg);
      if (t.a) for (const a of t.a) collectTypeRefPackages(a, out);
      return;
    }
    case 'arr':
      collectTypeRefPackages(t.e, out);
      return;
    case 'union':
      for (const m of t.t) collectTypeRefPackages(m, out);
      return;
    case 'obj':
      for (const p of t.p) collectTypeRefPackages(p.t, out);
      return;
    case 'fn':
      for (const p of t.p) collectTypeRefPackages(p, out);
      collectTypeRefPackages(t.r, out);
      return;
    default:
      return;
  }
}

/**
 * 汇总快照中所有静态耦合面引用到的 `@deepseek-ai/*` 包名（不含子路径、已排序）。
 * @param {Snapshot} snapshot
 * @param {string[]} [extraPackages]
 * @returns {string[]}
 */
export function requiredPackages(snapshot, extraPackages = []) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const p of snapshot.upstream.packages) out.add(p);
  for (const p of extraPackages) out.add(p);
  for (const m of snapshot.imports) {
    const pkg = packageOfModule(m);
    if (pkg) out.add(pkg);
  }
  for (const a of snapshot.augmentations) {
    const pkg = packageOfModule(a.module);
    if (pkg) out.add(pkg);
    for (const m of a.members) collectTypeRefPackages(m.type, out);
  }
  for (const entry of Object.values(snapshot.fieldPaths)) {
    if (entry.anchor.kind === 'event') {
      out.add(CORDIS);
    } else {
      const pkg = packageOfModule(entry.anchor.module);
      if (pkg) out.add(pkg);
      if (entry.anchor.args) for (const a of entry.anchor.args) collectTypeRefPackages(a, out);
    }
    for (const p of entry.paths) {
      for (const s of p.steps) {
        if (typeof s === 'object' && 'call' in s) {
          for (const arg of s.call) collectTypeRefPackages(arg, out);
        }
      }
    }
  }
  for (const h of snapshot.hooks) {
    if (!h.declared) continue;
    out.add(CORDIS);
    for (const p of h.params) if (p) collectTypeRefPackages(p, out);
  }
  if (snapshot.contextProperties.declared.length > 0) out.add(CORDIS);
  return [...out].sort(cmp);
}

/**
 * 从扫描结果建立 contact / hook 到 `file:line` 位置的索引（仅用于展示定位）。
 * @param {ScanResult} scan
 * @returns {SiteIndex}
 */
export function buildSiteIndex(scan) {
  /** @type {Map<string, Set<string>>} */
  const cMap = new Map();
  for (const c of scan.contacts) {
    const key = `${anchorKey(c.anchor)}\0${stepsKey(c.steps)}`;
    const set = cMap.get(key) ?? new Set();
    set.add(`${c.file}:${c.line}`);
    cMap.set(key, set);
  }
  /** @type {Map<string, Set<string>>} */
  const hMap = new Map();
  for (const h of scan.hooks) {
    const params = h.params.map((p) => (p ? canonicalTypeRef(p) : null));
    const key = `${h.event}\0${JSON.stringify(params)}`;
    const set = hMap.get(key) ?? new Set();
    set.add(`${h.file}:${h.line}`);
    hMap.set(key, set);
  }
  /** @param {Map<string, Set<string>>} m */
  const freeze = (m) => {
    /** @type {Map<string, string[]>} */
    const out = new Map();
    for (const [k, s] of m) out.set(k, [...s].sort(cmp));
    return out;
  };
  return { contacts: freeze(cMap), hooks: freeze(hMap) };
}

/** @param {string} expr @param {string} name */
function propAccess(expr, name) {
  return IDENT_RE.test(name) ? `${expr}.${name}` : `${expr}[${JSON.stringify(name)}]`;
}

/** @param {string} expr @param {'null' | 'undefined' | 'both'} kind */
function nonNullGuard(expr, kind) {
  if (kind === 'null') return `if (${expr} === null) return;`;
  if (kind === 'undefined') return `if (${expr} === undefined) return;`;
  return `if (${expr} == null) return;`;
}

/** @param {TypeRef[]} args */
function callArgsCode(args) {
  return args.map((t) => `__v<${typeRefToCode(t)}>()`).join(', ');
}

/** @param {Anchor} anchor */
function anchorTypeCode(anchor) {
  if (anchor.kind === 'event') {
    return `Parameters<import(${JSON.stringify(CORDIS)}).Events[${JSON.stringify(anchor.event)}]>[${anchor.param}]`;
  }
  const base = `import(${JSON.stringify(anchor.module)}).${anchor.name}`;
  return anchor.args && anchor.args.length > 0 ? `${base}<${anchor.args.map(typeRefToCode).join(', ')}>` : base;
}

/**
 * 为单条路径生成函数体语句行（不含外层缩进）。
 * @param {string} anchorVar
 * @param {Step[]} steps
 * @param {boolean} nonNull
 * @returns {string[]}
 */
function emitPathBody(anchorVar, steps, nonNull) {
  /** @type {string[]} */
  const stmts = [`const v0 = ${anchorVar};`];
  let cur = 'v0';
  let seq = 1;
  let i = 0;

  while (i < steps.length) {
    const step = steps[i];
    if (typeof step === 'string') {
      const next = steps[i + 1];
      const next2 = steps[i + 2];
      if (next && typeof next === 'object' && 'call' in next) {
        // 合并属性读取与调用，保留方法接收者的 this 绑定
        const v = `v${seq++}`;
        stmts.push(`const ${v} = ${propAccess(cur, step)}(${callArgsCode(next.call)});`);
        cur = v;
        i += 2;
        continue;
      }
      if (
        next &&
        typeof next === 'object' &&
        'narrow' in next &&
        'nonNull' in next.narrow &&
        next2 &&
        typeof next2 === 'object' &&
        'call' in next2
      ) {
        // 可选/判空方法调用（如 obj.cb?.(x)）：直接在属性表达式上收窄并调用以保留 this
        const target = propAccess(cur, step);
        const v = `v${seq++}`;
        stmts.push(nonNullGuard(target, next.narrow.nonNull));
        stmts.push(`const ${v} = ${target}(${callArgsCode(next2.call)});`);
        cur = v;
        i += 3;
        continue;
      }
      const v = `v${seq++}`;
      stmts.push(`const ${v} = ${propAccess(cur, step)};`);
      cur = v;
      i += 1;
      continue;
    }

    if ('call' in step) {
      const v = `v${seq++}`;
      stmts.push(`const ${v} = ${cur}(${callArgsCode(step.call)});`);
      cur = v;
      i += 1;
      continue;
    }

    if ('await' in step) {
      const v = `v${seq++}`;
      stmts.push(`const ${v} = await ${cur};`);
      cur = v;
      i += 1;
      continue;
    }

    if ('iter' in step) {
      const v = `v${seq++}`;
      stmts.push(`const ${v} = __iter(${cur});`);
      cur = v;
      i += 1;
      continue;
    }

    if ('index' in step) {
      const v = `v${seq++}`;
      stmts.push(`const ${v} = ${cur}[__v<${step.index}>()];`);
      cur = v;
      i += 1;
      continue;
    }

    const n = step.narrow;
    if ('nonNull' in n) {
      stmts.push(nonNullGuard(cur, n.nonNull));
    } else if ('truthy' in n) {
      stmts.push(`if (!${cur}) return;`);
    } else if ('discriminant' in n) {
      if (n.discriminant.values.length === 1) {
        const propExpr = propAccess(cur, n.discriminant.prop);
        stmts.push(`if (!(${propExpr} === ${JSON.stringify(n.discriminant.values[0])})) return;`);
      } else {
        // 多值判别收窄（如 `ev.type !== 'a'` 或 `||` 右侧产生的剩余子集）可能包含插件并未显式依赖的旁路分支；
        // 用 Extract 投影到匹配子集，既不因删除无关分支误报 TS2367，又在所有分支或被用分支缺失时于后续步骤报错。
        const unionLits = n.discriminant.values.map((val) => JSON.stringify(val)).join(' | ');
        const v = `v${seq++}`;
        stmts.push(`const ${v} = __v<Extract<typeof ${cur}, { ${propertyKeyCode(n.discriminant.prop)}: ${unionLits} }>>();`);
        cur = v;
      }
    } else {
      const cond = n.typeof.map((t) => `typeof ${cur} === ${JSON.stringify(t)}`).join(' || ');
      stmts.push(`if (!(${cond})) return;`);
    }
    i += 1;
  }

  if (nonNull) {
    stmts.push(`const __n: Exclude<typeof ${cur}, null | undefined> = ${cur};`);
  }
  return stmts;
}

/**
 * 合成虚拟探针代码及行号归因表（合成前必过白名单校验）。
 * @param {Snapshot} snapshot
 * @param {{ includeCordisPrelude: boolean, siteIndex?: SiteIndex }} options
 * @returns {SynthesizedProbe}
 */
export function synthesizeProbe(snapshot, options) {
  const safe = validateSnapshot(snapshot);
  const declaredHooks = safe.hooks.filter((h) => h.declared);
  let contactCount = 0;
  for (const entry of Object.values(safe.fieldPaths)) contactCount += entry.paths.length;
  /** @type {ProbeCounts} */
  const counts = {
    imports: safe.imports.length,
    augmentations: safe.augmentations.length,
    contacts: contactCount,
    hooks: declaredHooks.length,
    total: safe.imports.length + safe.augmentations.length + contactCount + declaredHooks.length,
  };
  /** @type {string[]} */
  const lines = [];
  /** @type {Map<number, ProbeEntry>} */
  const lineMap = new Map();

  if (counts.total === 0) return { code: '', lineMap, counts };

  /** @param {string} text @param {ProbeEntry} [entry] */
  const push = (text, entry) => {
    lines.push(text);
    if (entry) lineMap.set(lines.length, entry);
  };

  // 1. 显式模块导入（L1）；首行固定先加载 cordis，防止上游 declare module 抢先加载导致 cordis 自扩展丢失
  const emittedImports = new Set();
  if (options.includeCordisPrelude) {
    push(`import type {} from ${JSON.stringify(CORDIS)};`, {
      kind: 'import',
      label: `模块导入 ${CORDIS}`,
      sites: [],
    });
    emittedImports.add(CORDIS);
  }
  for (const mod of safe.imports) {
    if (emittedImports.has(mod)) continue;
    emittedImports.add(mod);
    push(`import type {} from ${JSON.stringify(mod)};`, {
      kind: 'import',
      label: `模块导入 ${mod}`,
      sites: [],
    });
  }

  // 2. 内联 augmentation（L2）：TS NodeNext 下需先将目标模块载入 Program，否则 declare module 会因未加载目标模块报 TS2664
  for (const aug of safe.augmentations) {
    if (emittedImports.has(aug.module)) continue;
    emittedImports.add(aug.module);
    push(`import type {} from ${JSON.stringify(aug.module)};`, {
      kind: 'augmentation',
      label: `内联扩展 ${aug.module} interface ${aug.interface}`,
      sites: [aug.file],
    });
  }
  for (const aug of safe.augmentations) {
    /** @type {ProbeEntry} */
    const blockEntry = {
      kind: 'augmentation',
      label: `内联扩展 ${aug.module} interface ${aug.interface}`,
      sites: [aug.file],
    };
    push(`declare module ${JSON.stringify(aug.module)} {`, blockEntry);
    push(`  interface ${aug.interface} {`, blockEntry);
    for (const m of aug.members) {
      /** @type {ProbeEntry} */
      const memberEntry = {
        kind: 'augmentation',
        label: `内联扩展 ${aug.module} ${aug.interface}.${m.name}`,
        sites: [aug.file],
      };
      const opt = m.optional ? '?' : '';
      const key = propertyKeyCode(m.name);
      if (m.kind === 'method') {
        if (m.type.k === 'fn') {
          const params = m.type.p.map((p, i) => `a${i}: ${typeRefToCode(p)}`).join(', ');
          push(`    ${key}${opt}(${params}): ${typeRefToCode(m.type.r)};`, memberEntry);
        } else {
          push(`    ${key}${opt}(...args: any[]): any;`, memberEntry);
        }
      } else {
        push(`    ${key}${opt}: ${typeRefToCode(m.type)};`, memberEntry);
      }
    }
    push('  }', blockEntry);
    push('}', blockEntry);
  }

  // 3. 辅助函数与锚点声明
  push('declare function __v<T>(): T;');
  const needsIter = Object.values(safe.fieldPaths).some((entry) =>
    entry.paths.some((p) => p.steps.some((s) => typeof s === 'object' && 'iter' in s)),
  );
  if (needsIter) {
    push('declare function __iter<T>(x: Iterable<T>): T;');
  }
  if (declaredHooks.length > 0) {
    push(`declare const __ctx: import(${JSON.stringify(CORDIS)}).Context;`, {
      kind: 'import',
      label: `模块导入 ${CORDIS}`,
      sites: [],
    });
  }

  const anchorKeys = Object.keys(safe.fieldPaths).sort(cmp);
  /** @type {Map<string, string>} */
  const anchorVars = new Map();
  let anchorSeq = 0;
  for (const key of anchorKeys) {
    const entry = safe.fieldPaths[key];
    const v = `__a${anchorSeq++}`;
    anchorVars.set(key, v);
    /** @type {Set<string>} */
    const sites = new Set();
    for (const p of entry.paths) {
      const exact = options.siteIndex?.contacts.get(`${key}\0${stepsKey(p.steps)}`);
      for (const s of exact && exact.length > 0 ? exact : p.files) sites.add(s);
    }
    push(`declare const ${v}: ${anchorTypeCode(entry.anchor)};`, {
      kind: 'anchor',
      label: anchorLabel(entry.anchor),
      sites: [...sites].sort(cmp),
    });
  }

  // 4. 耦合路径探针（每条 contact 一个独立 async 函数）
  let contactSeq = 0;
  for (const key of anchorKeys) {
    const entry = safe.fieldPaths[key];
    const anchorVar = /** @type {string} */ (anchorVars.get(key));
    for (const p of entry.paths) {
      const exact = options.siteIndex?.contacts.get(`${key}\0${stepsKey(p.steps)}`);
      const sites = exact && exact.length > 0 ? exact : p.files;
      /** @type {ProbeEntry} */
      const meta = {
        kind: 'contact',
        label: `${pathLabel(entry.anchor, p.steps)}${p.nonNull ? ' [nonNull]' : ''}`,
        sites,
        nonNull: p.nonNull,
      };
      push(`async function __c${contactSeq++}(): Promise<void> {`, meta);
      for (const stmt of emitPathBody(anchorVar, p.steps, p.nonNull)) {
        push(`  ${stmt}`, meta);
      }
      push('}', meta);
    }
  }

  // 5. 事件 hook 探针（仅已声明事件；未注解参数显式写 `: any` 避免 TS7006）
  let hookSeq = 0;
  for (const h of declaredHooks) {
    const key = `${h.event}\0${JSON.stringify(h.params.map((p) => (p ? canonicalTypeRef(p) : null)))}`;
    const exact = options.siteIndex?.hooks.get(key);
    const sites = exact && exact.length > 0 ? exact : h.files;
    const paramText = h.params.map((p, i) => `a${i}: ${p ? typeRefToCode(p) : 'any'}`).join(', ');
    const paramLabel = h.params.map((p) => (p ? typeRefLabel(p) : '_')).join(', ');
    /** @type {ProbeEntry} */
    const meta = {
      kind: 'hook',
      label: `事件监听 ${h.event}(${paramLabel})`,
      sites,
    };
    push(`function __h${hookSeq++}(): void { __ctx.on(${JSON.stringify(h.event)}, (${paramText}) => __v<any>()); }`, meta);
  }

  return { code: lines.join('\n') + '\n', lineMap, counts };
}

/**
 * 编译虚拟探针并归因诊断。
 * @param {TS} ts
 * @param {import('./env.mjs').Environment} env
 * @param {string} pluginRoot
 * @param {Snapshot} snapshot
 * @param {import('typescript').CompilerOptions} pluginOptions
 * @param {string[]} declarationFiles 绝对路径
 * @param {SiteIndex} [siteIndex]
 * @returns {ProbeResult}
 */
export function runProbe(ts, env, pluginRoot, snapshot, pluginOptions, declarationFiles, siteIndex) {
  const reqPkgs = requiredPackages(snapshot);
  const includeCordisPrelude = reqPkgs.includes(CORDIS) || findPackageDir(env.envRoot, CORDIS) !== null;
  const synth = synthesizeProbe(snapshot, { includeCordisPrelude, siteIndex });
  if (synth.counts.total === 0) {
    return { counts: synth.counts, violations: [], probeCode: '' };
  }

  /** @type {import('typescript').CompilerOptions} */
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    preserveSymlinks: env.preserveSymlinks,
  };
  if (pluginOptions.lib) options.lib = pluginOptions.lib;
  if (pluginOptions.exactOptionalPropertyTypes) options.exactOptionalPropertyTypes = true;
  if (pluginOptions.noUncheckedIndexedAccess) options.noUncheckedIndexedAccess = true;

  const host = createVirtualHost(ts, env, pluginRoot, options, env.probeFile, synth.code);
  const canon = (/** @type {string} */ f) => host.getCanonicalFileName(resolve(f));
  const probeCanon = canon(env.probeFile);
  // 探针文件放在 rootNames 最前面
  const program = ts.createProgram({ rootNames: [env.probeFile, ...declarationFiles], options, host });
  const diagnostics = ts.getPreEmitDiagnostics(program);

  /** @type {ProbeViolation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const d of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (!d.file) {
      throw new UnverifiedError(`探针编译产生全局/选项诊断（TS${d.code}）：${message}`);
    }
    const line = d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
    if (canon(d.file.fileName) === probeCanon) {
      const entry = synth.lineMap.get(line);
      if (!entry) {
        throw new UnverifiedError(`探针产生无法归因的诊断（L${line} TS${d.code}）：${message}`);
      }
      const dedup = `${entry.kind}\0${entry.label}\0${d.code}\0${message}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      violations.push({
        kind: entry.kind,
        label: entry.label,
        sites: entry.sites,
        code: d.code,
        message,
        nonNull: entry.nonNull,
      });
      continue;
    }
    if (isPluginSourcePath(d.file.fileName, pluginRoot)) {
      const rel = relPath(pluginRoot, d.file.fileName);
      const dedup = `declaration\0${rel}:${line}\0${d.code}\0${message}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      violations.push({
        kind: 'declaration',
        label: rel,
        sites: [`${rel}:${line}`],
        code: d.code,
        message,
      });
      continue;
    }
    throw new UnverifiedError(`探针编译在外部文件产生无法归因的诊断（${d.file.fileName}:${line} TS${d.code}）：${message}`);
  }

  return { counts: synth.counts, violations, probeCode: synth.code };
}
