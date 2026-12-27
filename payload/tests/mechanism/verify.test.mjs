// verify 编译层机制测试：probe（非空/守卫/删字段/判别字面量/事件/for...of）、dts-check（独立 .d.ts 隔离/合并冲突）、
// 单文件契约模式、--types-root、0/0 合法插件（exit 0 + 显式提示）与前置 exit 2 边界。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runVerifyOnTarget } from '../../scripts/lib/commands/verify.mjs';
import { runDtsCheck } from '../../scripts/lib/dts-check.mjs';
import { prepareEnvironment } from '../../scripts/lib/env.mjs';
import { readManifest } from '../../scripts/lib/package-json.mjs';
import { loadTypeScript } from '../../scripts/lib/ts-loader.mjs';
import {
  DEFAULT_SESSION_DTS,
  ROOT_CLI,
  TOOL_NODE_MODULES,
  buildFakeTarball,
  createFakeNpmBin,
  createPluginFixture,
  createTypesRoot,
  runSeamCli,
  writeFakeUpstream,
} from './helpers.mjs';

test('verify 基础裁决：兼容(0)、删字段(1)、非空变可空(1)、有守卫读取(0)、!== null 仅守卫 null(0/1)', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  guardedIf: string;
  guardedNullish: string;
  guardedOpt: string;
  nullOnly: string;
  aliasUnguarded: string;
  aliasGuarded: string;
}
export interface SessionService {
  get(id: string): Session | undefined;
  cb?: (this: SessionService, x: string) => number;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

export function apply(ctx: Context) {
  ctx.sessions.cb?.('hi');
  const s = ctx.sessions.get('a');
  if (!s) return;
  console.log(s.title);
  if (s.guardedIf) console.log(s.guardedIf);
  console.log(s.guardedNullish ?? 'fallback');
  console.log(s.guardedOpt?.length);
  if (s.nullOnly !== null) console.log(s.nullOnly);
  const a1 = s.aliasUnguarded;
  console.log(a1);
  const a2 = s.aliasGuarded;
  if (a2) console.log(a2);
}
`,
    },
  });

  // 1. 兼容（零配置内存扫描模式，支持 --repo 别名）→ 0
  const ok = runSeamCli(['verify', '--repo', dir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /单独编译通过/);

  // 2. 所有受守卫字段变为可空，未受守卫字段保持非空（nullOnly 变为 string | null）→ 0
  const compatNullable = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      version: '0.2.3-rc.1',
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  guardedIf: string | undefined;
  guardedNullish: string | undefined;
  guardedOpt: string | undefined;
  nullOnly: string | null;
  aliasUnguarded: string;
  aliasGuarded: string | undefined;
}
export interface SessionService {
  get(id: string): Session | undefined;
  cb?: (this: SessionService, x: string) => number;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const okGuarded = runSeamCli(['verify', '--root', dir, '--types-root', compatNullable]);
  assert.equal(okGuarded.code, 0, okGuarded.stderr + okGuarded.stdout);

  // 3. 盲区 1：未受守卫的 s.title 从 string 变为 string | undefined → 1，且定位到 src/index.ts:8
  const nullableTitle = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      version: '0.2.3-rc.1',
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string | undefined;
  guardedIf: string;
  guardedNullish: string;
  guardedOpt: string;
  nullOnly: string;
  aliasUnguarded: string;
  aliasGuarded: string;
}
export interface SessionService {
  get(id: string): Session | undefined;
  cb?: (this: SessionService, x: string) => number;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const failNullable = runSeamCli(['verify', '--root', dir, '--types-root', nullableTitle]);
  assert.equal(failNullable.code, 1, failNullable.stderr + failNullable.stdout);
  assert.match(failNullable.stderr, /非空约束/);
  assert.match(failNullable.stderr, /变为可空/);
  assert.match(failNullable.stderr, /src\/index\.ts:8/);

  // 4. 只守卫了 !== null 的字段变为 string | undefined → 1
  const undefNullOnly = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      version: '0.2.3-rc.1',
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  guardedIf: string;
  guardedNullish: string;
  guardedOpt: string;
  nullOnly: string | undefined;
  aliasUnguarded: string;
  aliasGuarded: string;
}
export interface SessionService {
  get(id: string): Session | undefined;
  cb?: (this: SessionService, x: string) => number;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const failNullOnly = runSeamCli(['verify', '--root', dir, '--types-root', undefNullOnly]);
  assert.equal(failNullOnly.code, 1, failNullOnly.stderr + failNullOnly.stdout);
  assert.match(failNullOnly.stderr, /非空约束/);
  assert.match(failNullOnly.stderr, /nullOnly/);

  // 5. 删字段（删除 aliasUnguarded）→ 1，报 TS2339
  const removedField = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      version: '0.2.3-rc.1',
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  guardedIf: string;
  guardedNullish: string;
  guardedOpt: string;
  nullOnly: string;
  aliasGuarded: string;
}
export interface SessionService {
  get(id: string): Session | undefined;
  cb?: (this: SessionService, x: string) => number;
}
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const failRemoved = runSeamCli(['verify', '--root', dir, '--types-root', removedField]);
  assert.equal(failRemoved.code, 1, failRemoved.stderr + failRemoved.stdout);
  assert.match(failRemoved.stderr, /TS(2339|2551)/);
  assert.match(failRemoved.stderr, /aliasUnguarded/);
});

test('verify 判别字面量删除(1) 与 事件签名变化(1 / 0)', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  status: 'open' | 'closed' | 'paused';
}
export type SessionEvent =
  | { type: 'created'; id: string }
  | { type: 'closed'; reason: string }
  | { type: 'archived'; at: number };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
    'session/ping'(token: string): void;
  }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

export function apply(ctx: Context) {
  const s = ctx.sessions.current();
  switch (s.status) {
    case 'closed':
      break;
  }
  ctx.on('session/event', (session, ev) => {
    if (ev.type === 'created' || ev.type === 'closed') {
      console.log(ev.type, session.id);
    }
  });
  ctx.on('session/ping', (token: string) => {
    console.log(token);
  });
}
`,
    },
  });

  assert.equal(runSeamCli(['verify', '--root', dir]).code, 0);

  // 1. 删除 switch 判别字面量 'closed' → 1 (TS2367)
  const dropSwitchLit = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'paused'; }
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
    'session/ping'(token: string): void;
  }
}
`,
    },
  });
  const r1 = runSeamCli(['verify', '--root', dir, '--types-root', join(dropSwitchLit, 'node_modules')]);
  assert.equal(r1.code, 1, r1.stderr + r1.stdout);
  assert.match(r1.stderr, /TS(2367|2678)/);

  // 2. 多值判别（created || closed）中删掉 closed → 1 (TS2367)
  const dropOneOfTwo = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'closed'; }
export type SessionEvent = { type: 'created'; id: string } | { type: 'archived'; at: number };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
    'session/ping'(token: string): void;
  }
}
`,
    },
  });
  const r2 = runSeamCli(['verify', '--root', dir, '--types-root', dropOneOfTwo]);
  assert.equal(r2.code, 1, r2.stderr + r2.stdout);
  assert.match(r2.stderr, /TS2367/);

  // 3. 事件参数减少（2 → 1）→ 1
  const fewerEventArgs = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'closed'; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session): void;
    'session/ping'(token: string): void;
  }
}
`,
    },
  });
  const r3 = runSeamCli(['verify', '--root', dir, '--types-root', fewerEventArgs]);
  assert.equal(r3.code, 1, r3.stderr + r3.stdout);
  assert.match(r3.stderr, /TS(2345|2493)/);

  // 4. 事件参数类型改为不兼容类型（string → number）→ 1
  const wrongParamType = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'closed'; }
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
    'session/ping'(token: number): void;
  }
}
`,
    },
  });
  const r4 = runSeamCli(['verify', '--root', dir, '--types-root', wrongParamType]);
  assert.equal(r4.code, 1, r4.stderr + r4.stdout);
  assert.match(r4.stderr, /TS2345/);

  // 5. 事件被删除 → 1
  const deletedEvent = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'closed'; }
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
  }
}
`,
    },
  });
  const r5 = runSeamCli(['verify', '--root', dir, '--types-root', deletedEvent]);
  assert.equal(r5.code, 1, r5.stderr + r5.stdout);
  assert.match(r5.stderr, /session\/ping/);

  // 6. 事件增加额外参数（2 → 3）仍兼容 → 0
  const extraEventArg = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; status: 'open' | 'closed'; }
export type SessionEvent = { type: 'created'; id: string } | { type: 'closed'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { current(): Session }; }
  interface Events {
    'session/event'(session: Session, event: SessionEvent, extra: boolean): void;
    'session/ping'(token: string, seq: number): void;
  }
}
`,
    },
  });
  assert.equal(runSeamCli(['verify', '--root', dir, '--types-root', extraEventArg]).code, 0);
});

test('verify 独立 .d.ts 与声明合并冲突：Context 未声明属性提示(0)、独立 .d.ts 引用断裂(1)、独立/内联声明冲突(1)、忽略 node_modules 内部错误(0)', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
      },
    },
    files: {
      'types/ext.d.ts': `import type { Session } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/cordis' {
  interface Context {
    pluginCustom: Session;
  }
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

declare module '@deepseek-ai/cordis' {
  interface Context {
    inlineFlag: string;
  }
}

export const inject = ['sessions', 'runtimeSvc'];

export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
  // @ts-expect-error undeclared Context property
  ctx.runtimeSvc.ping();
}
`,
    },
  });

  // 1. Context 未声明属性不阻断(0)且提示；外部 node_modules 存在无关错误时 dts-check 必须过滤掉(0)
  const noisyUpstream = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export type BrokenInternalInNodeModules = NonExistentInternalType;
export interface Session { id: string; title: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const ok = runSeamCli(['verify', '--root', dir, '--types-root', noisyUpstream]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /独立 \.d\.ts 检查通过/);
  assert.match(ok.stdout, /Context 未声明属性/);
  assert.match(ok.stdout, /runtimeSvc/);

  // 2. 独立 .d.ts 内部引用断裂（Session 被删）→ 1，报在 types/ext.d.ts
  const brokenDtsRef = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface SessionV2 { id: string; title: string; }
export interface SessionService { get(id: string): SessionV2 | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const failDtsRef = runSeamCli(['verify', '--root', dir, '--types-root', brokenDtsRef]);
  assert.equal(failDtsRef.code, 1, failDtsRef.stderr + failDtsRef.stdout);
  assert.match(failDtsRef.stderr, /types\/ext\.d\.ts/);
  assert.match(failDtsRef.stderr, /TS(2305|2724)/);

  // 3. 独立 .d.ts 的声明合并冲突 → 1 (TS2717)
  const dtsConflict = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionService;
    pluginCustom: number;
  }
}
`,
    },
  });
  const failDtsConflict = runSeamCli(['verify', '--root', dir, '--types-root', dtsConflict]);
  assert.equal(failDtsConflict.code, 1, failDtsConflict.stderr + failDtsConflict.stdout);
  assert.match(failDtsConflict.stderr, /types\/ext\.d\.ts/);
  assert.match(failDtsConflict.stderr, /TS2717/);

  // 4. 内联 augmentation 合并冲突 → 1 (TS2717)
  const inlineConflict = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionService;
    inlineFlag: number;
  }
}
`,
    },
  });
  const failInlineConflict = runSeamCli(['verify', '--root', dir, '--types-root', inlineConflict]);
  assert.equal(failInlineConflict.code, 1, failInlineConflict.stderr + failInlineConflict.stdout);
  assert.match(failInlineConflict.stderr, /TS2717/);
  assert.match(failInlineConflict.stderr, /inlineFlag/);
});

