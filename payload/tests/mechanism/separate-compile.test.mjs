// 单独编译重构机制回归测试（先红后绿）：
//   - L2B-1：事件监听与回调返回值类型（同步 / 异步 / 透传 / 本地自定义 interface）
//   - L2B-2：源码内联 declare module 交叉类型与复杂泛型不误报 TS2717，真实冲突仍拦
//   - L2A-1：具名函数 / 重载 / rest 参数事件监听的参数与返回值检查
//   - L2A-3 + 三级 tsconfig 优先级（--tsconfig > coupling.json#tsconfig > 默认 tsconfig.json 含 references）与跨版本路径别名保留
//   - L2B-4：无本地 node_modules 时快照模式 verify 纯读 coupling.json（不隐式扫本地），仍准确归因 Context TS2339 与 nonNull 精确行号

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SESSION_DTS,
  createPluginFixture,
  createTypesRoot,
  linkCordis,
  runSeamCli,
  writeFakeUpstream,
} from './helpers.mjs';

test('L2B-1：事件监听返回值类型（同步 / 异步 / 本地 interface）不兼容必拦(1)，兼容通过(0)', (t) => {
  const v1Tools = `import type { Context } from '@deepseek-ai/cordis';
export interface ToolExec { name: string; }
export type Decision = { kind: 'allow' } | { kind: 'deny'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(exec: ToolExec, next: () => Promise<Decision>): Promise<Decision>;
    'tools/format'(exec: ToolExec): string;
  }
}
`;
  const dir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-tools': { dts: v1Tools } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Decision, ToolExec } from '@deepseek-ai/dsh-tools';

interface LocalDecision { kind: 'allow'; }

export function apply(ctx: Context) {
  ctx.on('tools/pre-execute', async (exec: ToolExec, _next): Promise<LocalDecision> => {
    void exec.name;
    return { kind: 'allow' };
  });
  ctx.on('tools/format', (exec) => exec.name);
}
export type Keep = Decision;
`,
    },
  });

  // 1. V1 兼容 → exit 0
  const ok = runSeamCli(['verify', '--root', dir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  // 2. V2 将 async 事件返回值由 Promise<Decision> 改为 Promise<{ kind: 'permit' }> → exit 1
  const changedAsyncRet = createTypesRoot(t, {
    '@deepseek-ai/dsh-tools': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ToolExec { name: string; }
export type Decision = { kind: 'permit' } | { kind: 'deny'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(exec: ToolExec, next: () => Promise<Decision>): Promise<Decision>;
    'tools/format'(exec: ToolExec): string;
  }
}
`,
    },
  });
  const failAsync = runSeamCli(['verify', '--root', dir, '--types-root', changedAsyncRet]);
  assert.equal(failAsync.code, 1, failAsync.stderr + failAsync.stdout);
  assert.match(failAsync.stderr, /TS2345/);
  assert.match(failAsync.stderr, /src\/index\.ts:/);

  // 3. V2 将 sync 事件返回值由 string 改为 number → exit 1
  const changedSyncRet = createTypesRoot(t, {
    '@deepseek-ai/dsh-tools': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ToolExec { name: string; }
export type Decision = { kind: 'allow' } | { kind: 'deny'; reason: string };
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(exec: ToolExec, next: () => Promise<Decision>): Promise<Decision>;
    'tools/format'(exec: ToolExec): number;
  }
}
`,
    },
  });
  const failSync = runSeamCli(['verify', '--root', dir, '--types-root', changedSyncRet]);
  assert.equal(failSync.code, 1, failSync.stderr + failSync.stdout);
  assert.match(failSync.stderr, /TS(2322|2345)/);
});

test('L2B-2：源码内联 declare module 含交叉类型与复杂泛型不误报 TS2717(0)，真实冲突仍拦截(1)', (t) => {
  const v1 = `import type { Context } from '@deepseek-ai/cordis';
