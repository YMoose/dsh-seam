// 耦合面提取与 scan CLI 机制测试：守卫、别名追踪、for...of、声明扩展与间接合并隔离、隐含依赖、v2 迁移与 --json。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readExistingSnapshotForWrite } from '../../scripts/lib/commands/scan.mjs';
import { SCHEMA_VERSION, buildSnapshot } from '../../scripts/lib/coupling.mjs';
import { UnverifiedError } from '../../scripts/lib/errors.mjs';
import { scanPlugin } from '../../scripts/lib/extract.mjs';
import { locatePlugin } from '../../scripts/lib/locate.mjs';
import { ROOT_CLI, createPluginFixture, runSeamCli } from './helpers.mjs';

test('提取引擎：显式导入/仓内声明扩展与间接合并隔离、Context 归属、hooks、inject、for...of 与事件锚点', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  status: 'open' | 'closed';
  entries: Array<{ key: string; val: number }>;
}
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
  interface Events { 'session/event'(session: Session, event: SessionEvent): void; }
}
`,
      },
      '@deepseek-ai/dsh-only-test': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
  interface Context { testOnlySvc: { ping(): void }; }
}
`,
      },
    },
    files: {
      'types/ext.d.ts': `import type {} from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/cordis' {
  interface Context { customProp: string; }
}
`,
      // 构建产物（旁边有同名 .js）应被排除
      'src/generated.d.ts': `export declare const x: number;\n`,
      'src/generated.js': `export const x = 1;\n`,
      'tests/helper.test.ts': `import type {} from '@deepseek-ai/dsh-only-test';\nexport const t = 1;\n`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';

declare module '@deepseek-ai/cordis' {
  interface Context {
    inlineExt?: number;
  }
}

export const inject = ['sessions', 'runtimeOnly'];

export function apply(ctx: Context) {
  const s = ctx.sessions.get('a');
  if (s) {
    console.log(s.title);
    for (const entry of s.entries) {
      console.log(entry.key);
    }
  }
  // 未声明于生产环境的 Context 属性（testOnlySvc 只在 tests/ 里导入，必须隔离！）
  // @ts-expect-error runtime-only service
  ctx.runtimeOnly.run();
  // @ts-expect-error test-only service must not leak into production program
  ctx.testOnlySvc.ping();

  ctx.on('session/event', (session: Session, ev) => {
    if (ev.type === 'created') {
      console.log(ev.id);
    }
    console.log(session.id);
  });
  // @ts-expect-error undeclared event
  ctx.once('custom/event', () => {});
}
`,
    },
  });

  const scan = scanPlugin(locatePlugin(dir));
  const snap = buildSnapshot(scan);

  assert.equal(snap.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(snap.anchoredAugmentations, []);
  assert.deepEqual(snap.imports, ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session']);
  assert.deepEqual(snap.declarationFiles, ['types/ext.d.ts']);
  assert.deepEqual(snap.upstream.packages, ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session']);
  assert.deepEqual(snap.injectedServices, ['runtimeOnly', 'sessions']);

  // 源码与包内独立 .d.ts 的 declare module 接口扩展均纳入 augmentations
  assert.equal(snap.augmentations.length, 2);
  const inlineAug = snap.augmentations.find((a) => a.file === 'src/index.ts');
  const dtsAug = snap.augmentations.find((a) => a.file === 'types/ext.d.ts');
  assert.ok(inlineAug && inlineAug.interface === 'Context');
  assert.deepEqual(inlineAug.members, [{ kind: 'property', name: 'inlineExt', optional: true }]);
  assert.ok(dtsAug && dtsAug.interface === 'Context');
  assert.deepEqual(dtsAug.members, [{ kind: 'property', name: 'customProp' }]);

  // Context 已声明 vs 未声明（间接声明合并隔离验证）
  assert.deepEqual(snap.contextProperties.declared, ['sessions']);
  assert.deepEqual(snap.contextProperties.undeclared, [
    { name: 'runtimeOnly', injected: true, files: ['src/index.ts'] },
    { name: 'testOnlySvc', injected: false, files: ['src/index.ts'] },
  ]);

  // hooks（不把 ctx.on 记成普通 Context 属性）
  assert.equal(snap.hooks.length, 2);
  const declaredHook = snap.hooks.find((h) => h.event === 'session/event');
  assert.ok(declaredHook && declaredHook.declared);
  const undeclaredHook = snap.hooks.find((h) => h.event === 'custom/event');
  assert.ok(undeclaredHook && !undeclaredHook.declared);

  // 事件参数锚点（含判别字面量与非空读取）
  const ev0 = snap.fieldPaths['event:session/event:0'];
  assert.ok(ev0, '应记录 event:session/event:0 锚点');
  assert.ok(ev0.paths.some((p) => JSON.stringify(p.steps) === '["id"]' && p.nonNull === true));

  const ev1 = snap.fieldPaths['event:session/event:1'];
  assert.ok(ev1, '应记录 event:session/event:1 锚点');
  assert.ok(ev1.paths.some((p) => JSON.stringify(p.steps) === '[{"narrow":{"discriminant":{"prop":"type","values":["created"]}}}]'));
  assert.ok(ev1.paths.some((p) => JSON.stringify(p.steps) === '[{"narrow":{"discriminant":{"prop":"type","values":["created"]}}},"id"]' && p.nonNull === true));

  // Context.sessions.get -> narrow -> title [nonNull] 与 for...of 匿名元素路径 entries⟨iter⟩.key
  const ctxFp = snap.fieldPaths['type:@deepseek-ai/cordis:Context'];
  assert.ok(ctxFp);
  assert.ok(
    ctxFp.paths.some(
      (p) => p.nonNull === true && p.steps[0] === 'sessions' && p.steps[1] === 'get' && p.steps[p.steps.length - 1] === 'title',
    ),
  );
  assert.ok(
    ctxFp.paths.some(
      (p) =>
        p.nonNull === true &&
        p.steps.includes('entries') &&
        p.steps.some((s) => typeof s === 'object' && 'iter' in s && s.iter === true) &&
        p.steps[p.steps.length - 1] === 'key',
    ),
    'for...of 遍历数组匿名元素属性应记入 fieldPaths',
  );
});

test('双世界 P/N 非空约束与局部别名追踪边界', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Bag {
  unguarded: string;
  ifGuarded: string;
  nullishCoalesced: string;
  undefChecked: string;
  nullOnlyChecked: string;
  bothNullishChecked: string;
  aliasGuarded: string;
  aliasUnguarded: string;
  destructDefault: string;
  destructUnguarded: string;
  annotatedNullable: string;
  annotatedNonNull: string;
  letMutable: string;
  closureCaptured: string;
  multiUseMixed: string;
  multiUseAllGuarded: string;
  containerStored: string;
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Bag } from '@deepseek-ai/dsh-session';

export function use(b: Bag) {
  console.log(b.unguarded);
  if (b.ifGuarded) console.log(b.ifGuarded);
  const c = b.nullishCoalesced ?? 'fallback';
  console.log(c);
  if (b.undefChecked !== undefined) console.log(b.undefChecked);
  if (b.nullOnlyChecked !== null) console.log(b.nullOnlyChecked);
  if (b.bothNullishChecked != null) console.log(b.bothNullishChecked);

  const a1 = b.aliasGuarded;
  const a2 = a1;
  if (a2) console.log(a2);

  const u1 = b.aliasUnguarded;
  const u2 = u1;
  console.log(u2);

  const { destructDefault = '' } = b;
  console.log(destructDefault);

  const { destructUnguarded } = b;
  console.log(destructUnguarded);

  const an1: string | undefined = b.annotatedNullable;
  console.log(an1);

  const an2: string = b.annotatedNonNull;
  if (an2) console.log(an2);

  let lm = b.letMutable;
  if (lm) console.log(lm);

  const mm = b.multiUseMixed;
  if (mm) console.log(mm);
  console.log(mm);

  const mg = b.multiUseAllGuarded;
  if (mg) console.log(mg);
  console.log(mg ?? 'fallback');

  const cs = b.containerStored;
  const box = [cs];
  if (box[0]) console.log(box[0]);

  const cc = b.closureCaptured;
  return () => (cc ? 1 : 0);
}
`,
    },
  });

  const snap = buildSnapshot(scanPlugin(locatePlugin(dir)));
  const bag = snap.fieldPaths['type:@deepseek-ai/dsh-session:Bag'];
  assert.ok(bag);
  /** @param {string} prop */
  const isNonNull = (prop) => bag.paths.some((p) => p.steps[0] === prop && p.nonNull);

  assert.equal(isNonNull('unguarded'), true);
  assert.equal(isNonNull('ifGuarded'), false);
  assert.equal(isNonNull('nullishCoalesced'), false);
  assert.equal(isNonNull('undefChecked'), true, '!== undefined 不防护 null');
  assert.equal(isNonNull('nullOnlyChecked'), true, '!== null 不防护 undefined');
  assert.equal(isNonNull('bothNullishChecked'), false, '!= null 同时防护 null 与 undefined');
  assert.equal(isNonNull('aliasGuarded'), false);
  assert.equal(isNonNull('aliasUnguarded'), true);
  assert.equal(isNonNull('destructDefault'), false);
  assert.equal(isNonNull('destructUnguarded'), true);
  assert.equal(isNonNull('annotatedNullable'), false);
  assert.equal(isNonNull('annotatedNonNull'), true);
  assert.equal(isNonNull('letMutable'), true);
  assert.equal(isNonNull('closureCaptured'), true);
  assert.equal(isNonNull('multiUseMixed'), true, '任一消费点未受空值保护即记为 nonNull');
  assert.equal(isNonNull('multiUseAllGuarded'), false, '全部消费点均受保护则不记 nonNull');
  assert.equal(isNonNull('containerStored'), true, '写入容器在边界处直接视为消费点');
});