test('verify 单文件契约模式：升级本地 node_modules 删除已声明 Context 属性后，coupling.json 仍能拦住(1)', (t) => {
  const dir = createPluginFixture(t, {
    manifest: {
      name: 'test-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '^0.2.2-rc.5' },
    },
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

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);

  // 直接升级本地 node_modules（满足 ^0.2.2-rc.5），把 Context.sessions 删除
  writeFakeUpstream(dir, '@deepseek-ai/dsh-session', {
    version: '0.2.3-rc.1',
    dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Context {}
}
`,
  });

  const v = runSeamCli(['verify', '--root', dir]);
  assert.equal(v.code, 1, v.stderr + v.stdout);
  assert.match(v.stderr, /TS2339/);
  assert.match(v.stderr, /sessions/);
});

test('verify 入口删失(exit 1) vs 缺包(exit 2) 边界；纯 .d.ts 插件与纯 manifest 插件(0 + 0/0 边界提示)', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: DEFAULT_SESSION_DTS,
        manifest: {
          exports: {
            '.': { types: './index.d.ts', default: './index.js' },
            './sub': { types: './sub.d.ts', default: './sub.js' },
          },
        },
      },
    },
    files: {
      'node_modules/@deepseek-ai/dsh-session/sub.d.ts': `export interface SubThing { code: number; }\n`,
      'node_modules/@deepseek-ai/dsh-session/sub.js': `export {};\n`,
      'src/index.ts': `import type { SubThing } from '@deepseek-ai/dsh-session/sub';
export function use(x: SubThing) { console.log(x.code); }
`,
    },
  });
  assert.equal(runSeamCli(['verify', '--root', dir]).code, 0);

  // 子路径入口删失 → exit 1 (TS2307)
  const droppedSubpath = createTypesRoot(t, { '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS } });
  const failSub = runSeamCli(['verify', '--root', dir, '--types-root', droppedSubpath]);
  assert.equal(failSub.code, 1, failSub.stderr + failSub.stdout);
  assert.match(failSub.stderr, /TS2307/);

  // types-root 缺失耦合面引用的包（不回退本地旧版）→ exit 2
  const missingPkg = createTypesRoot(t, { '@deepseek-ai/dsh-other': { dts: `export interface Other {}\n` } });
  const failMissing = runSeamCli(['verify', '--root', dir, '--types-root', missingPkg]);
  assert.equal(failMissing.code, 2, failMissing.stderr + failMissing.stdout);
  assert.match(failMissing.stderr, /缺少耦合面引用的上游包/);

  // 纯独立 .d.ts 插件 → exit 0 + 无 TypeScript 源码耦合面提示 + 独立 .d.ts 通过
  const dtsOnly = createPluginFixture(t, {
    files: { 'types/local.d.ts': `export interface LocalOnly { ok: boolean; }\n` },
  });
  const rDtsOnly = runSeamCli(['verify', '--root', dtsOnly]);
  assert.equal(rDtsOnly.code, 0, rDtsOnly.stderr + rDtsOnly.stdout);
  assert.match(rDtsOnly.stdout, /无 TypeScript 源码耦合面/);
  assert.match(rDtsOnly.stdout, /独立 \.d\.ts 检查通过/);

  // 纯 manifest / 纯 JS 合法 DSH 插件 → exit 0 + 显式边界提示
  const manifestOnly = createPluginFixture(t, {
    manifest: {
      name: 'manifest-only-plugin',
      version: '1.0.0',
      dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] } },
    },
    withCordis: false,
    upstreams: {},
  });
  const rManifestOnly = runSeamCli(['verify', '--root', manifestOnly]);
  assert.equal(rManifestOnly.code, 0, rManifestOnly.stderr + rManifestOnly.stdout);
  assert.match(rManifestOnly.stdout, /无 TypeScript 源码耦合面/);
  assert.match(rManifestOnly.stdout, /装配层检查通过/);
  assert.match(rManifestOnly.stdout, /manifest 声明面/);
});

test('verify 前置错误与退出码 2 边界：互斥参数、缺失 node_modules、旧版/高版本/损坏/缺 fieldPaths coupling.json、缺失 .d.ts', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(ctx: Context) { void ctx; }\n`,
    },
  });

  // --upstream 与 --types-root 互斥 → 2
  assert.equal(runSeamCli(['verify', '--root', dir, '--upstream', '0.2.2', '--types-root', dir]).code, 2);

  // --types-root 不存在 → 2
  assert.equal(runSeamCli(['verify', '--root', dir, '--types-root', join(dir, 'nope')]).code, 2);

  // coupling.json 缺少 fieldPaths → 2
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, package: 'test-plugin' }));
  assert.equal(runSeamCli(['verify', '--root', dir]).code, 2);

  // coupling.json 旧版 v1 → 2（提示 scan --write 迁移）
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 1, fieldPaths: {} }));
  const oldV1 = runSeamCli(['verify', '--root', dir]);
  assert.equal(oldV1.code, 2);
  assert.match(oldV1.stderr, /scan --write/);

  // coupling.json 高版本 → 2
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 99, fieldPaths: {} }));
  assert.equal(runSeamCli(['verify', '--root', dir]).code, 2);

  // coupling.json 损坏 → 2
  writeFileSync(join(dir, 'coupling.json'), '{ bad json');
  assert.equal(runSeamCli(['verify', '--root', dir]).code, 2);

  // coupling.json 指向已删除的独立 .d.ts → 2
  writeFileSync(
    join(dir, 'coupling.json'),
    JSON.stringify({
      schemaVersion: 2,
      package: 'test-plugin',
      upstream: { packages: ['@deepseek-ai/cordis'] },
      imports: ['@deepseek-ai/cordis'],
      declarationFiles: ['types/gone.d.ts'],
      augmentations: [],
      anchoredAugmentations: [],
      injectedServices: [],
      contextProperties: { declared: [], undeclared: [] },
      hooks: [],
      fieldPaths: {},
    }),
  );
  const goneDts = runSeamCli(['verify', '--root', dir]);
  assert.equal(goneDts.code, 2);
  assert.match(goneDts.stderr, /独立声明文件不存在/);

  // 场景 3 顺序约束：同时存在损坏/旧版/缺 fieldPaths 的 coupling.json 与缺失 node_modules 时，
  // 必须先完成 2.2.2 输入/Schema 校验报错，而非先报 2.3.1 缺依赖
  const badSnapAndNoNm = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    files: { 'coupling.json': '{ bad json' },
  });
  const rBadFirst = runSeamCli(['verify', '--root', badSnapAndNoNm]);
  assert.equal(rBadFirst.code, 2);
  assert.match(rBadFirst.stderr, /coupling\.json/);
  assert.doesNotMatch(rBadFirst.stderr, /未找到目标 @deepseek-ai\/\* 依赖环境/);

  writeFileSync(join(badSnapAndNoNm, 'coupling.json'), JSON.stringify({ schemaVersion: 1, fieldPaths: {} }));
  const rLegacyFirst = runSeamCli(['verify', '--root', badSnapAndNoNm]);
  assert.equal(rLegacyFirst.code, 2);
  assert.match(rLegacyFirst.stderr, /schemaVersion|scan --write/);
  assert.doesNotMatch(rLegacyFirst.stderr, /未找到目标 @deepseek-ai\/\* 依赖环境/);

  writeFileSync(join(badSnapAndNoNm, 'coupling.json'), JSON.stringify({ schemaVersion: 2, package: 'test-plugin' }));
  const rMissingFpFirst = runSeamCli(['verify', '--root', badSnapAndNoNm]);
  assert.equal(rMissingFpFirst.code, 2);
  assert.match(rMissingFpFirst.stderr, /fieldPaths/);
  assert.doesNotMatch(rMissingFpFirst.stderr, /未找到目标 @deepseek-ai\/\* 依赖环境/);

  // 无 node_modules/@deepseek-ai（单文件快照模式且无 --types-root）→ 2
  const noNm = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(ctx: Context) { void ctx; }\n`,
      'coupling.json': JSON.stringify({
        schemaVersion: 2,
        package: 'test-plugin',
        upstream: { packages: ['@deepseek-ai/cordis'] },
        imports: ['@deepseek-ai/cordis'],
        declarationFiles: [],
        augmentations: [],
        anchoredAugmentations: [],
        injectedServices: [],
        contextProperties: { declared: [], undeclared: [] },
        hooks: [],
        fieldPaths: {},
      }),
    },
  });
  const rNoNm = runSeamCli(['verify', '--root', noNm]);
  assert.equal(rNoNm.code, 2);
  assert.match(rNoNm.stderr, /未找到目标 @deepseek-ai\/\* 依赖环境/);

  // 根 cli.mjs 转发
  if (existsSync(ROOT_CLI)) {
    const okDir = createPluginFixture(t, {
      files: {
        'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) { void ctx.sessions.get('1'); }\n`,
      },
    });
    assert.equal(runSeamCli(['verify', '--repo', okDir], { bin: ROOT_CLI }).code, 0);
  }
});

test('本地自定义模块声明（Boundary A）：未声明未安装归入隐含依赖、不进上游包集合、内部真实引用仍由 dts-check 校验', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/dsh-modules.d.ts': `declare module '@deepseek-ai/dsh-tools' {
  import type { Session } from '@deepseek-ai/dsh-session';
  export interface ToolExec { name: string; session?: Session; }
  export function defineTool(name: string): ToolExec;
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  export interface SlotMap {}
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolExec } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-client-ui-slots/client';

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap { myPlugin: string; }
}