export interface ExtraA { a: string; }
export interface ExtraB { b: number; }
declare module '@deepseek-ai/cordis' {
  interface Context {
    merged: ExtraA & ExtraB;
    customMap: Map<string, Promise<ExtraA>>;
  }
}
`;
  const dir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: v1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { ExtraA, ExtraB } from '@deepseek-ai/dsh-session';

interface LocalCache { size: number; }

declare module '@deepseek-ai/cordis' {
  interface Context {
    merged: ExtraA & ExtraB;
    customMap: Map<string, Promise<ExtraA>>;
    localCache?: LocalCache;
  }
}

export function apply(ctx: Context) {
  void ctx.merged.a;
  void ctx.merged.b;
  void ctx.customMap.get('k');
  void ctx.localCache?.size;
}
`,
    },
  });

  // 1. 同型交叉类型与泛型 Map<string, Promise<...>> 合法合并 → 绝不触发假红 TS2717
  const ok = runSeamCli(['verify', '--root', dir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  // 2. 目标版本将 merged 改为不兼容类型 → 仍报 TS2717 (exit 1)
  const conflict = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface ExtraA { a: string; }
export interface ExtraB { b: number; }
declare module '@deepseek-ai/cordis' {
  interface Context {
    merged: string;
    customMap: Map<string, Promise<ExtraA>>;
  }
}
`,
    },
  });
  const fail = runSeamCli(['verify', '--root', dir, '--types-root', conflict]);
  assert.equal(fail.code, 1, fail.stderr + fail.stdout);
  assert.match(fail.stderr, /TS2717/);
});

test('L2A-1：具名函数、重载函数与 rest 参数事件监听的参数与返回值变更必拦(1)', (t) => {
  const v1 = `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Events {
    'session/named'(session: Session, count: number): void;
    'session/rest'(a: string, b: number): void;
  }
}
`;
  const dir = createPluginFixture(t, {
    upstreams: { '@deepseek-ai/dsh-session': { dts: v1 } },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';

function onNamed(session: Session, count: number): void {
  console.log(session.title, count);
}

function onRest(...args: [string, number]): void {
  console.log(args[0], args[1]);
}

export function apply(ctx: Context) {
  ctx.on('session/named', onNamed);
  ctx.on('session/rest', onRest);
}
`,
    },
  });

  assert.equal(runSeamCli(['verify', '--root', dir]).code, 0);

  // 1. 具名函数监听参数类型变更（count: number → boolean）→ exit 1
  const badNamed = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Events {
    'session/named'(session: Session, count: boolean): void;
    'session/rest'(a: string, b: number): void;
  }
}
`,
    },
  });
  const r1 = runSeamCli(['verify', '--root', dir, '--types-root', badNamed]);
  assert.equal(r1.code, 1, r1.stderr + r1.stdout);
  assert.match(r1.stderr, /TS2345/);

  // 2. rest 参数监听第二个参数改为 string → exit 1
  const badRest = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' {
  interface Events {
    'session/named'(session: Session, count: number): void;
    'session/rest'(a: string, b: string): void;
  }
}
`,
    },
  });
  const r2 = runSeamCli(['verify', '--root', dir, '--types-root', badRest]);
  assert.equal(r2.code, 1, r2.stderr + r2.stdout);
  assert.match(r2.stderr, /TS2345/);
});

test('L2A-3 + 三级 tsconfig 优先级：非 src 目录、references 多单元隔离、--tsconfig 落盘沿用（含 --recursive）与跨版本 @/* 别名保留', (t) => {
  // 场景 1：solution-style tsconfig.json（references 指向 server + client 文件形式及 sub-pkg 目录形式）与非 src 目录（shims/、server/、client/）
  const refDir = createPluginFixture(t, {
    files: {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.server.json' }, { path: './tsconfig.client.json' }, { path: './sub-pkg' }],
      }),
      'sub-pkg/tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['./worker.ts'],
      }),
      'sub-pkg/worker.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export function workerTitle(s: Session): string {
  return s.title;
}
`,
      'tsconfig.server.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          baseUrl: '.',
          paths: { '@/*': ['./server/*'] },
        },
        include: ['server/**/*', 'shims/**/*'],
      }),
      'tsconfig.client.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          lib: ['ES2022', 'DOM'],
        },
        include: ['client/**/*'],
      }),
      'shims/custom.d.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export interface WrappedSession { inner: Session; }
`,
      'server/util.ts': `export function label(x: string): string { return x; }\n`,
      'server/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import { label } from '@/util.js';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(label(s.title));
}
`,
      // client 单元使用 DOM 全局 window；独立编译不会因缺少 DOM 污染 server 单元
      'client/view.ts': `import type { Session } from '@deepseek-ai/dsh-session';