test('scan / scan --json / scan --write（幂等、旧版迁移、高版本拒绝）/ scan --check（同步与漂移）', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });

  // scan 摘要模式（支持 --repo 别名）→ 0，不落盘
  const summary = runSeamCli(['scan', '--repo', dir]);
  assert.equal(summary.code, 0, summary.stderr);
  assert.equal(existsSync(join(dir, 'coupling.json')), false);

  // scan --json 输出标准 v2 JSON
  const asJson = runSeamCli(['scan', '--json', '--root', dir]);
  assert.equal(asJson.code, 0, asJson.stderr);
  const parsedJson = JSON.parse(asJson.stdout);
  assert.equal(parsedJson.schemaVersion, 2);

  // 缺 coupling.json 时 scan --check → 2
  const missing = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(missing.code, 2);

  // scan --write 落盘 v2
  const w1 = runSeamCli(['scan', '--write', '--root', dir]);
  assert.equal(w1.code, 0, w1.stderr);
  const firstText = readFileSync(join(dir, 'coupling.json'), 'utf8');
  const firstJson = JSON.parse(firstText);
  assert.equal(firstJson.schemaVersion, 2);

  // 再次 scan --write 幂等（文件内容和 generatedAt 不变）
  const w2 = runSeamCli(['scan', '--write', '--root', dir]);
  assert.equal(w2.code, 0, w2.stderr);
  assert.equal(readFileSync(join(dir, 'coupling.json'), 'utf8'), firstText);

  // scan --check 同步 → 0
  const c1 = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(c1.code, 0, c1.stderr);

  // 修改源码导致漂移 → scan --check 返回 1
  writeFileSync(
    join(dir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
  );
  const c2 = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(c2.code, 1);
  assert.match(c2.stderr, /不同步/);
  assert.match(c2.stderr, /\[fieldPaths\]/);

  // 磁盘存在旧版 schemaVersion 1 → scan --check 拒绝(2)，scan --write 允许原地迁移升级到 v2(0)
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 1, fieldPaths: {} }));
  assert.equal(runSeamCli(['scan', '--check', '--root', dir]).code, 2);
  const migrated = runSeamCli(['scan', '--write', '--root', dir]);
  assert.equal(migrated.code, 0, migrated.stderr);
  const migratedJson = JSON.parse(readFileSync(join(dir, 'coupling.json'), 'utf8'));
  assert.equal(migratedJson.schemaVersion, 2);
  assert.deepEqual(migratedJson.anchoredAugmentations, []);

  // 磁盘存在缺 anchoredAugmentations 或缺区块的残缺 v2 快照 → scan --check 拒绝(2)，scan --write 原地修复(0)
  const missingAnchored = { ...migratedJson };
  delete missingAnchored.anchoredAugmentations;
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify(missingAnchored));
  const cMissingAnchored = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(cMissingAnchored.code, 2);
  assert.match(cMissingAnchored.stderr, /anchoredAugmentations/);
  const repaired = runSeamCli(['scan', '--write', '--root', dir]);
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'coupling.json'), 'utf8')).anchoredAugmentations, []);

  // 磁盘存在更高 schemaVersion (>2) → scan --write 与 scan --check 对称返回 2
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 99, fieldPaths: {} }));
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 2);
  assert.equal(runSeamCli(['scan', '--check', '--root', dir]).code, 2);

  // 损坏 JSON → 2
  writeFileSync(join(dir, 'coupling.json'), '{broken');
  assert.equal(runSeamCli(['scan', '--check', '--root', dir]).code, 2);
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 2);
});