export function apply(ctx: Context, s: Session) {
  const a: ToolExec = defineTool('a');
  const b: ToolExec = defineTool('b');
  console.log(a.name, b.name, s.title, ctx.sessions.get('1'));
}
`,
    },
  });

  // 1. 扫描：本地自定义模块声明不进 imports / upstream.packages / augmentations / fieldPaths，且以 declare module 为单位合并为 2 条 ambient 隐含依赖（不按 2 次调用拆条）
  const scanJson = runSeamCli(['scan', '--json', '--root', dir]);
  assert.equal(scanJson.code, 0, scanJson.stderr);
  const snap = JSON.parse(scanJson.stdout);
  assert.deepEqual(snap.imports, ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session']);
  assert.deepEqual(snap.upstream.packages, ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session']);
  assert.deepEqual(snap.augmentations, []);
  assert.equal(Object.keys(snap.fieldPaths).some((k) => k.includes('dsh-tools')), false);
  assert.deepEqual(snap.declarationFiles, ['src/dsh-modules.d.ts']);

  // 2. 零配置 verify 与单文件契约 verify 及 --types-root 跨版本 verify 均通过（exit 0），且终端提示隐含依赖
  const vZero = runSeamCli(['verify', '--root', dir]);
  assert.equal(vZero.code, 0, vZero.stderr + vZero.stdout);
  assert.match(vZero.stdout, /ambient:declare module "@deepseek-ai\/dsh-tools"/);
  assert.match(vZero.stdout, /ambient:declare module "@deepseek-ai\/dsh-client-ui-slots\/client"/);
  assert.match(vZero.stdout, /独立 \.d\.ts 检查通过/);

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const vSnap = runSeamCli(['verify', '--root', dir]);
  assert.equal(vSnap.code, 0, vSnap.stderr + vSnap.stdout);

  const nextTypes = createTypesRoot(t, { '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS } });
  const vCross = runSeamCli(['verify', '--root', dir, '--types-root', nextTypes]);
  assert.equal(vCross.code, 0, vCross.stderr + vCross.stdout);

  // 3. scan --check --implicit 要求 defineSeamTest 覆盖每条 ambient 声明
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 1);
  writeFileSync(
    join(dir, 'tests', 'seam.test.ts'),
    [
      `defineSeamTest('src/dsh-modules.d.ts#<top>:ambient:declare module "@deepseek-ai/dsh-tools"', () => {});`,
      `defineSeamTest('src/dsh-modules.d.ts#<top>:ambient:declare module "@deepseek-ai/dsh-client-ui-slots/client"', () => {});`,
    ].join('\n') + '\n',
  );
  assert.equal(runSeamCli(['scan', '--check', '--implicit', '--root', dir]).code, 0);

  // 4. 独立 .d.ts 内部对真实上游包的类型引用断裂（Session 被删除）→ dts-check 仍能拦截并报 exit 1
  const brokenTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';\nexport interface SessionService { get(id: string): undefined; }\ndeclare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }\n`,
    },
  });
  const vBrokenDts = runSeamCli(['verify', '--root', dir, '--types-root', brokenTypes]);
  assert.equal(vBrokenDts.code, 1, vBrokenDts.stderr + vBrokenDts.stdout);
  assert.match(vBrokenDts.stderr, /TS2305/);

  // 5. 已有真实上游包（package.json 声明且已安装）+ 本地 .d.ts 扩展：不归入 ambient 隐含依赖，保持真实静态耦合
  const anchoredDir = createPluginFixture(t, {
    files: {
      'src/local-ext.d.ts': `export {};\ndeclare module '@deepseek-ai/dsh-session' { export interface LocalExtra { flag: boolean; } }\n`,
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';\nexport function f(s: Session) { return s.id; }\n`,
    },
  });
  const anchoredSummary = runSeamCli(['scan', '--root', anchoredDir]);
  assert.equal(anchoredSummary.code, 0, anchoredSummary.stderr);
  assert.doesNotMatch(anchoredSummary.stdout, /:ambient:/);
  assert.equal(runSeamCli(['verify', '--root', anchoredDir]).code, 0);

  // 6. 无本地 .d.ts 兜底的悬空导入 → 仍由环境准备阶段报 exit 2（本地未安装）
  const danglingDir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Ghost } from '@deepseek-ai/dsh-ghost';\nexport function g(x: Ghost) { void x; }\n`,
    },
  });
  const vDangling = runSeamCli(['verify', '--root', danglingDir]);
  assert.equal(vDangling.code, 2, vDangling.stderr + vDangling.stdout);
  assert.match(vDangling.stderr, /本地未安装耦合面引用的上游包：@deepseek-ai\/dsh-ghost/);

  // 7. 纯本地自定义模块声明插件（无 @deepseek-ai/* 依赖且无 node_modules/@deepseek-ai）→ scan 与 verify 均 exit 0
  const ambientOnlyDir = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    manifest: { name: 'ambient-only-plugin', version: '1.0.0', dsh: {} },
    files: {
      'src/dsh-modules.d.ts': `declare module '@deepseek-ai/dsh-tools' { export function ping(): void; }\n`,
      'src/index.ts': `import { ping } from '@deepseek-ai/dsh-tools';\nexport function run() { ping(); }\n`,
    },
  });
  const rAmbOnly = runSeamCli(['verify', '--root', ambientOnlyDir]);
  assert.equal(rAmbOnly.code, 0, rAmbOnly.stderr + rAmbOnly.stdout);
  assert.match(rAmbOnly.stdout, /ambient:declare module "@deepseek-ai\/dsh-tools"/);

  // 8. L2A-2：无顶层 import/export 的 .ts 脚本文件中的 declare module 不纳入本地自定义模块声明，
  // 离线 verify 报 exit 2 并给出可操作提示（无论仓内是否已有其他 node_modules/@deepseek-ai 包）
  const scriptTsAmbientDir = createPluginFixture(t, {
    files: {
      'src/shims.ts': `declare module '@deepseek-ai/dsh-ghost-mod' { export function ping(): void; }\n`,
      'src/index.ts': `import { ping } from '@deepseek-ai/dsh-ghost-mod';\nexport function run() { ping(); }\n`,
    },
  });
  const rScriptTs = runSeamCli(['verify', '--root', scriptTsAmbientDir]);
  assert.equal(rScriptTs.code, 2, rScriptTs.stderr + rScriptTs.stdout);
  assert.match(rScriptTs.stderr, /@deepseek-ai\/dsh-ghost-mod/);
  assert.match(rScriptTs.stderr, /独立 \.d\.ts/);

  const scriptTsNoNmDir = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    manifest: { name: 'script-ts-no-nm', version: '1.0.0', dsh: {} },
    files: {
      'src/shims.ts': `declare module '@deepseek-ai/dsh-ghost-mod' { export function ping(): void; }\n`,
      'src/index.ts': `import { ping } from '@deepseek-ai/dsh-ghost-mod';\nexport function run() { ping(); }\n`,
    },
  });
  const rScriptTsNoNm = runSeamCli(['verify', '--root', scriptTsNoNmDir]);
  assert.equal(rScriptTsNoNm.code, 2, rScriptTsNoNm.stderr + rScriptTsNoNm.stdout);
  assert.match(rScriptTsNoNm.stderr, /独立 \.d\.ts/);
});

test('回归锚点：仅通过内联 declare module 耦合的上游包在 verify --upstream 下仍被拉取并检出冲突', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-aug-up-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const tarStore = join(work, 'tars');
  mkdirSync(tarStore, { recursive: true });

  const uiTar = join(tarStore, 'ui.tgz');
  const slotsOkTar = join(tarStore, 'slots-ok.tgz');
  const slotsConflictTar = join(tarStore, 'slots-conflict.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-ui',
    {
      version: '0.3.0-rc.1',
      manifest: { dependencies: { '@deepseek-ai/dsh-slots': '0.3.0-rc.1' } },
      dts: `import type { SlotMap } from '@deepseek-ai/dsh-slots';\nexport interface UiHost { slots: SlotMap; }\n`,
    },
    uiTar,
  );
  const uiConflictTar = join(tarStore, 'ui-conflict.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-ui',
    {
      version: '0.3.0-rc.2',
      manifest: { dependencies: { '@deepseek-ai/dsh-slots': '0.3.0-rc.2' } },
      dts: `import type { SlotMap } from '@deepseek-ai/dsh-slots';\nexport interface UiHost { slots: SlotMap; }\n`,
    },
    uiConflictTar,
  );
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-slots',
    { version: '0.3.0-rc.1', dts: `export interface SlotMap { builtIn: string; }\n` },
    slotsOkTar,
  );
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-slots',
    { version: '0.3.0-rc.2', dts: `export interface SlotMap { myKey: number; }\n` },
    slotsConflictTar,
  );

  // 注意：src/index.ts 未直接 import '@deepseek-ai/dsh-slots'，仅通过 dsh-ui 传递加载并用内联 declare module 扩展 SlotMap
  const dir = createPluginFixture(t, {
    manifest: {
      name: 'aug-only-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-ui': '0.2.2-rc.5',
        '@deepseek-ai/dsh-slots': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-ui': {
        version: '0.2.2-rc.5',
        dts: `import type { SlotMap } from '@deepseek-ai/dsh-slots';\nexport interface UiHost { slots: SlotMap; }\n`,
      },
      '@deepseek-ai/dsh-slots': { version: '0.2.2-rc.5', dts: `export interface SlotMap { builtIn: string; }\n` },
    },
    files: {
      'src/index.ts': `import type { UiHost } from '@deepseek-ai/dsh-ui';
declare module '@deepseek-ai/dsh-slots' {
  interface SlotMap {
    myKey: string;
  }
}
export function read(u: UiHost) { return u.slots.myKey; }
`,
    },
  });

  const binDir = createFakeNpmBin(t, {
    views: {
      '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh@0.3.0-rc.2': { status: 0, stdout: '"0.3.0-rc.2"\n' },
    },
    packs: {
      '@deepseek-ai/dsh-ui@0.3.0-rc.1': uiTar,
      '@deepseek-ai/dsh-ui@0.3.0-rc.2': uiConflictTar,
      '@deepseek-ai/dsh-slots@0.3.0-rc.1': slotsOkTar,
      '@deepseek-ai/dsh-slots@0.3.0-rc.2': slotsConflictTar,
    },
  });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

  const ok = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  // 目标版本将 SlotMap.myKey 改为 number → 必须拉取 dsh-slots 并检出声明合并冲突（TS2717 → exit 1）
  const conflict = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.2'], { env });
  assert.equal(conflict.code, 1, conflict.stderr + conflict.stdout);
  assert.match(conflict.stderr, /TS2717/);
});

test('verify 非 void 返回值事件 hook（waterfall/bail 中间件）：兼容不误报 TS2345，参数不兼容仍拦截', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-tools': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ToolExec { name: string; }
export type Decision = { kind: 'allow' } | { kind: 'deny' };
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(exec: ToolExec, next: () => Promise<Decision>): Promise<Decision>;
  }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { ToolExec } from '@deepseek-ai/dsh-tools';

export function apply(ctx: Context) {
  ctx.on('tools/pre-execute', async (exec: ToolExec, next) => {
    console.log(exec.name);
    return next();
  });
}
`,
    },
  });

  // 1. 本地兼容：不应因探针空函数体返回 void 误报 TS2345
  const ok = runSeamCli(['verify', '--root', dir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  // 2. 目标版本改变事件第一个参数类型（ToolExec → string）→ 仍应准确检出 TS2345 (exit 1)
  const changedParam = createTypesRoot(t, {
    '@deepseek-ai/dsh-tools': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ToolExec { name: string; }
export type Decision = { kind: 'allow' } | { kind: 'deny' };
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(exec: string, next: () => Promise<Decision>): Promise<Decision>;
  }
}
`,
    },
  });
  const fail = runSeamCli(['verify', '--root', dir, '--types-root', changedParam]);
  assert.equal(fail.code, 1, fail.stderr + fail.stdout);
  assert.match(fail.stderr, /TS2345/);
});

test('verify 快照模式不再隐式重扫本地，且非预期工具内部异常直接向上抛出', async (t) => {
  const typesRoot = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
  });

  // 1. 有合法 coupling.json 且本地未安装 node_modules 时，使用 --types-root 验证直接基于快照通过且不触发本地辅助扫描
  const dir = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    manifest: {
      name: 'snapshot-pure-read',
      version: '1.0.0',
      type: 'module',
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
      dsh: { client: { inject: ['./dist/client.js'] } },
    },
    files: {
      'src/index.ts': `export const hello = 'world';\n`,
      'coupling.json': JSON.stringify(
        {
          schemaVersion: 2,
          package: 'snapshot-pure-read',
          upstream: { packages: [] },
          imports: [],
          declarationFiles: [],
          augmentations: [],
          anchoredAugmentations: [],
          injectedServices: [],
          contextProperties: { declared: [], undeclared: [] },
          hooks: [],
          fieldPaths: {},
        },
        null,
        2,
      ),
    },
  });

  const r = runSeamCli(['verify', '--root', dir, '--types-root', typesRoot]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stdout, /辅助扫描/);

  // 2. 非预期工具内部异常（非 UnverifiedError）：不得被裸 catch 吞掉，必须直接向上抛出（CLI 顶层据此报 exit 2）
  const poisonManifest = {
    name: 'snapshot-internal-err',
    version: '1.0.0',
    get dsh() {
      throw new RangeError('simulated internal verify failure');
    },
  };
  await assert.rejects(
    () => runVerifyOnTarget({ root: dir, manifest: /** @type {any} */ (poisonManifest) }, { typesRoot }),
    (err) => err instanceof RangeError && /simulated internal verify failure/.test(err.message),
  );
});

test('I6：noUncheckedIndexedAccess 下 for...of 遍历不误报 TS18048，元素可空变化与普通数字下标读取仍准确拦截', (t) => {
  const baseDts = `import type { Context } from '@deepseek-ai/cordis';
export interface Entry { id: string; }
export interface SessionService { list(): Entry[]; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`;
  const tsconfig = JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noUncheckedIndexedAccess: true,
    },
  });

  // 1. 合法的 for...of 遍历（原生 tsc 在 noUncheckedIndexedAccess: true 下通过）→ verify 必须 exit 0
  const forOfDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: baseDts } },
    files: {
      'tsconfig.json': tsconfig,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  for (const item of ctx.sessions.list()) {
    console.log(item.id);
  }
}
`,
    },
  });
  const ok = runSeamCli(['verify', '--root', forOfDir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  // 2. 目标上游把数组元素改为可空 (Entry | undefined)[] → for...of 仍必须检出 exit 1
  const nullableElemTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Entry { id: string; }
export interface SessionService { list(): (Entry | undefined)[]; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
  });
  const failNullableElem = runSeamCli(['verify', '--root', forOfDir, '--types-root', nullableElemTypes]);
  assert.equal(failNullableElem.code, 1, failNullableElem.stderr + failNullableElem.stdout);
  assert.match(failNullableElem.stderr, /TS18048|TS2532/);

  // 3. 对照：开启 noUncheckedIndexedAccess 下的普通数字下标读取 arr[0].id 仍被检出 TS18048 (exit 1)
  const indexedDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: baseDts } },
    files: {
      'tsconfig.json': tsconfig,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const arr = ctx.sessions.list();
  const idx = 0;
  console.log(arr[idx]?.id);
  // 未判空下标访问（原码本身在 noUncheckedIndexedAccess 下不安全）
  const raw = arr[idx];
  console.log(raw.id);
}
`,
    },
  });
  const failIndexed = runSeamCli(['verify', '--root', indexedDir]);
  assert.equal(failIndexed.code, 1, failIndexed.stderr + failIndexed.stdout);
  assert.match(failIndexed.stderr, /TS18048/);
});

test('H1 方案 B：仅本地声明的上游接口扩展成员按 模块#接口 终端披露（覆盖 .ts 内联、独立 .d.ts 与 script 模式 .d.ts，不阻断且不进 --implicit 门禁）', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/cordis-augment.d.ts': `import '@deepseek-ai/cordis';
import type { Session, SessionService } from '@deepseek-ai/dsh-session';

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionService;
    tools: { register(def: unknown): () => void };
    credentials?: { resolve(ref: string): Promise<string | undefined> };
  }
  interface Events {
    'session/event'(session: Session, event: { kind: string }): void;
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void;
  }
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';