export function render(s: Session) {
  return window.document ? s.id : '';
}
`,
    },
  });

  // 跨版本验证：保留 @/* 路径别名、同时将 @deepseek-ai/dsh-session 重定向到 types-root
  const okV2 = createTypesRoot(t, { '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS } });
  const rRefOk = runSeamCli(['verify', '--root', refDir, '--types-root', okV2]);
  assert.equal(rRefOk.code, 0, rRefOk.stderr + rRefOk.stdout);

  // 删除 Session.title → server/index.ts 报错 (exit 1)
  const brokenV2 = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': {
      dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }
`,
    },
  });
  const rRefFail = runSeamCli(['verify', '--root', refDir, '--types-root', brokenV2]);
  assert.equal(rRefFail.code, 1, rRefFail.stderr + rRefFail.stdout);
  assert.match(rRefFail.stderr, /server\/index\.ts/);
  assert.match(rRefFail.stderr, /sub-pkg\/worker\.ts/);

  // 场景 2：--tsconfig 隔离测试文件、scan --write 持久化 tsconfig、后续 scan --check / verify / --recursive 自动沿用
  const mono = mkdtempSync(join(tmpdir(), 'dsh-seam-tsconfig-mono-'));
  t.after(() => rmSync(mono, { recursive: true, force: true }));
  const pkg = join(mono, 'packages', 'p1');
  mkdirSync(join(pkg, 'src'), { recursive: true });
  mkdirSync(join(pkg, 'tests'), { recursive: true });
  writeFileSync(join(mono, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }));
  linkCordis(mono);
  writeFakeUpstream(mono, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'p1', version: '1.0.0', type: 'module', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }),
  );
  writeFileSync(
    join(pkg, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
      include: ['src/**/*', 'tests/**/*'],
    }),
  );
  writeFileSync(
    join(pkg, 'tsconfig.build.json'),
    JSON.stringify({
      extends: './tsconfig.json',
      exclude: ['tests/**/*'],
    }),
  );
  writeFileSync(
    join(pkg, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
  );
  // tests/ 中故意引入一个不存在的第三方包，默认 tsconfig.json 编译会报错，但 tsconfig.build.json 排除了 tests/
  writeFileSync(join(pkg, 'tests', 'broken.test.ts'), `import { nope } from 'missing-test-dep';\nconsole.log(nope);\n`);

  // 默认 tsconfig.json（含 tests/）下不做路径猜测，直接报 TS2307 (exit 1)
  assert.equal(runSeamCli(['verify', '--root', pkg]).code, 1);

  // 参数校验：--tsconfig 与 --recursive 互斥(2)；不存在或越界路径(2)
  assert.equal(runSeamCli(['scan', '--recursive', '--tsconfig', 'tsconfig.build.json', '--root', mono]).code, 2);
  assert.equal(runSeamCli(['verify', '--recursive', '--tsconfig', 'tsconfig.build.json', '--root', mono]).code, 2);
  assert.equal(runSeamCli(['verify', '--tsconfig', 'tsconfig.nope.json', '--root', pkg]).code, 2);
  assert.equal(runSeamCli(['verify', '--tsconfig', '../outside.json', '--root', pkg]).code, 2);

  // 使用 --tsconfig tsconfig.build.json 写入 coupling.json → 记录 tsconfig 字段
  const w = runSeamCli(['scan', '--write', '--tsconfig', 'tsconfig.build.json', '--root', pkg]);
  assert.equal(w.code, 0, w.stderr + w.stdout);
  const snap = JSON.parse(readFileSync(join(pkg, 'coupling.json'), 'utf8'));
  assert.deepEqual(snap.tsconfig, ['tsconfig.build.json']);

  // 后续不传 --tsconfig：scan --check、verify 与 monorepo --recursive 均自动沿用 coupling.json#tsconfig！
  const chk = runSeamCli(['scan', '--check', '--root', pkg]);
  assert.equal(chk.code, 0, chk.stderr + chk.stdout);
  const ver = runSeamCli(['verify', '--root', pkg]);
  assert.equal(ver.code, 0, ver.stderr + ver.stdout);
  const rec = runSeamCli(['verify', '--recursive', '--root', mono]);
  assert.equal(rec.code, 0, rec.stderr + rec.stdout);
});