test('隐含依赖检测、行号无关 ID 与 scan --check --implicit 门禁', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';

export function apply(ctx: Context) {
  const ext = (ctx as Context & { extra?: string }).extra;
  const tag = 'ok' as const; // as const 不应算隐含依赖
  console.log(ext, tag);
  ctx.on('session/event', (session: any) => {
    console.log(session);
  });
}

export function inspect(s: Session) {
  const st: string = s.status; // widen
  const v = s.meta.dynamicKey; // unstructured
  const arrItem = s.items[0]; // 正常数组下标，不应误报 unstructured
  const t = s.title!; // nonnull
  console.log(st, v, arrItem, t);
}
`,
    },
  });

  const scan1 = scanPlugin(locatePlugin(dir));
  const kinds = scan1.implicit.map((x) => x.kind).sort();
  assert.deepEqual(kinds, ['any', 'as', 'nonnull', 'unstructured', 'widen']);

  // 插入空行不改变隐含依赖 ID
  const origSrc = readFileSync(join(dir, 'src', 'index.ts'), 'utf8');
  writeFileSync(join(dir, 'src', 'index.ts'), '\n\n\n' + origSrc);
  const scan2 = scanPlugin(locatePlugin(dir));
  assert.deepEqual(
    scan2.implicit.map((x) => x.id),
    scan1.implicit.map((x) => x.id),
  );

  // 写入快照；默认 --check 只提示隐含依赖并返回 0
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const checkDefault = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(checkDefault.code, 0);
  assert.match(checkDefault.stdout, /隐含依赖/);

  // --check --implicit：无任何用户定义测试文件 → 2
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 2);
});

test('scan --check --implicit 完整门禁：缺测试文件(2) / 空测试表未覆盖(1) / 失效ID(1) / 非字面量(2) / 语法错误(2) / 全覆盖(0)', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export function f(s: Session) {
  return s.title!;
}
`,
    },
  });

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const ids = scanPlugin(locatePlugin(dir)).implicit.map((x) => x.id);
  assert.equal(ids.length, 1);

  // 无用户定义测试文件 → 2
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 2);

  // 有用户定义测试文件（含 runSeamTests）但未写任何 defineSeamTest → 未覆盖(1)
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  const rEmptySuite = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(rEmptySuite.code, 1);
  assert.match(rEmptySuite.stderr, /未被 defineSeamTest 覆盖/);

  // 未覆盖（有一条失效 ID，0 条命中）→ 1
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `defineSeamTest('stale/id', () => {});\n`);
  const rUncovered = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(rUncovered.code, 1);
  assert.match(rUncovered.stderr, /未被 defineSeamTest 覆盖/);
  assert.match(rUncovered.stderr, new RegExp(ids[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(rUncovered.stderr, /已失效/);
  assert.match(rUncovered.stderr, /stale\/id/);

  // 全部覆盖且包含一条多余失效 ID → 1
  writeFileSync(
    join(dir, 'tests', 'seam.test.ts'),
    `defineSeamTest(${JSON.stringify(ids[0])}, () => {});\ndefineSeamTest('old-id', () => {});\n`,
  );
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 1);

  // 非字符串字面量参数 → 2
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `const id = 'x';\ndefineSeamTest(id, () => {});\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 2);

  // 语法错误 → 2
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `defineSeamTest('x', () => { ;\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 2);

  // 全部准确覆盖 → 0
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `defineSeamTest(${JSON.stringify(ids[0])}, () => {});\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 0);

  // 3A 边界：源码 0 处隐含依赖，但缺用户定义测试文件 → exit 2；补上 runSeamTests 空表后 → exit 0
  const zeroImplicit = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';\nexport function g(s: Session) { return s.id; }\n`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', zeroImplicit]).code, 0);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', zeroImplicit]).code, 2);
  mkdirSync(join(zeroImplicit, 'tests'), { recursive: true });
  writeFileSync(join(zeroImplicit, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', zeroImplicit]).code, 0);
});