declare module '@deepseek-ai/dsh-session' {
  interface Session {
    id: string;
    customTag?: string;
  }
}

export const inject = ['tools'];

export function apply(ctx: Context, s: Session) {
  ctx.tools.register({});
  void ctx.credentials?.resolve('k');
  ctx.on('loader/volatile-update', () => {});
  void s.customTag;
}
`,
    },
  });

  // 1. scan 摘要：非 inject 的 3 个仅本地声明成员进入披露清单，inject 中的 Context.tools 分流至 local-context-inject 隐含依赖，
  //    且不误报已有上游定义的 sessions / session/event / id
  const scanSummary = runSeamCli(['scan', '--root', dir]);
  assert.equal(scanSummary.code, 0, scanSummary.stderr + scanSummary.stdout);
  assert.match(scanSummary.stdout, /发现 3 个仅本地声明的上游接口扩展成员/);
  assert.match(scanSummary.stdout, /@deepseek-ai\/cordis#Context: credentials（未在 inject 声明） @ src\/cordis-augment\.d\.ts/);
  assert.doesNotMatch(scanSummary.stdout, /@deepseek-ai\/cordis#Context:.*\btools\b/);
  assert.match(scanSummary.stdout, /context#<top>:local-context-inject:tools/);
  assert.match(scanSummary.stdout, /@deepseek-ai\/cordis#Events: loader\/volatile-update @ src\/cordis-augment\.d\.ts/);
  assert.match(scanSummary.stdout, /@deepseek-ai\/dsh-session#Session: customTag @ src\/index\.ts/);
  assert.doesNotMatch(scanSummary.stdout, /@deepseek-ai\/cordis#Context:.*\bsessions\b/);
  assert.doesNotMatch(scanSummary.stdout, /@deepseek-ai\/cordis#Events:.*session\/event/);
  assert.doesNotMatch(scanSummary.stdout, /@deepseek-ai\/dsh-session#Session:.*\bid\b/);

  // 2. scan --json 保持纯 JSON 输出且不改 coupling.json schema
  const scanJson = runSeamCli(['scan', '--json', '--root', dir]);
  assert.equal(scanJson.code, 0, scanJson.stderr);
  const snap = JSON.parse(scanJson.stdout);
  assert.equal(snap.schemaVersion, 2);

  // 3. scan --write + scan --check --implicit：仅 inject 中的 Context.tools 纳入 --implicit 门禁，其余 3 个非 inject 仅本地扩展成员不阻断
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `runSeamTests({ plugin: {}, tests: [] });\n`);
  const checkImplicitFail = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(checkImplicitFail.code, 1, checkImplicitFail.stderr + checkImplicitFail.stdout);
  assert.match(checkImplicitFail.stderr, /context#<top>:local-context-inject:tools/);

  writeFileSync(join(dir, 'tests', 'seam.test.ts'), `defineSeamTest('context#<top>:local-context-inject:tools', () => {});\n`);
  const checkImplicit = runSeamCli(['scan', '--check', '--implicit', '--root', dir]);
  assert.equal(checkImplicit.code, 0, checkImplicit.stderr + checkImplicit.stdout);
  assert.match(checkImplicit.stdout, /发现 3 个仅本地声明的上游接口扩展成员/);

  // 4. 快照模式 offline verify：exit 0，披露 3 个非 inject 成员并提示 local-context-inject:tools 隐含依赖
  const vSnap = runSeamCli(['verify', '--root', dir]);
  assert.equal(vSnap.code, 0, vSnap.stderr + vSnap.stdout);
  assert.match(vSnap.stdout, /发现 3 个仅本地声明的上游接口扩展成员/);
  assert.match(vSnap.stdout, /@deepseek-ai\/cordis#Context: credentials（未在 inject 声明） @ src\/cordis-augment\.d\.ts/);
  assert.match(vSnap.stdout, /context#<top>:local-context-inject:tools/);

  // 5. --types-root 目标上游新增 Events['loader/volatile-update'] 与 Context.tools 后，两者实时获得上游锚定、分别退出披露清单与隐含依赖
  const anchoredEventTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `${DEFAULT_SESSION_DTS}
declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: { register(def: unknown): () => void };
  }
  interface Events {
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void;
  }
}
`,
    },
  });
  const vAnchored = runSeamCli(['verify', '--root', dir, '--types-root', anchoredEventTypes]);
  assert.equal(vAnchored.code, 0, vAnchored.stderr + vAnchored.stdout);
  assert.match(vAnchored.stdout, /发现 2 个仅本地声明的上游接口扩展成员/);
  assert.doesNotMatch(vAnchored.stdout, /@deepseek-ai\/cordis#Events:.*loader\/volatile-update/);
  assert.doesNotMatch(vAnchored.stdout, /context#<top>:local-context-inject:tools/);

  // 6. 目标上游新增同名但类型冲突的 Session.customTag: number → tsc 仍阻断报 TS2717 (exit 1)
  const conflictTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: DEFAULT_SESSION_DTS.replace('export interface Session {', 'export interface Session {\n  customTag?: number;'),
    },
  });
  const vConflict = runSeamCli(['verify', '--root', dir, '--types-root', conflictTypes]);
  assert.equal(vConflict.code, 1, vConflict.stderr + vConflict.stdout);
  assert.match(vConflict.stderr, /TS2717/);

  // 7. script 模式独立 .d.ts（无顶层 import/export）扩展已安装真实上游包：仍能识别真实上游已有成员 id，不误报
  const scriptAugDir = createPluginFixture(t, {
    files: {
      'src/script-aug.d.ts': `declare module '@deepseek-ai/dsh-session' {
  interface Session {
    id: string;
    scriptLocalFlag?: boolean;
  }
}
`,
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export function read(s: Session) { return s.id; }
`,
    },
  });
  const vScriptAug = runSeamCli(['verify', '--root', scriptAugDir]);
  assert.equal(vScriptAug.code, 0, vScriptAug.stderr + vScriptAug.stdout);
  assert.match(vScriptAug.stdout, /发现 1 个仅本地声明的上游接口扩展成员/);
  assert.match(vScriptAug.stdout, /@deepseek-ai\/dsh-session#Session: scriptLocalFlag @ src\/script-aug\.d\.ts/);
  assert.doesNotMatch(vScriptAug.stdout, /@deepseek-ai\/dsh-session#Session:.*\bid\b/);
});

test('方案 9B：包内 script 模式独立 .d.ts 与未在 package.json 声明的本地/提升上游包冲突时报 exit 2', (t) => {
  const toolsDts = `export interface ToolHost {\n  name: string;\n}\n`;

  // 1. 本地 node_modules 直接存在未在 package.json 声明的 @deepseek-ai/dsh-tools，
  //    且包内存在无顶层 import/export 的 declare module '@deepseek-ai/dsh-tools' → scan 与 verify 均报 exit 2
  const directDir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { dts: toolsDts },
    },
    files: {
      'src/dsh-modules.d.ts': `declare module '@deepseek-ai/dsh-tools' {\n  export interface ToolHost {\n    name: string;\n    extra?: string;\n  }\n}\n`,
      'src/index.ts': `import type { ToolHost } from '@deepseek-ai/dsh-tools';\nexport function read(h: ToolHost) { return h.name; }\n`,
    },
  });
  const scanDirect = runSeamCli(['scan', '--root', directDir]);
  assert.equal(scanDirect.code, 2, scanDirect.stderr + scanDirect.stdout);
  assert.match(scanDirect.stderr, /src\/dsh-modules\.d\.ts:1/);
  assert.match(scanDirect.stderr, /@deepseek-ai\/dsh-tools/);
  assert.match(scanDirect.stderr, /package\.json/);

  const verifyDirect = runSeamCli(['verify', '--root', directDir]);
  assert.equal(verifyDirect.code, 2, verifyDirect.stderr + verifyDirect.stdout);
  assert.match(verifyDirect.stderr, /src\/dsh-modules\.d\.ts:1/);
  assert.match(verifyDirect.stderr, /@deepseek-ai\/dsh-tools/);

  // 2. 父级 workspace node_modules 提升漂移：
  //    先在无提升依赖的隔离环境生成 coupling.json（exit 0，归为 ambient 隐含依赖），
  //    随后父级 workspace 提升安装了 @deepseek-ai/dsh-tools → scan、离线 verify 与 --types-root verify 均报 exit 2（不再静默切换分类）
  const ws = mkdtempSync(join(tmpdir(), 'dsh-seam-9b-ws-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const pkgDir = join(ws, 'packages', 'my-plugin');
  mkdirSync(join(pkgDir, 'src'), { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify(
      {
        name: 'hoist-drift-plugin',
        version: '1.0.0',
        type: 'module',
        peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
        devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
      },
      null,
      2,
    ),
  );
  writeFakeUpstream(ws, '@deepseek-ai/dsh-session', { dts: DEFAULT_SESSION_DTS });
  // 通过 createTypesRoot 复制 cordis 或直接指向 dsh-session 即可：仅使用 dsh-session + 本地 ambient dsh-tools
  writeFileSync(
    join(pkgDir, 'src', 'dsh-modules.d.ts'),
    `declare module '@deepseek-ai/dsh-tools' {\n  export interface ToolHost {\n    name: string;\n  }\n}\n`,
  );
  writeFileSync(
    join(pkgDir, 'src', 'index.ts'),
    `import type { Session } from '@deepseek-ai/dsh-session';\nimport type { ToolHost } from '@deepseek-ai/dsh-tools';\nexport function run(s: Session, h: ToolHost) { return s.id + h.name; }\n`,
  );
  // 2a. 未提升前：按本地自定义模块声明归入 ambient 隐含依赖，scan --write 成功
  const scanClean = runSeamCli(['scan', '--write', '--root', pkgDir]);
  assert.equal(scanClean.code, 0, scanClean.stderr + scanClean.stdout);
  assert.match(scanClean.stdout, /ambient:declare module "@deepseek-ai\/dsh-tools"/);

  // 2b. 父级 workspace 出现未声明的提升包 @deepseek-ai/dsh-tools → scan / 快照 verify / --types-root verify 均报 exit 2
  writeFakeUpstream(ws, '@deepseek-ai/dsh-tools', { dts: toolsDts });
  const scanHoisted = runSeamCli(['scan', '--root', pkgDir]);
  assert.equal(scanHoisted.code, 2, scanHoisted.stderr + scanHoisted.stdout);
  assert.match(scanHoisted.stderr, /@deepseek-ai\/dsh-tools/);

  const verifyHoistedSnap = runSeamCli(['verify', '--root', pkgDir]);
  assert.equal(verifyHoistedSnap.code, 2, verifyHoistedSnap.stderr + verifyHoistedSnap.stdout);
  assert.match(verifyHoistedSnap.stderr, /@deepseek-ai\/dsh-tools/);

  const nextTypes = createTypesRoot(t, { '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS } });
  const verifyHoistedTypes = runSeamCli(['verify', '--root', pkgDir, '--types-root', nextTypes]);
  assert.equal(verifyHoistedTypes.code, 2, verifyHoistedTypes.stderr + verifyHoistedTypes.stdout);
  assert.match(verifyHoistedTypes.stderr, /@deepseek-ai\/dsh-tools/);

  // 3. 修复路径 A：将 @deepseek-ai/dsh-tools 写入 package.json 依赖段 → scan 与 verify 均 exit 0 且按真实上游包处理
  const declaredDir = createPluginFixture(t, {
    manifest: {
      name: 'declared-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-tools': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { dts: toolsDts },
    },
    files: {
      'src/dsh-modules.d.ts': `declare module '@deepseek-ai/dsh-tools' {\n  export interface ToolHost {\n    name: string;\n    extra?: string;\n  }\n}\n`,
      'src/index.ts': `import type { ToolHost } from '@deepseek-ai/dsh-tools';\nexport function read(h: ToolHost) { return h.name; }\n`,
    },
  });
  const scanDeclared = runSeamCli(['scan', '--root', declaredDir]);
  assert.equal(scanDeclared.code, 0, scanDeclared.stderr + scanDeclared.stdout);
  assert.doesNotMatch(scanDeclared.stdout, /:ambient:/);
  const verifyDeclared = runSeamCli(['verify', '--root', declaredDir]);
  assert.equal(verifyDeclared.code, 0, verifyDeclared.stderr + verifyDeclared.stdout);

  // 4. 修复路径 B：为独立 .d.ts 添加顶层 export {} 改为模块扩展 → scan 与 verify 均 exit 0 且不归入 ambient
  const moduleAugDir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { dts: toolsDts },
    },
    files: {
      'src/dsh-modules.d.ts': `export {};\ndeclare module '@deepseek-ai/dsh-tools' {\n  interface ToolHost {\n    extra?: string;\n  }\n}\n`,
      'src/index.ts': `import type { ToolHost } from '@deepseek-ai/dsh-tools';\nexport function read(h: ToolHost) { return h.name; }\n`,
    },
  });
  const scanAug = runSeamCli(['scan', '--root', moduleAugDir]);
  assert.equal(scanAug.code, 0, scanAug.stderr + scanAug.stdout);
  assert.doesNotMatch(scanAug.stdout, /:ambient:/);
  const verifyAug = runSeamCli(['verify', '--root', moduleAugDir]);
  assert.equal(verifyAug.code, 0, verifyAug.stderr + verifyAug.stdout);
});