test('L2B-4：快照模式 verify 在无本地 node_modules 时纯读 coupling.json（不隐式扫本地），准确归因 Context TS2339 与 nonNull 精确行号', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';

export const inject = ['sessions', 'runtimeSvc'];

export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (!s) return;
  console.log(s.title);
  if (s.id) console.log(s.id);
  ctx.runtimeSvc.ping();
}
`,
    },
  });

  // 1. 先在 V1 下生成 coupling.json
  assert.equal(runSeamCli(['scan', '--write', '--root', dir]).code, 0);

  // 2. 删除本地整个 node_modules/@deepseek-ai，模拟无本地依赖的 CI 快照验证环境
  rmSync(join(dir, 'node_modules'), { recursive: true, force: true });

  // 3. 兼容 V2（带 cordis，且将已受 if 守卫的 s.id 变为可空）→ exit 0，披露未声明属性 runtimeSvc，绝不打印“辅助扫描未完成”
  const v2Compat = createTypesRoot(
    t,
    {
      '@deepseek-ai/dsh-session': {
        version: '0.3.0-rc.1',
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string | undefined; title: string; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }
`,
      },
    },
    { withCordis: true },
  );
  const rOk = runSeamCli(['verify', '--root', dir, '--types-root', v2Compat]);
  assert.equal(rOk.code, 0, rOk.stderr + rOk.stdout);
  assert.match(rOk.stdout, /runtimeSvc/);
  assert.doesNotMatch(rOk.stdout, /辅助扫描/);

  // 4. V2 将未受守卫的 s.title 变为 string | undefined → exit 1 且定位 src/index.ts:9
  const v2Nullable = createTypesRoot(
    t,
    {
      '@deepseek-ai/dsh-session': {
        version: '0.3.0-rc.1',
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string | undefined; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }
`,
      },
    },
    { withCordis: true },
  );
  const rNull = runSeamCli(['verify', '--root', dir, '--types-root', v2Nullable]);
  assert.equal(rNull.code, 1, rNull.stderr + rNull.stdout);
  assert.match(rNull.stderr, /src\/index\.ts:9/);

  // 5. V2 删除原本在基线已声明的 Context.sessions → exit 1 (TS2339)，不误放行为未声明属性
  const v2DelCtx = createTypesRoot(
    t,
    {
      '@deepseek-ai/dsh-session': {
        version: '0.3.0-rc.1',
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; }
declare module '@deepseek-ai/cordis' { interface Context {} }
`,
      },
    },
    { withCordis: true },
  );
  const rDel = runSeamCli(['verify', '--root', dir, '--types-root', v2DelCtx]);
  assert.equal(rDel.code, 1, rDel.stderr + rDel.stdout);
  assert.match(rDel.stderr, /TS2339/);
  assert.match(rDel.stderr, /sessions/);
  assert.match(rDel.stderr, /src\/index\.ts:7/);
});

test('回归锚点：tsconfig 启用 declaration + declarationDir + composite + sourceMap 时 verify 不得误报 TS5069', (t) => {
  const dir = createPluginFixture(t, {
    files: {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          composite: true,
          declaration: true,
          declarationMap: true,
          declarationDir: 'dist-types',
          outDir: 'dist',
          sourceMap: true,
        },
        include: ['src/**/*'],
      }),
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.title);
}
`,
    },
  });

  const v = runSeamCli(['verify', '--root', dir]);
  assert.equal(v.code, 0, v.stderr + v.stdout);
  assert.doesNotMatch(v.stderr, /TS5069/);
});