test('H5 方案 B：Context 未声明属性按属性名归并为隐含依赖，零配置与默认 --check 仅提示(0)，--check --implicit 纳入 defineSeamTest 门禁', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-other': {
        dts: `import '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
  interface Context {
    otherSvc: { run(): void; stop(): void };
  }
}
`,
      },
    },
    files: {
      'src/a.ts': `import type { Context } from '@deepseek-ai/cordis';
export const inject = ['otherSvc'];
export function start(ctx: Context) {
  // @ts-expect-error cross-plugin or missing import
  ctx.otherSvc.run();
}
`,
      'src/b.ts': `import type { Context } from '@deepseek-ai/cordis';
export function stop(ctx: Context) {
  // @ts-expect-error same undeclared prop in second file (must deduplicate to 1 entry)
  ctx.otherSvc.stop();
  // @ts-expect-error second undeclared prop
  ctx.dynamicPeer.ping();
}
`,
    },
  });

  // 1. 跨文件重复访问同一未声明属性仅归并为 1 条隐含依赖，共 2 条
  const scan1 = scanPlugin(locatePlugin(dir));
  const ctxImplicit = scan1.implicit.filter((x) => x.kind === 'undeclared-context');
  assert.deepEqual(
    ctxImplicit.map((x) => x.id),
    ['context#<top>:undeclared-context:dynamicPeer', 'context#<top>:undeclared-context:otherSvc'],
  );

  // 2. 零配置 verify、scan --write 与默认 scan --check 均 exit 0 且提示隐含依赖
  const vZero = runSeamCli(['verify', '--root', dir]);
  assert.equal(vZero.code, 0, vZero.stderr + vZero.stdout);
  assert.match(vZero.stdout, /context#<top>:undeclared-context:otherSvc/);
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const checkDefault = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(checkDefault.code, 0, checkDefault.stderr + checkDefault.stdout);
  assert.match(checkDefault.stdout, /context#<top>:undeclared-context:dynamicPeer/);

  // 3. 测试套件模式 --check --implicit：未覆盖 → exit 1；补齐两条 defineSeamTest → exit 0
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  const rUncovered = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(rUncovered.code, 1, rUncovered.stderr + rUncovered.stdout);
  assert.match(rUncovered.stderr, /context#<top>:undeclared-context:otherSvc/);
  assert.match(rUncovered.stderr, /context#<top>:undeclared-context:dynamicPeer/);

  writeFileSync(
    join(dir, 'tests', 'seam.test.ts'),
    [
      `defineSeamTest('context#<top>:undeclared-context:otherSvc', () => {});`,
      `defineSeamTest('context#<top>:undeclared-context:dynamicPeer', () => {});`,
    ].join('\n') + '\n',
  );
  const rCovered = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(rCovered.code, 0, rCovered.stderr + rCovered.stdout);

  // 4. 补齐显式 import 使 otherSvc 锚定到真实上游 .d.ts 后，otherSvc 移出隐含依赖，残留旧 defineSeamTest 被判已失效(1)
  writeFileSync(
    join(dir, 'src', 'a.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-other';
export const inject = ['otherSvc'];
export function start(ctx: Context) {
  ctx.otherSvc.run();
}
`,
  );
  writeFileSync(
    join(dir, 'src', 'b.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-other';
export function stop(ctx: Context) {
  ctx.otherSvc.stop();
  // @ts-expect-error second undeclared prop
  ctx.dynamicPeer.ping();
}
`,
  );
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const rStale = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(rStale.code, 1, rStale.stderr + rStale.stdout);
  assert.match(rStale.stderr, /已失效/);
  assert.match(rStale.stderr, /context#<top>:undeclared-context:otherSvc/);

  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `defineSeamTest('context#<top>:undeclared-context:dynamicPeer', () => {});\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 0);
});

test('缺 node_modules/@deepseek-ai 返回 2；纯 dsh 扩展插件输出 manifest 声明面提示并返回 0；CLI 参数边界', (t) => {
  // 形态 4A：完全无 DSH 声明的普通目录 → scan / scan --write / scan --check / verify 均返回 2，且 --write 绝不落盘空 coupling.json
  const nonPlugin = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    manifest: { name: 'plain-non-plugin', version: '1.0.0' },
  });
  const npWrite = runSeamCli(['scan', '--write', '--root', nonPlugin]);
  assert.equal(npWrite.code, 2);
  assert.match(npWrite.stderr, /不是 DSH 插件包/);
  assert.equal(existsSync(join(nonPlugin, 'coupling.json')), false, '非插件目录 scan --write 绝不能落盘 coupling.json');
  assert.equal(runSeamCli(['scan', '--check', '--root', nonPlugin]).code, 2);
  assert.equal(runSeamCli(['verify', '--root', nonPlugin]).code, 2);

  // 声明了 @deepseek-ai/* 依赖但未安装 node_modules → exit 2
  const noNm = createPluginFixture(t, { withCordis: false });
  assert.equal(runSeamCli(['scan', '--root', noNm]).code, 2);

  // 纯 client.inject + bundle.patch 插件（无 @deepseek-ai/* 依赖也无导入）→ exit 0 且提示 manifest 声明面
  const pureJs = createPluginFixture(t, {
    withCordis: false,
    manifest: {
      name: 'pure-js-plugin',
      dsh: {
        client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] },
        bundle: { patch: './patch.js' },
      },
    },
  });
  const pureSummary = runSeamCli(['scan', '--root', pureJs]);
  assert.equal(pureSummary.code, 0, pureSummary.stderr);
  assert.match(pureSummary.stdout, /manifest 声明面/);
  assert.match(pureSummary.stdout, /@deepseek-ai\/dsh-client-ui-layout/);
  assert.match(pureSummary.stdout, /dsh\.bundle\.patch/);

  assert.equal(runSeamCli(['scan', '--write', '--root', pureJs]).code, 0);
  // coupling.json 不存储 manifest 声明面
  const snap = JSON.parse(readFileSync(join(pureJs, 'coupling.json'), 'utf8'));
  assert.equal('dsh' in snap, false);
  assert.equal(runSeamCli(['scan', '--check', '--root', pureJs]).code, 0);

  // CLI 非法用法 → exit 2；根/子命令 --help/-h 与根 --version/-v → exit 0
  assert.equal(runSeamCli(['--help']).code, 0);
  assert.equal(runSeamCli(['-h']).code, 0);
  const vFlag = runSeamCli(['--version']);
  assert.equal(vFlag.code, 0, vFlag.stderr);
  assert.match(vFlag.stdout.trim(), /^\d+\.\d+\.\d+/);
  assert.equal(runSeamCli(['-v']).code, 0);
  const scanHelp = runSeamCli(['scan', '--help']);
  assert.equal(scanHelp.code, 0, scanHelp.stderr);
  assert.match(scanHelp.stdout, /dsh-seam scan/);
  assert.equal(runSeamCli(['scan', '-h']).code, 0);
  const verifyHelp = runSeamCli(['verify', '--help']);
  assert.equal(verifyHelp.code, 0, verifyHelp.stderr);
  assert.match(verifyHelp.stdout, /dsh-seam verify/);
  assert.equal(runSeamCli(['verify', '-h']).code, 0);
  assert.equal(runSeamCli(['scan', '--version']).code, 2);
  assert.equal(runSeamCli([]).code, 2);
  assert.equal(runSeamCli(['no-such-cmd']).code, 2);
  assert.equal(runSeamCli(['scan', '--unknown']).code, 2);
  assert.equal(runSeamCli(['scan', '--write', '--check']).code, 2);
  assert.equal(runSeamCli(['scan', '--json', '--write']).code, 2);
  assert.equal(runSeamCli(['scan', '--json', '--recursive']).code, 2);
  assert.equal(runSeamCli(['scan', '--implicit']).code, 2);

  // 根 cli.mjs 转发与 --version / sync --help（存在时）
  if (existsSync(ROOT_CLI)) {
    assert.equal(runSeamCli(['scan', '--check', '--root', pureJs], { bin: ROOT_CLI }).code, 0);
    assert.equal(runSeamCli(['--version'], { bin: ROOT_CLI }).code, 0);
    assert.equal(runSeamCli(['-v'], { bin: ROOT_CLI }).code, 0);
    const syncHelp = runSeamCli(['sync', '--help'], { bin: ROOT_CLI });
    assert.equal(syncHelp.code, 0, syncHelp.stderr);
    assert.match(syncHelp.stdout, /dsh-seam sync/);
    assert.equal(runSeamCli(['sync', '-h'], { bin: ROOT_CLI }).code, 0);
  }
});

test('边界锚定：typescript@7.0.x 存根回退工具侧内核、outDir 构建产物排除、同步脚本目录排除与损坏 tsconfig 返回 2', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      // 插件仓自带 TS 7.0.x 存根（无经典 Compiler API），应自动回退至工具侧 TS
      'node_modules/typescript/package.json': JSON.stringify({ name: 'typescript', version: '7.0.0-dev', main: 'index.js' }),
      'node_modules/typescript/index.js': 'module.exports = { version: "7.0.0-dev" };\n',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          allowJs: true,
          outDir: 'src/built',
        },
        include: ['src/**/*', 'scripts/**/*'],
      }),
      // 构建产物目录中的 .d.ts / .ts 必须被排除
      'src/built/emitted.d.ts': `export declare const leaked: string;\n`,
      'src/built/emitted.ts': `import type { Session } from '@deepseek-ai/dsh-session';\nexport const x = (s: Session) => s.title;\n`,
      // 同步工具脚本目录（scripts/dsh-seam.mjs 与 scripts/lib/**）必须被排除出编译单元
      'scripts/dsh-seam.mjs': `import '@deepseek-ai/dsh-not-a-test';\n`,
      'scripts/lib/helper.mjs': `import '@deepseek-ai/dsh-not-a-test-2';\n`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
    },
  });

  const scan = scanPlugin(locatePlugin(dir));
  assert.equal(scan.typescript.source, 'tool');
  assert.deepEqual(scan.declarationFiles, []);
  const snap = buildSnapshot(scan);
  assert.deepEqual(snap.upstream.packages, ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session']);
  // outDir 中的 s.title 不应被扫入
  const ctxPaths = snap.fieldPaths['type:@deepseek-ai/cordis:Context']?.paths ?? [];
  assert.ok(!ctxPaths.some((p) => p.steps.includes('title')));

  // tsconfig.json 损坏 → exit 2
  writeFileSync(join(dir, 'tsconfig.json'), '{ broken tsconfig');
  assert.equal(runSeamCli(['scan', '--root', dir]).code, 2);
});

test('#11 编译器回退披露：插件未安装 typescript 或仅含 7.0.x 存根时，scan / scan --write / scan --check / verify 均输出回退提示且 --json 保持纯 JSON', (t) => {
  // 1. 插件自带 TS 7.0.x 存根 → 明确提示未暴露经典 Compiler API 并回退至工具侧
  const ts7Dir = createPluginFixture(t, {
    files: {
      'node_modules/typescript/package.json': JSON.stringify({ name: 'typescript', version: '7.0.0-dev', main: 'index.js' }),
      'node_modules/typescript/index.js': 'module.exports = { version: "7.0.0-dev" };\n',
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
    },
  });
  for (const args of [
    ['scan', '--root', ts7Dir],
    ['scan', '--write', '--root', ts7Dir],
    ['scan', '--check', '--root', ts7Dir],
    ['verify', '--root', ts7Dir],
  ]) {
    const r = runSeamCli(args);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}\n${r.stdout}`);
    assert.match(r.stdout, /7\.0\.0-dev.*回退至工具侧 TypeScript/, `${args.join(' ')}: ${r.stdout}`);
  }
  const ts7Json = runSeamCli(['scan', '--json', '--root', ts7Dir]);
  assert.equal(ts7Json.code, 0, ts7Json.stderr);
  assert.equal(JSON.parse(ts7Json.stdout).schemaVersion, 2);

  // 2. 插件未安装 typescript（fixture 位于临时目录，向上无 node_modules/typescript）→ 提示未安装并回退至工具侧
  const noTsDir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
    },
  });
  const rNoTsWrite = runSeamCli(['scan', '--write', '--root', noTsDir]);
  assert.equal(rNoTsWrite.code, 0, rNoTsWrite.stderr + rNoTsWrite.stdout);
  assert.match(rNoTsWrite.stdout, /未安装 TypeScript.*回退至工具侧 TypeScript/);
  const rNoTsVerify = runSeamCli(['verify', '--root', noTsDir]);
  assert.equal(rNoTsVerify.code, 0, rNoTsVerify.stderr + rNoTsVerify.stdout);
  assert.match(rNoTsVerify.stdout, /未安装 TypeScript.*回退至工具侧 TypeScript/);
});