test('方案 10B：dts-check 未配置 tsconfig#types 时不覆写 options.types，显式配置 types / typeRoots 时按环境过滤并透传', async (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'node_modules/@types/custom-env/package.json': JSON.stringify({ name: '@types/custom-env', version: '1.0.0', types: 'index.d.ts' }),
      'node_modules/@types/custom-env/index.d.ts': `declare namespace CustomEnv {\n  interface Handle {\n    id: string;\n  }\n}\n`,
      // 外部 @types 包内部存在类型错误，关闭 skipLibCheck 时仍须按路径过滤、不得误报插件
      'node_modules/@types/custom-env/broken.d.ts': `export const brokenExternal: NeverDefinedExternalType;\n`,
      'custom-types/custom-root-env/index.d.ts': `declare namespace CustomRootEnv {\n  interface Token {\n    value: string;\n  }\n}\n`,
      'src/ext.d.ts': `export {};\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session {\n    envHandle?: CustomEnv.Handle;\n  }\n}\n`,
      'src/root-ext.d.ts': `export {};\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session {\n    rootToken?: CustomRootEnv.Token;\n  }\n}\n`,
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';\nexport function read(s: Session) { return s.id; }\n`,
    },
  });

  const { ts } = loadTypeScript(dir);
  assert.ok(ts);
  const manifest = readManifest(dir);
  const env = await prepareEnvironment({ root: dir, manifest, packages: ['@deepseek-ai/dsh-session'] });
  t.after(() => env.dispose());

  /** @type {import('typescript').CompilerOptions[]} */
  const captured = [];
  const spyTs = /** @type {typeof import('typescript')} */ (
    new Proxy(ts, {
      get(target, prop, receiver) {
        if (prop === 'createProgram') {
          return (/** @type {import('typescript').CreateProgramOptions} */ createOpts) => {
            captured.push(createOpts.options);
            return target.createProgram(createOpts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    })
  );
  const lastCaptured = () => {
    const opts = captured.at(-1);
    assert.ok(opts);
    return opts;
  };

  // 1. pluginOptions.types === undefined → 不应覆写 options.types，交由实际加载的 TS 内核默认行为处理（TS 5.x 自动发现、TS 6.x 默认 []）
  runDtsCheck(spyTs, env, dir, dir, ['@deepseek-ai/dsh-session'], [join(dir, 'src/ext.d.ts')], {});
  const optsDefault = lastCaptured();
  assert.equal(Object.hasOwn(optsDefault, 'types'), false);
  assert.equal(optsDefault.types, undefined);

  // 2. 显式配置 pluginOptions.types：仅保留环境中存在的条目（避免 TS2688），且过滤 @types/* 内部诊断
  const resExplicit = runDtsCheck(spyTs, env, dir, dir, ['@deepseek-ai/dsh-session'], [join(dir, 'src/ext.d.ts')], {
    types: ['custom-env', 'missing-type-pkg'],
  });
  assert.deepEqual(lastCaptured().types, ['custom-env']);
  assert.deepEqual(resExplicit.violations, []);

  // 3. 显式配置 pluginOptions.types: [] → 透传 []，独立 .d.ts 引用未加载的全局命名空间应报 TS2503
  const resEmpty = runDtsCheck(spyTs, env, dir, dir, ['@deepseek-ai/dsh-session'], [join(dir, 'src/ext.d.ts')], {
    types: [],
  });
  assert.deepEqual(lastCaptured().types, []);
  assert.ok(resEmpty.violations.some((v) => v.code === 2503));

  // 4. 显式配置 pluginOptions.typeRoots + types：透传 typeRoots，且 types 仅在 typeRoots 内校验存在性（不误保留 node_modules/@types 中的条目导致 TS2688）
  const customTypesDir = join(dir, 'custom-types');
  const resTypeRoots = runDtsCheck(spyTs, env, dir, dir, ['@deepseek-ai/dsh-session'], [join(dir, 'src/root-ext.d.ts')], {
    typeRoots: [customTypesDir],
    types: ['custom-root-env', 'custom-env'],
  });
  const optsTypeRoots = lastCaptured();
  assert.deepEqual(optsTypeRoots.typeRoots, [customTypesDir]);
  assert.deepEqual(optsTypeRoots.types, ['custom-root-env']);
  assert.deepEqual(resTypeRoots.violations, []);

  // 5. CLI 端到端验证：tsconfig 显式声明 types / typeRoots 放行(0)，types: [] 拦截(1)
  const cliDir = createPluginFixture(t, {
    files: {
      'node_modules/@types/custom-env/package.json': JSON.stringify({ name: '@types/custom-env', version: '1.0.0', types: 'index.d.ts' }),
      'node_modules/@types/custom-env/index.d.ts': `declare namespace CustomEnv {\n  interface Handle {\n    id: string;\n  }\n}\n`,
      'custom-types/custom-root-env/index.d.ts': `declare namespace CustomRootEnv {\n  interface Token {\n    value: string;\n  }\n}\n`,
      'src/ext.d.ts': `export {};\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session {\n    envHandle?: CustomEnv.Handle;\n  }\n}\n`,
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';\nexport function read(s: Session) { return s.id; }\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          types: ['custom-env'],
        },
        include: ['src/**/*'],
      }),
    },
  });
  const vExplicit = runSeamCli(['verify', '--root', cliDir]);
  assert.equal(vExplicit.code, 0, vExplicit.stderr + vExplicit.stdout);

  writeFileSync(
    join(cliDir, 'src/ext.d.ts'),
    `export {};\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session {\n    rootToken?: CustomRootEnv.Token;\n  }\n}\n`,
  );
  writeFileSync(
    join(cliDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        typeRoots: ['./custom-types'],
        types: ['custom-root-env'],
      },
      include: ['src/**/*'],
    }),
  );
  const vTypeRoots = runSeamCli(['verify', '--root', cliDir]);
  assert.equal(vTypeRoots.code, 0, vTypeRoots.stderr + vTypeRoots.stdout);

  writeFileSync(
    join(cliDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        types: [],
      },
      include: ['src/**/*'],
    }),
  );
  const vEmpty = runSeamCli(['verify', '--root', cliDir]);
  assert.equal(vEmpty.code, 1, vEmpty.stderr + vEmpty.stdout);
  assert.match(vEmpty.stderr, /TS2503/);
});

test('N1：插件本地 declare module 重声明上游已有成员（内联 .ts / 独立 .d.ts / 跨子包合并）在目标版本被上游删除时必拦(1)，多单元共享与跨子包迁移不误报(0)', (t) => {
  const sessionV1 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
}
export interface SessionEventMap {
  'session/base': { id: string };
}
export interface SessionService {
  get(id: string): Session | undefined;
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionService;
  }
}
`;
  const agentV1 = `import type {} from '@deepseek-ai/dsh-session';
export interface ModelSelectionPayload {
  model: string;
}
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    'model/selection': ModelSelectionPayload;
  }
}
`;

  // 1. 内联 .ts + 独立 .d.ts 重声明上游已有成员（含跨子包传递合并的 SessionEventMap['model/selection']）
  const dir = createPluginFixture(t, {
    manifest: {
      name: 'n1-redecl-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-agent': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: sessionV1 },
      '@deepseek-ai/dsh-agent': { dts: agentV1 },
    },
    files: {
      'src/redecl.d.ts': `export {};
declare module '@deepseek-ai/dsh-session' {
  interface Session {
    id: string;
    pluginOnlyFlag?: boolean;
  }
}
`,
      'src/index.ts': `import type { Session, SessionEventMap } from '@deepseek-ai/dsh-session';
import type { ModelSelectionPayload } from '@deepseek-ai/dsh-agent';

declare module '@deepseek-ai/dsh-session' {
  interface Session {
    title: string;
  }
  interface SessionEventMap {
    'model/selection': ModelSelectionPayload;
  }
}

export function read(s: Session, ev: SessionEventMap['model/selection']) {
  return s.id + s.title + ev.model;
}
`,
    },
  });

  // 1a. scan --json 仅将有上游声明锚定的成员写入 anchoredAugmentations（不含纯本地 pluginOnlyFlag）
  const scanJson = runSeamCli(['scan', '--json', '--root', dir]);
  assert.equal(scanJson.code, 0, scanJson.stderr);
  const snap = JSON.parse(scanJson.stdout);
  assert.deepEqual(snap.anchoredAugmentations, [
    { module: '@deepseek-ai/dsh-session', interface: 'Session', members: ['title'], file: 'src/index.ts' },
    { module: '@deepseek-ai/dsh-session', interface: 'Session', members: ['id'], file: 'src/redecl.d.ts' },
    { module: '@deepseek-ai/dsh-session', interface: 'SessionEventMap', members: ['model/selection'], file: 'src/index.ts' },
  ]);

  // 1b. 本地未删字段 → 零配置 verify 通过 (0) 且仅披露 pluginOnlyFlag
  const vLocal = runSeamCli(['verify', '--root', dir]);
  assert.equal(vLocal.code, 0, vLocal.stderr + vLocal.stdout);
  assert.match(vLocal.stdout, /发现 1 个仅本地声明的上游接口扩展成员/);
  assert.match(vLocal.stdout, /pluginOnlyFlag/);

  // 1c. 目标版本删除内联重声明的 Session.title（即使插件本地声明仍在、原生 tsc 不报错）→ 零配置与快照 verify 均阻断 (1)
  const deletedInlineTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV1.replace('  title: string;\n', '') },
    '@deepseek-ai/dsh-agent': { dts: agentV1 },
  });
  const vDelInlineZero = runSeamCli(['verify', '--root', dir, '--types-root', deletedInlineTypes]);
  assert.equal(vDelInlineZero.code, 1, vDelInlineZero.stderr + vDelInlineZero.stdout);
  assert.match(vDelInlineZero.stderr, /@deepseek-ai\/dsh-session#Session\.title/);
  assert.match(vDelInlineZero.stderr, /src\/index\.ts:/);

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const vDelInlineSnap = runSeamCli(['verify', '--root', dir, '--types-root', deletedInlineTypes]);
  assert.equal(vDelInlineSnap.code, 1, vDelInlineSnap.stderr + vDelInlineSnap.stdout);
  assert.match(vDelInlineSnap.stderr, /@deepseek-ai\/dsh-session#Session\.title/);

  // 1d. 目标版本删除独立 .d.ts 重声明的 Session.id → 快照 verify 阻断 (1)
  const deletedDtsTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV1.replace('  id: string;\n', '') },
    '@deepseek-ai/dsh-agent': { dts: agentV1 },
  });
  const vDelDts = runSeamCli(['verify', '--root', dir, '--types-root', deletedDtsTypes]);
  assert.equal(vDelDts.code, 1, vDelDts.stderr + vDelDts.stdout);
  assert.match(vDelDts.stderr, /@deepseek-ai\/dsh-session#Session\.id/);
  assert.match(vDelDts.stderr, /src\/redecl\.d\.ts:/);

  // 1e. 目标版本删除跨子包合并的 SessionEventMap['model/selection'] → 阻断 (1)
  const deletedCrossTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV1 },
    '@deepseek-ai/dsh-agent': { dts: `export interface ModelSelectionPayload { model: string; }\n` },
  });
  const vDelCross = runSeamCli(['verify', '--root', dir, '--types-root', deletedCrossTypes]);
  assert.equal(vDelCross.code, 1, vDelCross.stderr + vDelCross.stdout);
  assert.match(vDelCross.stderr, /@deepseek-ai\/dsh-session#SessionEventMap\.model\/selection/);

  // 1f. 上游把 SessionEventMap['model/selection'] 从 dsh-agent 迁移到 dsh-session 自身 → 仍在上游 @deepseek-ai/* 内，不误报 (0)
  const migratedTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: sessionV1.replace(
        `'session/base': { id: string };`,
        `'session/base': { id: string };\n  'model/selection': { model: string };`,
      ),
    },
    '@deepseek-ai/dsh-agent': { dts: `export interface ModelSelectionPayload { model: string; }\n` },
  });
  const vMigrated = runSeamCli(['verify', '--root', dir, '--types-root', migratedTypes]);
  assert.equal(vMigrated.code, 0, vMigrated.stderr + vMigrated.stdout);

  // 1g. 作者删掉源码中的本地重声明但未同步快照 → 1B 路径 X 前置拦截漂移 (2)；运行 scan --write 同步后通过 (0)
  writeFileSync(
    join(dir, 'src/index.ts'),
    `import type { Session, SessionEventMap } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-agent';
export function read(s: Session, ev: SessionEventMap['model/selection']) {
  return s.id + s.title + ev.model;
}
`,
  );
  const unchangedTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV1 },
    '@deepseek-ai/dsh-agent': { dts: agentV1 },
  });
  const vRemovedLocalStale = runSeamCli(['verify', '--root', dir, '--types-root', unchangedTypes]);
  assert.equal(vRemovedLocalStale.code, 2, vRemovedLocalStale.stderr + vRemovedLocalStale.stdout);
  assert.match(vRemovedLocalStale.stderr, /不同步.*augmentations/);

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const vRemovedLocalSynced = runSeamCli(['verify', '--root', dir, '--types-root', unchangedTypes]);
  assert.equal(vRemovedLocalSynced.code, 0, vRemovedLocalSynced.stderr + vRemovedLocalSynced.stdout);

  // 2. 多编译单元共享同一 .d.ts（Unit A 导入 dsh-agent 有上游锚定，Unit B 未导入 dsh-agent）：
  //    原版不误报 (0)，目标版本全包失去上游定义时准确阻断 (1)
  const multiDir = createPluginFixture(t, {
    manifest: {
      name: 'n1-multi-unit-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-agent': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: sessionV1 },
      '@deepseek-ai/dsh-agent': { dts: agentV1 },
    },
    files: {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.a.json' }, { path: './tsconfig.b.json' }],
      }),
      'tsconfig.a.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/shared.d.ts', 'src/a.ts'],
      }),
      'tsconfig.b.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/shared.d.ts', 'src/b.ts'],
      }),
      'src/shared.d.ts': `export {};
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    'model/selection': { model: string };
  }
}
`,
      'src/a.ts': `import type { SessionEventMap } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-agent';
export function readA(ev: SessionEventMap['model/selection']) { return ev.model; }
`,
      'src/b.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export function readB(s: Session) { return s.id; }
`,
    },
  });
  const vMultiOk = runSeamCli(['verify', '--root', multiDir]);
  assert.equal(vMultiOk.code, 0, vMultiOk.stderr + vMultiOk.stdout);
  assert.doesNotMatch(vMultiOk.stdout, /model\/selection/);

  const vMultiDeleted = runSeamCli(['verify', '--root', multiDir, '--types-root', deletedCrossTypes]);
  assert.equal(vMultiDeleted.code, 1, vMultiDeleted.stderr + vMultiDeleted.stdout);
  assert.match(vMultiDeleted.stderr, /@deepseek-ai\/dsh-session#SessionEventMap\.model\/selection/);
});

test('方案 B：多编译单元按「文件 + 成员」聚合上游声明锚定——独立文件中的未锚定手抄声明不被另一单元遮蔽，也不误触发 N1', (t) => {
  const sessionDts = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; }
export interface SessionEventMap { 'session/base': { id: string }; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const toolsDts = `import type { Context } from '@deepseek-ai/cordis';
export interface ToolService { run(x: number): void; }
declare module '@deepseek-ai/cordis' {
  interface Context { tools: ToolService; }
}
`;
  const agentDts = `import type {} from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'model/selection': { model: string }; }
}
`;

  const sepDir = createPluginFixture(t, {
    manifest: {
      name: 'option-b-separate-files',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-tools': '0.2.2-rc.5',
        '@deepseek-ai/dsh-agent': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: sessionDts },
      '@deepseek-ai/dsh-tools': { dts: toolsDts },
      '@deepseek-ai/dsh-agent': { dts: agentDts },
    },
    files: {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.server.json' }, { path: './tsconfig.client.json' }],
      }),
      'tsconfig.server.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/server-aug.d.ts', 'src/server.ts'],
      }),
      'tsconfig.client.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src/client-stub.d.ts', 'src/client.ts'],
      }),
      // Unit A（server）：正确重声明，且 server.ts 导入了 dsh-tools / dsh-agent，因此 src/server-aug.d.ts 已锚定
      'src/server-aug.d.ts': `import type { ToolService } from '@deepseek-ai/dsh-tools';
declare module '@deepseek-ai/cordis' {
  interface Context { tools: ToolService; }
}
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'model/selection': { model: string }; }
}
`,
      'src/server.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-agent';
export const inject = ['tools'];
export function applyServer(ctx: Context) { ctx.tools.run(1); }
`,
      // Unit B（client）：另一份独立文件手抄了同名成员且未导入提供方包 → 绝不能被 src/server-aug.d.ts 的锚定遮住！
      'src/client-stub.d.ts': `export {};
declare module '@deepseek-ai/cordis' {
  interface Context { tools: { run(x: string): void }; }
}
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'model/selection': { wrong: number }; }
}
`,
      'src/client.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { SessionEventMap } from '@deepseek-ai/dsh-session';
export function applyClient(ctx: Context, ev: SessionEventMap['model/selection']) {
  ctx.tools.run('bad');
  return ev.wrong;
}
`,
    },
  });

  // 1. scan：src/client-stub.d.ts 必须独立暴露 local-context-inject:tools 与 model/selection 披露，不被 src/server-aug.d.ts 遮蔽
  const scanRes = runSeamCli(['scan', '--root', sepDir]);
  assert.equal(scanRes.code, 0, scanRes.stderr + scanRes.stdout);
  assert.match(scanRes.stdout, /context#<top>:local-context-inject:tools\s+\(src\/client-stub\.d\.ts:/);
  assert.match(scanRes.stdout, /@deepseek-ai\/dsh-session#SessionEventMap: model\/selection @ src\/client-stub\.d\.ts/);

  // 2. scan --write + 离线 verify（未删字段）：不误触发 N1，且同样暴露 client-stub.d.ts 的 N2 与披露
  assert.equal(runSeamCli(['scan', '--write', '--root', sepDir]).code, 0);
  const vLocal = runSeamCli(['verify', '--root', sepDir]);
  assert.equal(vLocal.code, 0, vLocal.stderr + vLocal.stdout);
  assert.match(vLocal.stdout, /context#<top>:local-context-inject:tools\s+\(src\/client-stub\.d\.ts:/);
  assert.match(vLocal.stdout, /@deepseek-ai\/dsh-session#SessionEventMap: model\/selection @ src\/client-stub\.d\.ts/);

  // 3. 目标版本删除上游 Context.tools：准确在 src/server-aug.d.ts 触发 N1 阻断 (1)，不误报未曾锚定的 src/client-stub.d.ts
  const deletedToolsTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionDts },
    '@deepseek-ai/dsh-tools': { dts: `export interface ToolService { run(x: number): void; }\n` },
    '@deepseek-ai/dsh-agent': { dts: agentDts },
  });
  const vDelTools = runSeamCli(['verify', '--root', sepDir, '--types-root', deletedToolsTypes]);
  assert.equal(vDelTools.code, 1, vDelTools.stderr + vDelTools.stdout);
  assert.match(vDelTools.stderr, /@deepseek-ai\/cordis#Context\.tools.*@ src\/server-aug\.d\.ts:/);
  assert.doesNotMatch(vDelTools.stderr, /@ src\/client-stub\.d\.ts:/);
});

test('nonNull 完备性：!== undefined 守卫下 T -> T | null 必拦(1) 且 T -> T | undefined 放行(0)；strictNullChecks:false 下链式中间节点与带注解解构变可空必拦(1)', (t) => {
  // 1. !== undefined 仅防护 undefined：目标变为 string | undefined 放行(0)，变为 string | null 必拦(1)
  const undefGuardDir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { title: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { session: Session; }
}
`,
      },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  if (ctx.session.title !== undefined) {
    console.log(ctx.session.title);
  }
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', undefGuardDir]).code, 0);

  const undefAllowed = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { title: string | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { session: Session; }
}
`,
    },
  });
  const rUndefOk = runSeamCli(['verify', '--root', undefGuardDir, '--types-root', undefAllowed]);
  assert.equal(rUndefOk.code, 0, rUndefOk.stderr + rUndefOk.stdout);

  const nullBreaks = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { title: string | null; }