test('自引用与深层嵌套本地类型：本地自引用 JsonValue、递归数组、递归泛型与 15 层嵌套数组扫描与单独编译均安全收敛', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Box<T> { value: T; }
export interface SessionService {
  send(payload: unknown): void;
  sendBox<T>(payload: Box<T>): void;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Box } from '@deepseek-ai/dsh-session';

type LocalJsonValue = string | number | boolean | null | LocalJsonValue[] | { [key: string]: LocalJsonValue };
type LocalRecArr = string | LocalRecArr[];
type LocalDeepBox = Box<LocalDeepBox>;
type LocalDeepArr = string[][][][][][][][][][][][][][][];

export function apply(ctx: Context, j: LocalJsonValue, r: LocalRecArr, b: LocalDeepBox, d: LocalDeepArr) {
  ctx.sessions.send(j);
  ctx.sessions.send(r);
  ctx.sessions.sendBox(b);
  ctx.sessions.send(d);
}
`,
    },
  });

  const scan = scanPlugin(locatePlugin(dir));
  const snap = buildSnapshot(scan);
  const ctxPaths = snap.fieldPaths['type:@deepseek-ai/cordis:Context']?.paths ?? [];
  assert.ok(ctxPaths.length >= 2);
  // 通过 CLI write + verify 确认自引用与深层嵌套类型均能稳定扫描并单独编译通过
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const v = runSeamCli(['verify', '--root', dir]);
  assert.equal(v.code, 0, v.stderr);
});

test('回归锚点：$ 前缀事件形参名扫描与判别字段类型拓宽（as string / : any）识别为隐含依赖', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Events { 'session/event'($event: SessionEvent): void; }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

export function apply(ctx: Context) {
  ctx.on('session/event', ($event) => {
    if ($event.type === 'created') {
      console.log($event.id);
    }
    if (($event.type as string) === 'private/a') {
      console.log('private');
    }
    const kind: any = $event.type;
    console.log(kind);
  });
}
`,
    },
  });

  const scan = scanPlugin(locatePlugin(dir));
  const snap = buildSnapshot(scan);

  // 1. `$event` 形参名正常挂到 event:session/event:0 锚点
  const ev0 = snap.fieldPaths['event:session/event:0'];
  assert.ok(ev0, '$ 前缀事件形参应被正常锚定');
  assert.ok(
    ev0.paths.some(
      (p) =>
        JSON.stringify(p.steps) === '[{"narrow":{"discriminant":{"prop":"type","values":["created"]}}},"id"]' &&
        p.nonNull === true,
    ),
  );

  // 2. `($event.type as string)` 与 `const kind: any = $event.type` 均识别为隐含依赖
  assert.ok(scan.implicit.some((x) => x.kind === 'as' && x.text.includes('$event.type as string')));
  assert.ok(scan.implicit.some((x) => x.kind === 'any' && x.text.includes('kind: any')));
});

test('I4：生产源码或独立 .d.ts 存在语法错误时 scan 与 verify 必须显式失败（exit 2），不得空洞放行', (t) => {
  const brokenTs = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) {
    console.log(s.title);
`,
    },
  });

  const rScan = runSeamCli(['scan', '--root', brokenTs]);
  assert.equal(rScan.code, 2, rScan.stderr + rScan.stdout);
  assert.match(rScan.stderr, /语法错误.*src\/index\.ts/);

  const rVerify = runSeamCli(['verify', '--root', brokenTs]);
  assert.equal(rVerify.code, 2, rVerify.stderr + rVerify.stdout);
  assert.match(rVerify.stderr, /语法错误.*src\/index\.ts/);

  const brokenDts = createPluginFixture(t, {
    files: {
      'src/broken.d.ts': `declare module '@deepseek-ai/dsh-session' {\n  interface Session {\n    extra: string;\n`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(_ctx: Context) {}\n`,
    },
  });

  const rDtsScan = runSeamCli(['scan', '--root', brokenDts]);
  assert.equal(rDtsScan.code, 2, rDtsScan.stderr + rDtsScan.stdout);
  assert.match(rDtsScan.stderr, /语法错误.*src\/broken\.d\.ts/);
});

test('scan --write 读取已有快照时仅捕获 UnverifiedError（允许旧版/缺字段迁移），非预期内部异常直接向上抛出', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `export const ok = 1;\n`,
      'coupling.json': JSON.stringify({ schemaVersion: 1, legacy: true }),
    },
  });

  // 1. 旧版或结构不完整快照（抛出 UnverifiedError）→ 返回 null 交由 --write 原地迁移
  assert.equal(readExistingSnapshotForWrite(dir), null);

  // 2. 高版本快照 → 在进入 validateSnapshot 前由 checkSchemaVersion 拒绝（抛出 UnverifiedError）
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION + 1 }));
  assert.throws(() => readExistingSnapshotForWrite(dir), UnverifiedError);

  // 3. 校验器内部抛出非 UnverifiedError（如 TypeError）→ 严禁被裸 catch 吞掉，必须直接向上抛出
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION }));
  assert.throws(
    () =>
      readExistingSnapshotForWrite(dir, () => {
        throw new TypeError('simulated internal validate bug');
      }),
    (err) => err instanceof TypeError && /simulated internal validate bug/.test(err.message),
  );
});