declare module '@deepseek-ai/cordis' {
  interface Context { session: Session; }
}
`,
    },
  });
  const rNullFail = runSeamCli(['verify', '--root', undefGuardDir, '--types-root', nullBreaks]);
  assert.equal(rNullFail.code, 1, rNullFail.stderr + rNullFail.stdout);
  assert.match(rNullFail.stderr, /非空约束/);
  assert.match(rNullFail.stderr, /title/);

  // 2. strictNullChecks: false 下链式读取中间节点（.title.trim() / .meta.tag / .items[0]）与带注解解构绑定
  const baseDts = `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  title: string;
  meta: { tag: string };
  items: string[];
  guardedTitle: string;
  optTitle: string;
  annotatedTitle: string;
  annotatedMeta: { tag: string };
  nullableAnnotated: string;
  alreadyNullable: string | undefined;
}
declare module '@deepseek-ai/cordis' {
  interface Context { session: Session; }
}
`;
  const looseDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: baseDts } },
    files: {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: false,
          strictNullChecks: false,
        },
        include: ['src/**/*.ts'],
      }),
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  console.log(ctx.session.title.trim());
  console.log(ctx.session.meta.tag);
  console.log(ctx.session.items[0]);
  if (ctx.session.guardedTitle) console.log(ctx.session.guardedTitle.trim());
  console.log(ctx.session.optTitle?.trim());
  console.log(ctx.session.alreadyNullable.trim());
  const { annotatedTitle }: { annotatedTitle: string } = ctx.session;
  console.log(annotatedTitle);
  const { annotatedMeta: { tag } }: { annotatedMeta: { tag: string } } = ctx.session;
  console.log(tag);
  const { nullableAnnotated }: { nullableAnnotated: string | undefined } = ctx.session;
  console.log(nullableAnnotated);
  const { alreadyNullable }: { alreadyNullable: string } = ctx.session;
  console.log(alreadyNullable);
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', looseDir]).code, 0);

  // 2a. 仅受保护字段与基线原本就可空的字段保持/变可空 → 绝不误报 (0)
  const looseCompat = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: baseDts
        .replace('guardedTitle: string;', 'guardedTitle: string | undefined;')
        .replace('optTitle: string;', 'optTitle: string | undefined;')
        .replace('nullableAnnotated: string;', 'nullableAnnotated: string | undefined;'),
    },
  });
  const rLooseCompat = runSeamCli(['verify', '--root', looseDir, '--types-root', looseCompat]);
  assert.equal(rLooseCompat.code, 0, rLooseCompat.stderr + rLooseCompat.stdout);

  // 2b. 中间节点 title / meta / items 变可空 → 全部必拦 (1) 且精确指向对应行
  const chainNullable = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: baseDts
        .replace('title: string;', 'title: string | undefined;')
        .replace('meta: { tag: string };', 'meta: { tag: string } | undefined;')
        .replace('items: string[];', 'items: string[] | undefined;'),
    },
  });
  const rChainFail = runSeamCli(['verify', '--root', looseDir, '--types-root', chainNullable]);
  assert.equal(rChainFail.code, 1, rChainFail.stderr + rChainFail.stdout);
  assert.match(rChainFail.stderr, /非空约束.*title.*src\/index\.ts:4/);
  assert.match(rChainFail.stderr, /非空约束.*meta.*src\/index\.ts:5/);
  assert.match(rChainFail.stderr, /非空约束.*items.*src\/index\.ts:6/);

  // 2c. 带非空显式类型注解的解构绑定（顶层与嵌套）变可空 → 必拦 (1)
  const destructNullable = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: baseDts
        .replace('annotatedTitle: string;', 'annotatedTitle: string | undefined;')
        .replace('annotatedMeta: { tag: string };', 'annotatedMeta: { tag: string } | undefined;'),
    },
  });
  const rDestructFail = runSeamCli(['verify', '--root', looseDir, '--types-root', destructNullable]);
  assert.equal(rDestructFail.code, 1, rDestructFail.stderr + rDestructFail.stdout);
  assert.match(rDestructFail.stderr, /非空约束.*annotatedTitle.*src\/index\.ts:10/);
  assert.match(rDestructFail.stderr, /非空约束.*annotatedMeta.*src\/index\.ts:12/);
});

test('script 模式独立 .d.ts 对 package.json 已声明上游包编写 declare module 且源码无 import：纳入 upstream.packages、N1 锚定、--types-root 缺包(2) 与 --upstream 删包(1)', (t) => {
  const extV1 = `export interface SlotMap { base: string; }\n`;
  const dir = createPluginFixture(t, {
    manifest: {
      name: 'script-dts-upstream-only',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-ext': '0.2.2-rc.5' },
    },
    upstreams: {
      '@deepseek-ai/dsh-ext': { dts: extV1 },
    },
    files: {
      'types/ext.d.ts': `declare module '@deepseek-ai/dsh-ext' {
  interface SlotMap {
    base: string;
    mySlot: string;
  }
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
export function apply(ctx: Context) { void ctx; }
`,
    },
  });

  // 1. scan --json 必须把 @deepseek-ai/dsh-ext 写入 upstream.packages，并锚定上游已有成员 SlotMap.base
  const scanJson = runSeamCli(['scan', '--json', '--root', dir]);
  assert.equal(scanJson.code, 0, scanJson.stderr);
  const snap = JSON.parse(scanJson.stdout);
  assert.ok(snap.upstream.packages.includes('@deepseek-ai/dsh-ext'), `upstream.packages 应包含 @deepseek-ai/dsh-ext: ${JSON.stringify(snap.upstream.packages)}`);
  assert.deepEqual(snap.anchoredAugmentations, [
    { module: '@deepseek-ai/dsh-ext', interface: 'SlotMap', members: ['base'], file: 'types/ext.d.ts' },
  ]);

  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);

  // 2. --types-root 缺失 @deepseek-ai/dsh-ext → exit 2（不得漏判为 exit 0）
  const missingExtTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-other': { version: '0.2.3-rc.1', dts: `export {};\n` },
  });
  const rMissing = runSeamCli(['verify', '--root', dir, '--types-root', missingExtTypes]);
  assert.equal(rMissing.code, 2, rMissing.stderr + rMissing.stdout);
  assert.match(rMissing.stderr, /--types-root 中缺少耦合面引用的上游包：@deepseek-ai\/dsh-ext/);

  // 3. 目标版本删除 SlotMap.base → N1 重声明锚定阻断 (exit 1)
  const deletedBaseTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-ext': { version: '0.2.3-rc.1', dts: `export interface SlotMap { other: string; }\n` },
  });
  const rDelBase = runSeamCli(['verify', '--root', dir, '--types-root', deletedBaseTypes]);
  assert.equal(rDelBase.code, 1, rDelBase.stderr + rDelBase.stdout);
  assert.match(rDelBase.stderr, /@deepseek-ai\/dsh-ext#SlotMap\.base/);

  // 4. --upstream 目标版本不存在 @deepseek-ai/dsh-ext → 按静态引用缺包判 exit 1（不得降级为 manifest-only 跳过）
  const binDir = createFakeNpmBin(t, {
    views: {
      '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh@0.3.0-rc.1 dependencies peerDependencies optionalDependencies': { status: 0, stdout: '{}\n' },
    },
    packs: {},
  });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };
  const rUpstreamGone = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(rUpstreamGone.code, 1, rUpstreamGone.stderr + rUpstreamGone.stdout);
  assert.match(rUpstreamGone.stderr, /装配层\/上游缺包.*@deepseek-ai\/dsh-ext/);

  // 5. 模块模式独立 .d.ts（含 export {}）仅新增本地成员且源码无 import：upstream.packages 同样必须包含 @deepseek-ai/dsh-ext
  const modDtsDir = createPluginFixture(t, {
    manifest: {
      name: 'mod-dts-upstream-only',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-ext': '0.2.2-rc.5' },
    },
    upstreams: { '@deepseek-ai/dsh-ext': { dts: extV1 } },
    files: {
      'types/ext.d.ts': `export {};
declare module '@deepseek-ai/dsh-ext' {
  interface SlotMap {
    mySlot: string;
  }
}
`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
export function apply(ctx: Context) { void ctx; }
`,
    },
  });
  const modScanJson = runSeamCli(['scan', '--json', '--root', modDtsDir]);
  assert.equal(modScanJson.code, 0, modScanJson.stderr);
  assert.ok(JSON.parse(modScanJson.stdout).upstream.packages.includes('@deepseek-ai/dsh-ext'));
});

test('dts-check 与 verify-source 对全局/选项诊断退出码保持一致（TS5101 均判 exit 1 且不因含独立 .d.ts 翻转为 exit 2）', (t) => {
  const dir = createPluginFixture(t, {
    upstreams: {},
    files: {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', baseUrl: '.', strict: true },
        include: ['src/**/*.ts', 'types/**/*.d.ts'],
      }),
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(ctx: Context) { void ctx; }\n`,
      'types/ext.d.ts': `export type LocalAlias = string;\n`,
    },
  });
  symlinkSync(
    join(TOOL_NODE_MODULES, 'typescript'),
    join(dir, 'node_modules', 'typescript'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  // 1. 含独立 .d.ts 且触发 TS5101 → 仍为 exit 1（不得坠入 exit 2），且 TS5101 不重复打印两次
  const withDts = runSeamCli(['verify', '--root', dir]);
  assert.equal(withDts.code, 1, withDts.stderr + withDts.stdout);
  assert.match(withDts.stderr, /TS5101/);
  const hits = withDts.stderr.match(/TS5101/g) ?? [];
  assert.equal(hits.length, 1, `相同全局诊断不应重复输出: ${withDts.stderr}`);

  // 2. 纯 .d.ts 插件触发 TS5101 → 同样判 exit 1，位置不带 :0
  rmSync(join(dir, 'src', 'index.ts'));
  const pureDts = runSeamCli(['verify', '--root', dir]);
  assert.equal(pureDts.code, 1, pureDts.stderr + pureDts.stdout);
  assert.match(pureDts.stderr, /\[独立 \.d\.ts\] TS5101.*@ tsconfig\.json(?:\r?\n|$)/);
});

test('残缺 coupling.json 必须前置拒绝(exit 2)，不得静默放行上游删字段或绕过 N1 重声明锚定', (t) => {
  const sessionV1 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: sessionV1 },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface Session { title: string; }
}
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const fullSnap = JSON.parse(readFileSync(join(dir, 'coupling.json'), 'utf8'));

  // 目标版本删除 Context.sessions 与 Session.title
  const brokenTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: `export interface Session { id: string; }\n` },
  });

  // 1. 仅保留 schemaVersion 与 fieldPaths 的残缺快照 → exit 2（绝不得把被删的 sessions 归为未声明属性后放行）
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, fieldPaths: {} }));
  const rMinimal = runSeamCli(['verify', '--root', dir, '--types-root', brokenTypes]);
  assert.equal(rMinimal.code, 2, rMinimal.stderr + rMinimal.stdout);
  assert.match(rMinimal.stderr, /coupling\.json 校验失败/);

  // 2. 仅删除 contextProperties → exit 2
  const noCp = { ...fullSnap };
  delete noCp.contextProperties;
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify(noCp));
  const rNoCp = runSeamCli(['verify', '--root', dir, '--types-root', brokenTypes]);
  assert.equal(rNoCp.code, 2, rNoCp.stderr + rNoCp.stdout);
  assert.match(rNoCp.stderr, /contextProperties/);

  // 3. 仅删除 anchoredAugmentations → exit 2（绝不得静默绕过 N1 重声明锚定）
  const noAnchored = { ...fullSnap };
  delete noAnchored.anchoredAugmentations;
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify(noAnchored));
  const rNoAnchored = runSeamCli(['verify', '--root', dir, '--types-root', brokenTypes]);
  assert.equal(rNoAnchored.code, 2, rNoAnchored.stderr + rNoAnchored.stdout);
  assert.match(rNoAnchored.stderr, /anchoredAugmentations/);

  // 4. 仅删除 upstream → exit 2
  const noUpstream = { ...fullSnap };
  delete noUpstream.upstream;
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify(noUpstream));
  const rNoUpstream = runSeamCli(['verify', '--root', dir, '--types-root', brokenTypes]);
  assert.equal(rNoUpstream.code, 2, rNoUpstream.stderr + rNoUpstream.stdout);
  assert.match(rNoUpstream.stderr, /upstream/);
});

test('1B 路径 X：快照模式 verify 纯源码 AST 漂移守门（源码增删/挪动声明或删 import 判 exit 2，仅升级本地依赖不改源码照常以旧基线判 exit 1）', (t) => {
  const sessionV1 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const sessionV2DeletedTitle = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const v2Types = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV2DeletedTitle },
  });

  // 1. 核心离线升级路径：v1 建快照 → 仅升级本地 node_modules 到 v2（源码未改）→ 不误判漂移 exit 2，照常按旧基线报 [重声明锚定] exit 1
  const upgradeDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface Session { title: string; }
}
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', upgradeDir]).code, 0);
  writeFakeUpstream(upgradeDir, '@deepseek-ai/dsh-session', { dts: sessionV2DeletedTitle });
  const rUpgrade = runSeamCli(['verify', '--root', upgradeDir]);
  assert.equal(rUpgrade.code, 1, rUpgrade.stderr + rUpgrade.stdout);
  assert.match(rUpgrade.stderr, /\[重声明锚定\]/);

  // 2. 基线后新增 .ts declare module 但未重扫 → verify --types-root v2 判 exit 2（绝不漏放 exit 0）
  const addAugDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', addAugDir]).code, 0);
  writeFileSync(
    join(addAugDir, 'src', 'hack.ts'),
    `import type {} from '@deepseek-ai/dsh-session';\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session { title: string; }\n}\n`,
  );
  const rAddAug = runSeamCli(['verify', '--root', addAugDir, '--types-root', v2Types]);
  assert.equal(rAddAug.code, 2, rAddAug.stderr + rAddAug.stdout);
  assert.match(rAddAug.stderr, /不同步.*augmentations/);

  // 3. 基线后挪动 .ts declare module 到新文件但未重扫 → 判 exit 2
  const moveAugDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
      'src/aug.ts': `import type {} from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface Session { title: string; }
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', moveAugDir]).code, 0);
  rmSync(join(moveAugDir, 'src', 'aug.ts'));
  writeFileSync(
    join(moveAugDir, 'src', 'aug2.ts'),
    `import type {} from '@deepseek-ai/dsh-session';\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session { title: string; }\n}\n`,
  );
  const rMoveAug = runSeamCli(['verify', '--root', moveAugDir, '--types-root', v2Types]);
  assert.equal(rMoveAug.code, 2, rMoveAug.stderr + rMoveAug.stdout);
  assert.match(rMoveAug.stderr, /不同步.*augmentations/);

  // 4. 基线后在已存在的独立 .d.ts 内新增 declare module 成员但未重扫 → 判 exit 2
  const editDtsDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'types/env.d.ts': `import type {} from '@deepseek-ai/dsh-session';\n`,
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', editDtsDir]).code, 0);
  writeFileSync(
    join(editDtsDir, 'types', 'env.d.ts'),
    `import type {} from '@deepseek-ai/dsh-session';\ndeclare module '@deepseek-ai/dsh-session' {\n  interface Session { title: string; }\n}\n`,
  );
  const rEditDts = runSeamCli(['verify', '--root', editDtsDir, '--types-root', v2Types]);
  assert.equal(rEditDts.code, 2, rEditDts.stderr + rEditDts.stdout);
  assert.match(rEditDts.stderr, /不同步.*augmentations/);

  // 5. 基线后源码删掉提供锚定的 import 但未重扫 → 判 exit 2（绝不误报上游已删除 exit 1）
  const dropImpDir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': { dts: `export interface SessionEventMap { 'base/ev': string; }\n` },
      '@deepseek-ai/dsh-agent': {
        dts: `import type {} from '@deepseek-ai/dsh-session';\ndeclare module '@deepseek-ai/dsh-session' {\n  interface SessionEventMap { 'model/selection': number; }\n}\n`,
      },
    },
    files: {
      'src/index.ts': `import type {} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-agent';
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'model/selection': number; }
}
export const ok = 1;
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', dropImpDir]).code, 0);
  writeFileSync(
    join(dropImpDir, 'src', 'index.ts'),
    `import type {} from '@deepseek-ai/dsh-session';\ndeclare module '@deepseek-ai/dsh-session' {\n  interface SessionEventMap { 'model/selection': number; }\n}\nexport const ok = 1;\n`,
  );
  const rDropImp = runSeamCli(['verify', '--root', dropImpDir]);
  assert.equal(rDropImp.code, 2, rDropImp.stderr + rDropImp.stdout);
  assert.match(rDropImp.stderr, /不同步.*imports/);

  // 6. 基线后新增独立 .d.ts 但未重扫 → 判 exit 2
  const addDtsDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(ctx: Context) { void ctx; }\n`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', addDtsDir]).code, 0);
  mkdirSync(join(addDtsDir, 'types'), { recursive: true });
  writeFileSync(join(addDtsDir, 'types', 'extra.d.ts'), `export {};\n`);
  const rAddDts = runSeamCli(['verify', '--root', addDtsDir]);
  assert.equal(rAddDts.code, 2, rAddDts.stderr + rAddDts.stdout);
  assert.match(rAddDts.stderr, /不同步.*declarationFiles/);
});