test('N2 方案 A：出现在 inject 中的仅本地声明 Context 扩展成员以 local-context-inject 纳入 --implicit 门禁，非 inject 成员维持仅披露', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/cordis-augment.d.ts': `import '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: { register(def: unknown): void };
    metrics?: { inc(name: string): void };
    betterSidebar: { open(): void };
  }
  interface Events {
    'tools/pre-execute'(name: string): void;
  }
}
`,
      'src/extra-augment.ts': `import type { Context } from '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: { register(def: unknown): void };
  }
}
export function helper(ctx: Context) {
  ctx.tools.register({});
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
export const inject = { tools: { required: true }, metrics: { required: false } };
export function apply(ctx: Context) {
  ctx.tools.register({});
  ctx.metrics?.inc('boot');
  ctx.betterSidebar.open();
  ctx.on('tools/pre-execute', () => {});
}
`,
    },
  });

  // 1. scan 摘要：tools（跨 .d.ts + .ts 重复声明）与 metrics 各归并为 1 条 local-context-inject 隐含依赖，
  //    且不再重复出现在“仅本地声明的上游接口扩展成员”披露清单中；betterSidebar 与 Events 留在披露清单
  const summary = runSeamCli(['scan', '--root', dir]);
  assert.equal(summary.code, 0, summary.stderr + summary.stdout);
  assert.match(summary.stdout, /context#<top>:local-context-inject:tools/);
  assert.match(summary.stdout, /context#<top>:local-context-inject:metrics/);
  const toolsHits = summary.stdout.match(/context#<top>:local-context-inject:tools/g) ?? [];
  assert.equal(toolsHits.length, 1, '跨多文件重复声明的同名属性应归并为 1 条');
  assert.match(summary.stdout, /发现 2 个仅本地声明的上游接口扩展成员/);
  assert.match(summary.stdout, /@deepseek-ai\/cordis#Context: betterSidebar（未在 inject 声明）/);
  assert.match(summary.stdout, /@deepseek-ai\/cordis#Events: tools\/pre-execute/);
  assert.doesNotMatch(summary.stdout, /@deepseek-ai\/cordis#Context:.*\btools\b/);
  assert.doesNotMatch(summary.stdout, /@deepseek-ai\/cordis#Context:.*\bmetrics\b/);

  // 2. 默认 scan --check 仅提示放行 (0)
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const checkDefault = runSeamCli(['scan', '--check', '--root', dir]);
  assert.equal(checkDefault.code, 0, checkDefault.stderr + checkDefault.stdout);
  assert.match(checkDefault.stdout, /context#<top>:local-context-inject:tools/);

  // 3. scan --check --implicit：缺少 local-context-inject 的 defineSeamTest 时阻断 (1)，补齐后通过 (0)
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  const checkMissing = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(checkMissing.code, 1, checkMissing.stderr + checkMissing.stdout);
  assert.match(checkMissing.stderr, /context#<top>:local-context-inject:tools/);
  assert.match(checkMissing.stderr, /context#<top>:local-context-inject:metrics/);

  writeFileSync(
    join(dir, 'tests', 'seam.test.ts'),
    [
      `defineSeamTest('context#<top>:local-context-inject:tools', () => {});`,
      `defineSeamTest('context#<top>:local-context-inject:metrics', () => {});`,
    ].join('\n') + '\n',
  );
  const checkOk = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(checkOk.code, 0, checkOk.stderr + checkOk.stdout);
  assert.match(checkOk.stdout, /隐含依赖覆盖校验通过（2 处）/);

  // 4. 补齐显式 import 真实提供方包后，tools 自动获得上游声明锚定并脱离 local-context-inject 门禁
  const anchoredDir = createPluginFixture(t, {
    manifest: {
      name: 'n2-anchored-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-tools': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `export interface Session { id: string; }\n`,
      },
      '@deepseek-ai/dsh-tools': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ToolService { register(def: unknown): void; }
declare module '@deepseek-ai/cordis' {
  interface Context { tools: ToolService; }
}
`,
      },
    },
    files: {
      'src/cordis-augment.d.ts': `import type { ToolService } from '@deepseek-ai/dsh-tools';
declare module '@deepseek-ai/cordis' {
  interface Context { tools: ToolService; }
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
export const inject = ['tools'];
export function apply(ctx: Context) { ctx.tools.register({}); }
`,
    },
  });
  const anchoredScan = scanPlugin(locatePlugin(anchoredDir));
  assert.equal(anchoredScan.implicit.length, 0);
  assert.equal(anchoredScan.localOnlyAugmentations.length, 0);

  // 5. 多编译单元：Unit A 在本地声明 Context.tools，Unit B 未包含该声明且直接访问 ctx.tools（undeclared-context）→ 按属性名去重不重复拆条
  const mixedUnitsDir = createPluginFixture(t, {
    files: {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.a.json' }, { path: './tsconfig.b.json' }],
      }),
      'tsconfig.a.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/aug.d.ts', 'src/a.ts'],
      }),
      'tsconfig.b.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/b.ts'],
      }),
      'src/aug.d.ts': `import '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
  interface Context { tools: { run(): void }; }
}
`,
      'src/a.ts': `import type { Context } from '@deepseek-ai/cordis';
export const inject = ['tools'];
export function applyA(ctx: Context) { ctx.tools.run(); }
`,
      'src/b.ts': `import type { Context } from '@deepseek-ai/cordis';
export function applyB(ctx: Context) {
  // @ts-expect-error undeclared in unit B
  ctx.tools.run();
}
`,
    },
  });
  const mixedScan = scanPlugin(locatePlugin(mixedUnitsDir));
  const toolImplicit = mixedScan.implicit.filter((x) => x.id.endsWith(':tools'));
  assert.equal(toolImplicit.length, 1, '同一属性跨单元不应同时产出 undeclared-context 与 local-context-inject');
});

test('多编译单元共享文件且命中隐含依赖子集不同时，合并后必须统一按文件重编 ~2 后缀且无重复 ID', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `export interface Session { id: string; }\n`,
      },
    },
    files: {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.a.json' }, { path: './tsconfig.b.json' }],
      }),
      'tsconfig.a.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/a-types.d.ts', 'src/shared.ts'],
      }),
      'tsconfig.b.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/b-types.d.ts', 'src/shared.ts'],
      }),
      // Unit A：仅 BoxB 指向真实上游 Session → 只命中 shared.ts 第二处 `v as unknown`
      'src/a-types.d.ts': `declare global {
  interface BoxA { localOnly: number; }
  type BoxB = import('@deepseek-ai/dsh-session').Session;
}
export {};
`,
      // Unit B：BoxA 与 BoxB 均指向真实上游 Session → 同时命中第一处与第二处 `v as unknown`
      'src/b-types.d.ts': `declare global {
  type BoxA = import('@deepseek-ai/dsh-session').Session;
  type BoxB = import('@deepseek-ai/dsh-session').Session;
}
export {};
`,
      'src/shared.ts': `export function run(a: BoxA, b: BoxB) {
  {
    const v = a;
    void (v as unknown);
  }
  {
    const v = b;
    void (v as unknown);
  }
}
`,
    },
  });

  const scan = scanPlugin(locatePlugin(dir));
  const asItems = scan.implicit.filter((x) => x.kind === 'as');
  assert.equal(asItems.length, 2, `应合并出 2 处隐含依赖，实际: ${JSON.stringify(asItems)}`);
  assert.deepEqual(
    asItems.map((x) => x.id),
    ['src/shared.ts#run:as:v as unknown', 'src/shared.ts#run:as:v as unknown~2'],
  );
  assert.equal(asItems[0].line < asItems[1].line, true, '行号靠前者应获得基础 ID，后者获得 ~2');
});