test('失真二：上游成员声明在父接口（含多层与泛型继承）时同样计为上游锚定——删父接口成员必拦(1)、子接口成员上提父接口不误报(0)、本地父接口不误算锚定', (t) => {
  const inheritedV1 = `export interface GrandBase { title: string; }
export interface SessionBase<T> extends GrandBase { label: T; }
export interface Session extends SessionBase<string> { id: string; }
`;
  const inheritedV2DeletedTitle = `export interface GrandBase {}
export interface SessionBase<T> extends GrandBase { label: T; }
export interface Session extends SessionBase<string> { id: string; }
`;

  // 1. 假阴性修复 + 本地父接口对照：title（二层继承）/ label（一层泛型继承）必须记入 anchoredAugmentations，localOnlyProp（仅本地父接口）不得记入
  const fnDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: inheritedV1 } },
    files: {
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';
interface LocalBase { localOnlyProp: string; }
declare module '@deepseek-ai/dsh-session' {
  interface Session extends LocalBase {
    title: string;
    label: string;
    localOnlyProp: string;
  }
}
export function read(s: Session) {
  return s.id + s.title + s.label + s.localOnlyProp;
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', fnDir]).code, 0);
  const fnSnap = JSON.parse(readFileSync(join(fnDir, 'coupling.json'), 'utf8'));
  assert.deepEqual(fnSnap.anchoredAugmentations, [
    { module: '@deepseek-ai/dsh-session', interface: 'Session', members: ['label', 'title'], file: 'src/index.ts' },
  ]);

  const v2DelTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: inheritedV2DeletedTitle },
  });
  const rFn = runSeamCli(['verify', '--root', fnDir, '--types-root', v2DelTypes]);
  assert.equal(rFn.code, 1, rFn.stderr + rFn.stdout);
  assert.match(rFn.stderr, /\[重声明锚定\].*@deepseek-ai\/dsh-session#Session\.title/);

  // 2. 假阳性修复：原本直接声明在 Session 的 title 上提到父接口 SessionBase（并未删除）→ 必须放行 exit 0
  const directV1 = `export interface Session { id: string; title: string; }\n`;
  const hoistedV2 = `export interface SessionBase { title: string; }\nexport interface Session extends SessionBase { id: string; }\n`;
  const fpDir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: directV1 } },
    files: {
      'src/index.ts': `import type { Session } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface Session { title: string; }
}
export function read(s: Session) {
  return s.id + s.title;
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', fpDir]).code, 0);
  const hoistedTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: hoistedV2 },
  });
  const rFp = runSeamCli(['verify', '--root', fpDir, '--types-root', hoistedTypes]);
  assert.equal(rFp.code, 0, rFp.stderr + rFp.stdout);
});

test('P3-1：--types-root 缺少目标上游包自身 dependencies 声明的 @deepseek-ai/dsh-* 间接依赖时判 exit 2（绝不误报 N1 exit 1），目标版本真实移除该依赖后仍准确判 exit 1', (t) => {
  const extV1 = `import type {} from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'ext/ev': { ok: boolean }; }
}
`;
  const sessionV1 = `import type {} from '@deepseek-ai/dsh-ext';
export interface SessionEventMap { 'base/ev': string; }
`;
  const dir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': {
        dts: sessionV1,
        manifest: { dependencies: { '@deepseek-ai/dsh-ext': '0.2.2-rc.5' } },
      },
      '@deepseek-ai/dsh-ext': { dts: extV1 },
    },
    files: {
      'src/index.ts': `import type { SessionEventMap } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap { 'ext/ev': { ok: boolean }; }
}
export function read(ev: SessionEventMap['ext/ev']) {
  return ev.ok;
}
`,
    },
  });
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const snap = JSON.parse(readFileSync(join(dir, 'coupling.json'), 'utf8'));
  assert.deepEqual(snap.anchoredAugmentations, [
    { module: '@deepseek-ai/dsh-session', interface: 'SessionEventMap', members: ['ext/ev'], file: 'src/index.ts' },
  ]);

  // 1. 不完整的 --types-root：dsh-session 仍声明依赖 dsh-ext，但目录里漏装了 dsh-ext → 必须判 exit 2，而非误报 [重声明锚定] exit 1
  const incompleteTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: sessionV1,
      manifest: { dependencies: { '@deepseek-ai/dsh-ext': '0.2.2-rc.5' } },
    },
  });
  const rIncomplete = runSeamCli(['verify', '--root', dir, '--types-root', incompleteTypes]);
  assert.equal(rIncomplete.code, 2, rIncomplete.stderr + rIncomplete.stdout);
  assert.match(rIncomplete.stderr, /间接依赖.*@deepseek-ai\/dsh-ext/);

  // 2. 目标版本真实移除 dsh-ext 依赖且删掉 ext/ev → 完整环境，必须准确判 N1 exit 1
  const removedTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `export interface SessionEventMap { 'base/ev': string; }\n`,
    },
  });
  const rRemoved = runSeamCli(['verify', '--root', dir, '--types-root', removedTypes]);
  assert.equal(rRemoved.code, 1, rRemoved.stderr + rRemoved.stdout);
  assert.match(rRemoved.stderr, /\[重声明锚定\].*ext\/ev/);

  // 3. 完整的 --types-root（包含 dsh-session 与 dsh-ext）→ 0
  const completeTypes = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: sessionV1,
      manifest: { dependencies: { '@deepseek-ai/dsh-ext': '0.2.2-rc.5' } },
    },
    '@deepseek-ai/dsh-ext': { dts: extV1 },
  });
  const rComplete = runSeamCli(['verify', '--root', dir, '--types-root', completeTypes]);
  assert.equal(rComplete.code, 0, rComplete.stderr + rComplete.stdout);
});

test('P3-2：verify 检出违约判 exit 1 时，仍一并输出仅本地声明、Context 未声明属性与隐含依赖等 ! 披露，不得静默抑制', (t) => {
  const sessionV1 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const sessionV2 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: { get(id: string): Session | undefined }; }
}
`;
  const dir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: sessionV1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
declare module '@deepseek-ai/cordis' {
  interface Context { myLocalExt: string; }
}
export function apply(ctx: Context) {
  const s: Session | undefined = ctx.sessions.get('1');
  if (s) {
    console.log(s.title);
    const extra = (s as { extra?: string }).extra;
    void extra;
  }
  // @ts-expect-error runtime-only service
  ctx.runtimeOnly.ping();
}
`,
    },
  });
  const v2Types = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { dts: sessionV2 },
  });

  // 1. 零配置模式 exit 1：同时输出违约(stderr) 与 仅本地声明 / Context 未声明属性 / 隐含依赖(stdout)
  const rZero = runSeamCli(['verify', '--root', dir, '--types-root', v2Types]);
  assert.equal(rZero.code, 1, rZero.stderr + rZero.stdout);
  assert.match(rZero.stderr, /\[单独编译\].*TS2339.*title/);
  assert.match(rZero.stdout, /仅本地声明的上游接口扩展成员/);
  assert.match(rZero.stdout, /@deepseek-ai\/cordis#Context: myLocalExt/);
  assert.match(rZero.stdout, /Context 未声明属性/);
  assert.match(rZero.stdout, /runtimeOnly/);
  assert.match(rZero.stdout, /检测到 \d+ 处隐含依赖/);

  // 2. 快照模式 exit 1：同样输出仅本地声明与 Context 未声明属性披露
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const rSnap = runSeamCli(['verify', '--root', dir, '--types-root', v2Types]);
  assert.equal(rSnap.code, 1, rSnap.stderr + rSnap.stdout);
  assert.match(rSnap.stderr, /\[单独编译\].*TS2339.*title/);
  assert.match(rSnap.stdout, /仅本地声明的上游接口扩展成员/);
  assert.match(rSnap.stdout, /@deepseek-ai\/cordis#Context: myLocalExt/);
  assert.match(rSnap.stdout, /Context 未声明属性/);
  assert.match(rSnap.stdout, /runtimeOnly/);
});

test('零配置 verify 不得复用扫描期污染过的 TypeChecker：与快照模式 verify 保持同构诊断结果', (t) => {
  // 复现 TypeScript 顺序副作用（getTypeAtLocation 先于 getSemanticDiagnostics 时触发 TS2339 偏差）：
  // 零配置模式与单文件契约模式必须都在干净的 ts.Program 上先取诊断，两者裁决保持完全一致。
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

type Fn = (t: object, done: (res?: unknown) => void) => void | Promise<void>;
declare function runCase(name?: string, fn?: Fn): Promise<void>;
declare function runCase(name?: string, opts?: { timeout?: number }, fn?: Fn): Promise<void>;
declare function runCase(opts?: { timeout?: number }, fn?: Fn): Promise<void>;
declare function runCase(fn?: Fn): Promise<void>;
declare function assertEq<T>(actual: unknown, expected: T): asserts actual is T;
declare function onExit(cb: (code: number | null) => void): void;

export function apply(ctx: Context) {
  void ctx.sessions;
  void runCase('demo', { timeout: 1000 }, async () => {
    let exitInfo: { code: number | null } | null = null;
    onExit((code) => { exitInfo = { code }; });
    let ticks = 0;
    while (ticks++ < 3) {
      if (exitInfo !== null) break;
      await Promise.resolve();
    }
    assertEq(exitInfo, null);
    while (exitInfo === null && ticks++ < 6) {
      await Promise.resolve();
    }
    if (exitInfo === null) throw new Error('x');
    assertEq(exitInfo.code, 0);
  });
}
`,
    },
  });

  // 1. 零配置本地 verify
  const rZero = runSeamCli(['verify', '--root', dir]);

  // 2. 落盘 coupling.json 后再跑快照模式 verify
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);
  const rSnap = runSeamCli(['verify', '--root', dir]);

  assert.equal(rZero.code, rSnap.code, `零配置与快照模式退出码不一致:\nzero(${rZero.code}): ${rZero.stderr}\nsnap(${rSnap.code}): ${rSnap.stderr}`);
  assert.equal(rZero.stderr, rSnap.stderr, `零配置与快照模式诊断输出不一致:\nzero:\n${rZero.stderr}\nsnap:\n${rSnap.stderr}`);
});
