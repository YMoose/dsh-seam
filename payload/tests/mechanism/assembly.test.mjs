// 装配层与 2A / 2B 规则机制测试：
//   - 2A 严格同版对齐（本地依赖树、嵌套多版本副本、package.json 精确声明、忽略 +build、--types-root 内部对齐）
//   - engines.dsh 准入范围校验（兼容 / 失配 / 非法语法 / 无 @deepseek-ai/dsh 时从对齐的 dsh-* 推断）
//   - dsh.client.inject 离线格式校验（1）+ --upstream 按目标版本探测存在性（存在 0 / 目标版本或 registry 未找到仅提示 0 / 网络故障 2 / 本地路径提示）
//   - dsh.client.external 离线声明合法性校验（格式非法与自引用→1）+ --upstream 按目标版本硬性拦截缺失 @deepseek-ai/dsh-*（1）/ 放行非 dsh-*（0）/ 网络故障（2）
//   - 2B --upstream 缺失子包不回退（静态引用→1、仅 package.json 声明→提示跳过、宿主版本不存在→2、传递收盘拉取 + 临时目录清理）

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { prepareEnvironment } from '../../scripts/lib/env.mjs';
import {
  DEFAULT_SESSION_DTS,
  REPO_ROOT,
  buildFakeTarball,
  createFakeNpmBin,
  createPluginFixture,
  createTypesRoot,
  runSeamCli,
  writeFakeUpstream,
} from './helpers.mjs';

test('装配层 2A / 2-1A / 8A：同版(+build 忽略)通过(0)、package.json 自相矛盾(1)、本地依赖树混装与嵌套副本(2)、node_modules 不同步(2)、外部 types-root 混装(2)', (t) => {
  // 1. 同版对齐（含 +build 元数据忽略、SemVer range 不冲突）→ 0
  const okDir = createPluginFixture(t, {
    manifest: {
      name: 'lockstep-ok',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5+build.1',
        '@deepseek-ai/dsh-tools': '^0.2.2-rc.3',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { version: '0.2.2-rc.5+build.2', dts: `export interface Tool { id: string; }\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const ok = runSeamCli(['verify', '--root', okDir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /lockstep 0\.2\.2-rc\.5/);

  // 2. 8A：package.json 本身无冲突（^0.2.2-rc.3），但本地 node_modules 实际混装不同版本 → 归因环境未对齐判 exit 2
  const mixDir = createPluginFixture(t, {
    manifest: {
      name: 'lockstep-mix',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '^0.2.2-rc.3',
        '@deepseek-ai/dsh-tools': '^0.2.2-rc.3',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { version: '0.2.2-rc.3', dts: `export interface Tool { id: string; }\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const failMix = runSeamCli(['verify', '--root', mixDir]);
  assert.equal(failMix.code, 2, failMix.stderr + failMix.stdout);
  assert.match(failMix.stderr, /未能完成验证.*本地 node_modules/);

  // 3. 8A：嵌套 node_modules 中存在同一 dsh-* 包的另一版本副本 → 归因环境未对齐判 exit 2
  const nestedDir = createPluginFixture(t, {
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  writeFakeUpstream(join(nestedDir, 'node_modules', '@deepseek-ai', 'dsh-session'), '@deepseek-ai/dsh-session', {
    version: '0.2.2-rc.1',
    dts: DEFAULT_SESSION_DTS,
  });
  const failNested = runSeamCli(['verify', '--root', nestedDir]);
  assert.equal(failNested.code, 2, failNested.stderr + failNested.stdout);
  assert.match(failNested.stderr, /未能完成验证.*本地 node_modules/);
  assert.match(failNested.stderr, /多版本并存/);

  // 4. package.json 自身声明自相矛盾（精确声明互相冲突，或精确声明与另一条范围声明不兼容）→ 仍判 exit 1
  const selfConflictDir = createPluginFixture(t, {
    manifest: {
      name: 'lockstep-self-conflict',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-tools': '0.2.2-rc.3',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { version: '0.2.2-rc.3', dts: `export interface Tool {}\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const failSelfConflict = runSeamCli(['verify', '--root', selfConflictDir]);
  assert.equal(failSelfConflict.code, 1, failSelfConflict.stderr + failSelfConflict.stdout);
  assert.match(failSelfConflict.stderr, /装配层\/lockstep/);

  const exactVsRangeConflictDir = createPluginFixture(t, {
    manifest: {
      name: 'lockstep-exact-vs-range-conflict',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.3',
        '@deepseek-ai/dsh-tools': '>=0.2.2-rc.5 <0.3.0-0',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.3', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-tools': { version: '0.2.2-rc.5', dts: `export interface Tool {}\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const failExactVsRange = runSeamCli(['verify', '--root', exactVsRangeConflictDir]);
  assert.equal(failExactVsRange.code, 1, failExactVsRange.stderr + failExactVsRange.stdout);
  assert.match(failExactVsRange.stderr, /装配层\/lockstep/);

  // 5. 本地 node_modules 与 package.json 声明不同步（精确版本或范围均不满足）→ exit 2 且提示更新依赖
  const staleExactDir = createPluginFixture(t, {
    manifest: {
      name: 'stale-nm-exact',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.3', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const staleExact = runSeamCli(['verify', '--root', staleExactDir]);
  assert.equal(staleExact.code, 2, staleExact.stderr + staleExact.stdout);
  assert.match(staleExact.stderr, /不同步/);
  assert.match(staleExact.stderr, /npm install/);

  const staleRangeDir = createPluginFixture(t, {
    manifest: {
      name: 'stale-nm-range',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '^0.2.2-rc.5' },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.3', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  assert.equal(runSeamCli(['verify', '--root', staleRangeDir]).code, 2);

  // 6. 2-1A：--types-root 跨版本验证中，外部目录自身版本混装 → exit 2（外部环境输入不合法，不栽赃给插件）
  const mixedTypesRoot = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { version: '0.3.0-rc.1', dts: DEFAULT_SESSION_DTS },
    '@deepseek-ai/dsh-tools': { version: '0.2.2-rc.5', dts: `export interface Tool {}\n` },
  });
  const failTypesMix = runSeamCli(['verify', '--root', okDir, '--types-root', mixedTypesRoot]);
  assert.equal(failTypesMix.code, 2, failTypesMix.stderr + failTypesMix.stdout);
  assert.match(failTypesMix.stderr, /--types-root/);
});

test('装配层 engines.dsh（边界 1 + 2-2B）：本地满足(0)/失配(1)、非法范围一律(1)、跨版本预演超区间仅提示不阻断(0)、无宿主版本提示(0)', (t) => {
  const dir = createPluginFixture(t, {
    manifest: {
      name: 'engines-plugin',
      version: '1.0.0',
      type: 'module',
      engines: { dsh: '>=0.2.2-rc.3 <0.3.0-0' },
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });

  // 1. 本地未单独安装 @deepseek-ai/dsh，按同版对齐的 dsh-session@0.2.2-rc.5 核对 engines.dsh → 0
  const ok = runSeamCli(['verify', '--root', dir]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /engines\.dsh/);

  // 2. 本地对齐版本超出 engines.dsh → 离线模式直接判 exit 1
  const localMismatch = createPluginFixture(t, {
    manifest: {
      name: 'engines-local-mismatch',
      version: '1.0.0',
      type: 'module',
      engines: { dsh: '>=0.2.2-rc.1 <0.2.2-rc.5' },
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) { void ctx.sessions.get('1'); }
`,
    },
  });
  const failLocal = runSeamCli(['verify', '--root', localMismatch]);
  assert.equal(failLocal.code, 1, failLocal.stderr + failLocal.stdout);
  assert.match(failLocal.stderr, /装配层\/engines\.dsh/);

  // 3. 2-2B：跨版本预演（--types-root 为 0.3.0-0，越过上界 <0.3.0-0）→ 仅输出 ! 提示，不阻断（exit 0）
  const outOfRange = createTypesRoot(t, {
    '@deepseek-ai/dsh-session': { version: '0.3.0-0', dts: DEFAULT_SESSION_DTS },
  });
  const previewNotice = runSeamCli(['verify', '--root', dir, '--types-root', outOfRange]);
  assert.equal(previewNotice.code, 0, previewNotice.stderr + previewNotice.stdout);
  assert.match(previewNotice.stdout, /超出当前 package\.json#engines\.dsh/);

  // 4. 非法 engines.dsh 语法 → 本地与跨版本模式均判 exit 1
  const badSyntax = createPluginFixture(t, {
    manifest: {
      name: 'bad-engines',
      version: '1.0.0',
      engines: { dsh: '>>>not-semver' },
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
    },
  });
  const failSyntax = runSeamCli(['verify', '--root', badSyntax]);
  assert.equal(failSyntax.code, 1, failSyntax.stderr + failSyntax.stdout);
  assert.match(failSyntax.stderr, /装配层\/engines\.dsh/);
  assert.equal(runSeamCli(['verify', '--root', badSyntax, '--types-root', outOfRange]).code, 1);

  // 5. 纯 engines.dsh 插件无本地 dsh 包 → 跳过区间比对并提示，返回 0
  const noHost = createPluginFixture(t, {
    manifest: { name: 'engines-only', version: '1.0.0', engines: { dsh: '>=0.2.0' } },
    withCordis: false,
    upstreams: {},
  });
  const rNoHost = runSeamCli(['verify', '--root', noHost]);
  assert.equal(rNoHost.code, 0, rNoHost.stderr + rNoHost.stdout);
  assert.match(rNoHost.stdout, /未检测到目标宿主版本/);
});

test('装配层 dsh.client.inject：离线格式校验(1) 与 --upstream 按目标版本探测存在性(0 / 未找到仅提示 0 / 网络故障→2)', (t) => {
  // 1. 离线格式错误（非数组 / 含空字符串）→ exit 1，不触网
  const badType = createPluginFixture(t, {
    manifest: { name: 'bad-inject', version: '1.0.0', dsh: { client: { inject: 'not-an-array' } } },
    withCordis: false,
    upstreams: {},
  });
  const rBadType = runSeamCli(['verify', '--root', badType]);
  assert.equal(rBadType.code, 1);
  assert.match(rBadType.stderr, /装配层\/client\.inject/);

  const badElem = createPluginFixture(t, {
    manifest: { name: 'bad-inject-elem', version: '1.0.0', dsh: { client: { inject: ['valid-pkg', ''] } } },
    withCordis: false,
    upstreams: {},
  });
  assert.equal(runSeamCli(['verify', '--root', badElem]).code, 1);

  // 2. --upstream 在线探测（使用跨平台假 npm shim + 调用日志核对查询规格）
  const logWork = mkdtempSync(join(tmpdir(), 'dsh-seam-inject-log-'));
  t.after(() => rmSync(logWork, { recursive: true, force: true }));
  const logFile = join(logWork, 'npm.log');
  const binDir = createFakeNpmBin(t, {
    logFile,
    views: {
      '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh-client-ui-layout@0.3.0-rc.1': { status: 0, stdout: '"@deepseek-ai/dsh-client-ui-layout"\n' },
      // 模拟历史旧版仍在 registry，但目标版本 0.3.0-rc.1 已下线的 @deepseek-ai/dsh-* 包
      '@deepseek-ai/dsh-client-retired': { status: 0, stdout: '"@deepseek-ai/dsh-client-retired"\n' },
      '@deepseek-ai/dsh-client-retired@0.3.0-rc.1': { status: 1, stderr: 'npm error code ETARGET\n' },
      // 非 dsh-* 外部包按根包名查询（未发布/不存在仅提示不阻断）
      'other-client-plugin': { status: 1, stderr: 'npm error code E404\n' },
      '@deepseek-ai/dsh-client-timeout@0.3.0-rc.1': { status: 1, stderr: 'npm error code ETIMEDOUT\n' },
    },
  });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

  // 目标版本存在（含 subpath 归一化与相对路径提示）→ 0，且无未找到提示
  const okInject = createPluginFixture(t, {
    manifest: {
      name: 'ok-inject',
      version: '1.0.0',
      dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout/panel', './local-client.js'] } },
    },
    withCordis: false,
    upstreams: {},
  });
  const rOk = runSeamCli(['verify', '--root', okInject, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(rOk.code, 0, rOk.stderr + rOk.stdout);
  assert.match(rOk.stdout, /本地路径/);
  assert.doesNotMatch(rOk.stdout, /未找到/);

  // 目标版本已下线的 dsh-*（即便历史上存在旧版）与未发布的非 dsh-* 外部包 → 均输出终端提示且不阻断（exit 0）
  const missingInject = createPluginFixture(t, {
    manifest: {
      name: 'gone-inject',
      version: '1.0.0',
      dsh: { client: { inject: ['@deepseek-ai/dsh-client-retired', 'other-client-plugin/entry'] } },
    },
    withCordis: false,
    upstreams: {},
  });
  const rGone = runSeamCli(['verify', '--root', missingInject, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(rGone.code, 0, rGone.stderr + rGone.stdout);
  assert.match(rGone.stdout, /@deepseek-ai\/dsh-client-retired.*0\.3\.0-rc\.1.*未找到/);
  assert.match(rGone.stdout, /other-client-plugin\/entry.*未找到/);

  // 校验查询粒度：dsh-* 绑定目标版本，非 dsh-* 查根包名
  const viewLines = readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.startsWith('view '));
  assert.ok(viewLines.includes('view @deepseek-ai/dsh-client-ui-layout@0.3.0-rc.1'), viewLines.join('\n'));
  assert.ok(viewLines.includes('view @deepseek-ai/dsh-client-retired@0.3.0-rc.1'), viewLines.join('\n'));
  assert.ok(viewLines.includes('view other-client-plugin'), viewLines.join('\n'));

  // 网络超时非 E404 → 2
  const netFailInject = createPluginFixture(t, {
    manifest: { name: 'net-inject', version: '1.0.0', dsh: { client: { inject: ['@deepseek-ai/dsh-client-timeout'] } } },
    withCordis: false,
    upstreams: {},
  });
  const rNet = runSeamCli(['verify', '--root', netFailInject, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(rNet.code, 2, rNet.stderr + rNet.stdout);
});

test('装配层 dsh.client.external：离线声明合法性校验(1)（格式非法与自引用拦截）与合法声明零触网通过(0)', (t) => {
  // 离线隔离假 npm：用于观测“离线模式不得发起任何 npm view 请求”
  const logWork = mkdtempSync(join(tmpdir(), 'dsh-seam-ext-offline-'));
  t.after(() => rmSync(logWork, { recursive: true, force: true }));
  const logFile = join(logWork, 'npm.log');
  const binDir = createFakeNpmBin(t, { logFile, views: {} });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

  // 1. 格式非法（非数组 / 含非字符串或空白串 / 本地路径 / 残缺 @scope 包名）→ 必须判 exit 1 且归因 client.external
  const invalidCases = [
    { label: '非数组字符串', external: 'not-an-array' },
    { label: '非数组对象', external: { '@deepseek-ai/dsh-client-store': true } },
    { label: '含非字符串元素', external: ['react', 123] },
    { label: '含纯空白元素', external: ['react', '   '] },
    { label: '相对路径 ./', external: ['./local-client.js'] },
    { label: '相对路径 ../', external: ['../sibling-client.js'] },
    { label: '绝对路径 /', external: ['/abs/client.js'] },
    { label: '残缺 @scope 包名（缺包名段）', external: ['@deepseek-ai'] },
    { label: '残缺 @scope 包名（空 scope）', external: ['@/foo'] },
  ];
  for (const { label, external } of invalidCases) {
    const dir = createPluginFixture(t, {
      manifest: { name: 'bad-external', version: '1.0.0', dsh: { client: { platform: 'web', external } } },
      withCordis: false,
      upstreams: {},
    });
    const r = runSeamCli(['verify', '--root', dir], { env });
    assert.equal(r.code, 1, `[${label}] 期望 exit 1，实际 ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /装配层\/client\.external/, `[${label}] 期望 stderr 归因 client.external\nstderr:\n${r.stderr}`);
  }

  // 2. 自引用拦截（与 dsh-client-modules#stripClientSuffix 语义对齐：裸包名与 <name>/client 均拒绝）
  const selfCases = [
    { label: '无 scope 裸包名自引用', name: 'my-plugin', external: ['my-plugin'] },
    { label: '无 scope /client 子路径自引用', name: 'my-plugin', external: ['my-plugin/client'] },
    { label: 'scoped 裸包名自引用', name: '@acme/my-plugin', external: ['@acme/my-plugin'] },
    { label: 'scoped /client 子路径自引用', name: '@acme/my-plugin', external: ['@acme/my-plugin/client'] },
  ];
  for (const { label, name, external } of selfCases) {
    const dir = createPluginFixture(t, {
      manifest: { name, version: '1.0.0', dsh: { client: { platform: 'web', external } } },
      withCordis: false,
      upstreams: {},
    });
    const r = runSeamCli(['verify', '--root', dir], { env });
    assert.equal(r.code, 1, `[${label}] 期望 exit 1，实际 ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /装配层\/client\.external/, `[${label}] 期望 stderr 归因 client.external\nstderr:\n${r.stderr}`);
  }

  // 3. 正向对照：空数组、合法 dsh-*（含 /client 子路径）、非 dsh-* 同仓/基座包、以及前缀相近但非自引用的包名 → exit 0 且零触网
  const okCases = [
    { label: '空数组', name: 'empty-ext', external: [] },
    {
      label: '合法混合声明 + 同前缀非自引用',
      name: 'my-plugin',
      external: [
        '@deepseek-ai/dsh-client-store',
        '@deepseek-ai/dsh-client-ui-primitives/client',
        'dsh-plugin-wallpaper-engine',
        'react',
        'my-plugin-extra',
      ],
    },
  ];
  for (const { label, name, external } of okCases) {
    const dir = createPluginFixture(t, {
      manifest: { name, version: '1.0.0', dsh: { client: { platform: 'web', external } } },
      withCordis: false,
      upstreams: {},
    });
    const r = runSeamCli(['verify', '--root', dir], { env });
    assert.equal(r.code, 0, `[${label}] 期望 exit 0，实际 ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  }
  const offlineNpmCalls = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim() : '';
  assert.equal(offlineNpmCalls, '', `离线模式不得触发 npm 调用，实际日志：\n${offlineNpmCalls}`);
});

test('装配层 dsh.client.external：--upstream 按目标版本硬性拦截缺失 @deepseek-ai/dsh-* (1)、放行非 dsh-* (0) 与网络故障归因(2)', (t) => {
  const logWork = mkdtempSync(join(tmpdir(), 'dsh-seam-ext-upstream-'));
  t.after(() => rmSync(logWork, { recursive: true, force: true }));
  const logFile = join(logWork, 'npm.log');
  const binDir = createFakeNpmBin(t, {
    logFile,
    views: {
      '@deepseek-ai/dsh@0.4.0-rc.1': { status: 0, stdout: '"0.4.0-rc.1"\n' },
      '@deepseek-ai/dsh-client-store@0.4.0-rc.1': { status: 0, stdout: '"@deepseek-ai/dsh-client-store"\n' },
      // 模拟旧版仍在 registry，但目标版本 0.4.0-rc.1 已下架的 @deepseek-ai/dsh-* 前端包
      '@deepseek-ai/dsh-client-retired': { status: 0, stdout: '"@deepseek-ai/dsh-client-retired"\n' },
      '@deepseek-ai/dsh-client-retired@0.4.0-rc.1': { status: 1, stderr: 'npm error code ETARGET\n' },
      // 网络故障（非 E404/ETARGET）→ 必须归因 exit 2
      '@deepseek-ai/dsh-client-timeout@0.4.0-rc.1': { status: 1, stderr: 'npm error code ETIMEDOUT\n' },
    },
  });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

  // 1. 目标版本存在（含 /client 子路径归一化）+ 非 @deepseek-ai/* 同仓/基座包 → exit 0，且非 dsh-* 不查 npm registry
  const okDir = createPluginFixture(t, {
    manifest: {
      name: 'ok-external',
      version: '1.0.0',
      dsh: {
        client: {
          platform: 'web',
          external: ['@deepseek-ai/dsh-client-store/client', 'dsh-plugin-wallpaper-engine', 'react'],
        },
      },
    },
    withCordis: false,
    upstreams: {},
  });
  const rOk = runSeamCli(['verify', '--root', okDir, '--upstream', '0.4.0-rc.1'], { env });
  assert.equal(rOk.code, 0, `[目标版本存在+非dsh放行] 期望 exit 0\nstdout:\n${rOk.stdout}\nstderr:\n${rOk.stderr}`);
  assert.doesNotMatch(rOk.stdout, /未找到/, `[目标版本存在] 不应出现未找到提示\nstdout:\n${rOk.stdout}`);

  const okViews = readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.startsWith('view '));
  assert.ok(
    okViews.includes('view @deepseek-ai/dsh-client-store@0.4.0-rc.1'),
    `期望按目标版本查询根包 @deepseek-ai/dsh-client-store@0.4.0-rc.1，实际查询：\n${okViews.join('\n')}`,
  );
  assert.ok(
    !okViews.some((l) => l.includes('dsh-plugin-wallpaper-engine') || l.includes('react')),
    `非 @deepseek-ai/* external 条目不得触发 npm view 探测，实际查询：\n${okViews.join('\n')}`,
  );

  // 2. 目标版本已下架的 @deepseek-ai/dsh-*（裸包名与 /client 子路径）→ 必须判 exit 1（硬性阻断，区别于 inject 的 exit 0）
  for (const spec of ['@deepseek-ai/dsh-client-retired', '@deepseek-ai/dsh-client-retired/client']) {
    const goneDir = createPluginFixture(t, {
      manifest: { name: 'gone-external', version: '1.0.0', dsh: { client: { platform: 'web', external: [spec] } } },
      withCordis: false,
      upstreams: {},
    });
    const rGone = runSeamCli(['verify', '--root', goneDir, '--upstream', '0.4.0-rc.1'], { env });
    assert.equal(rGone.code, 1, `[已下架 ${spec}] 期望 exit 1，实际 ${rGone.code}\nstdout:\n${rGone.stdout}\nstderr:\n${rGone.stderr}`);
    assert.match(rGone.stderr, /装配层\/client\.external/, `[已下架 ${spec}] 期望 stderr 归因 client.external\nstderr:\n${rGone.stderr}`);
    assert.match(rGone.stderr, /@deepseek-ai\/dsh-client-retired.*0\.4\.0-rc\.1/, `[已下架 ${spec}] 期望 stderr 指明缺失包与目标版本\nstderr:\n${rGone.stderr}`);
  }

  // 3. 反例：同一已下架 @deepseek-ai/dsh-* 同时出现在 inject 与 external 中 → 绝不能因 inject 仅提示而吞掉 external 阻断（必须仍判 exit 1）
  const bothDir = createPluginFixture(t, {
    manifest: {
      name: 'both-inject-external',
      version: '1.0.0',
      dsh: {
        client: {
          platform: 'web',
          inject: ['@deepseek-ai/dsh-client-retired'],
          external: ['@deepseek-ai/dsh-client-retired'],
        },
      },
    },
    withCordis: false,
    upstreams: {},
  });
  const rBoth = runSeamCli(['verify', '--root', bothDir, '--upstream', '0.4.0-rc.1'], { env });
  assert.equal(rBoth.code, 1, `[inject+external 共存] 期望 exit 1，实际 ${rBoth.code}\nstdout:\n${rBoth.stdout}\nstderr:\n${rBoth.stderr}`);
  assert.match(rBoth.stderr, /装配层\/client\.external/, `[inject+external 共存] 期望 stderr 归因 client.external\nstderr:\n${rBoth.stderr}`);

  // 4. 反例：--upstream 下若 external 声明非法（如引用自身包名），直接判 exit 1，不对其发起无效 npm 查询
  const viewsBeforeBad = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
  const badUpstreamDir = createPluginFixture(t, {
    manifest: {
      name: '@deepseek-ai/dsh-self-ext',
      version: '1.0.0',
      dsh: { client: { platform: 'web', external: ['@deepseek-ai/dsh-self-ext'] } },
    },
    withCordis: false,
    upstreams: {},
  });
  const rBadUpstream = runSeamCli(['verify', '--root', badUpstreamDir, '--upstream', '0.4.0-rc.1'], { env });
  assert.equal(rBadUpstream.code, 1, `[--upstream 自引用] 期望 exit 1\nstdout:\n${rBadUpstream.stdout}\nstderr:\n${rBadUpstream.stderr}`);
  const viewsAfterBad = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).slice(viewsBeforeBad);
  assert.ok(
    !viewsAfterBad.some((l) => l.includes('dsh-self-ext')),
    `自引用非法时不得向 registry 查询自身包，实际新增日志：\n${viewsAfterBad.join('\n')}`,
  );

  // 5. 网络超时（非 E404/ETARGET）→ 必须归因未能完成验证 exit 2（不得栽赃为 exit 1 或放行 exit 0）
  const netDir = createPluginFixture(t, {
    manifest: {
      name: 'net-external',
      version: '1.0.0',
      dsh: { client: { platform: 'web', external: ['@deepseek-ai/dsh-client-timeout'] } },
    },
    withCordis: false,
    upstreams: {},
  });
  const rNet = runSeamCli(['verify', '--root', netDir, '--upstream', '0.4.0-rc.1'], { env });
  assert.equal(rNet.code, 2, `[网络超时] 期望 exit 2，实际 ${rNet.code}\nstdout:\n${rNet.stdout}\nstderr:\n${rNet.stderr}`);
});

test('2B --upstream 严格同版：传递闭包拉取(1 检出破坏)、静态引用缺包判 exit 1（不回退）、仅 package.json 声明缺包提示跳过(0)、宿主缺版(2) 与零残留清理', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-2b-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const tarStore = join(work, 'tars');
  mkdirSync(tarStore, { recursive: true });

  const sessionTar = join(tarStore, 'dsh-session-0.3.0-rc.1.tgz');
  const brandTar = join(tarStore, 'dsh-brand-0.3.0-rc.1.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-session',
    {
      version: '0.3.0-rc.1',
      manifest: { dependencies: { '@deepseek-ai/dsh-brand': '0.3.0-rc.1' } },
      dts: `import type { Context } from '@deepseek-ai/cordis';
import type { Brand } from '@deepseek-ai/dsh-brand';
export interface Session { id: string; title: string | undefined; brand: Brand; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
    },
    sessionTar,
  );
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-brand',
    { version: '0.3.0-rc.1', dts: `export interface Brand { name: string; }\n` },
    brandTar,
  );

  const binDir = createFakeNpmBin(t, {
    views: {
      '@deepseek-ai/dsh@next': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh@timeout': { status: 1, stderr: 'npm error code ETIMEDOUT\n' },
    },
    packs: {
      '@deepseek-ai/dsh-session@0.3.0-rc.1': sessionTar,
      '@deepseek-ai/dsh-brand@0.3.0-rc.1': brandTar,
    },
  });
  const envTmp = join(work, 'isolated-tmp');
  mkdirSync(envTmp, { recursive: true });
  const env = {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: envTmp,
    TMP: envTmp,
    TEMP: envTmp,
  };

  // 场景 A：静态引用了 @deepseek-ai/dsh-retired（目标版 0.3.0-rc.1 返回 ETARGET）→ 绝不回退本地，直接判 exit 1！
  const refMissing = createPluginFixture(t, {
    manifest: {
      name: 'ref-missing-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-retired': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-retired': { version: '0.2.2-rc.5', dts: `export interface Retired { x: string; }\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import type { Retired } from '@deepseek-ai/dsh-retired';
export function apply(ctx: Context, r: Retired) {
  console.log(r.x);
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
    },
  });
  const rRefMissing = runSeamCli(['verify', '--root', refMissing, '--upstream', 'next'], { env });
  assert.equal(rRefMissing.code, 1, rRefMissing.stderr + rRefMissing.stdout);
  assert.match(rRefMissing.stderr, /装配层\/上游缺包/);
  assert.match(rRefMissing.stderr, /@deepseek-ai\/dsh-retired/);

  // 场景 B：@deepseek-ai/dsh-unused 仅在 package.json 声明、未被静态耦合面引用 → 提示并跳过；
  // 静态耦合仅引用 dsh-session（传递拉取 dsh-brand）且 title 变为可空 → 检出 TS2322 (exit 1)
  const manifestOnlyUnused = createPluginFixture(t, {
    manifest: {
      name: 'unused-dep-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-unused': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': {
        version: '0.2.2-rc.5',
        dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; title: string; brand: { name: string }; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' {
  interface Context { sessions: SessionService; }
}
`,
      },
      '@deepseek-ai/dsh-unused': { version: '0.2.2-rc.5', dts: `export interface Unused {}\n` },
    },
    files: {
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (!s) return;
  console.log(s.brand.name);
  console.log(s.title);
}
`,
    },
  });
  const rUnused = runSeamCli(['verify', '--root', manifestOnlyUnused, '--upstream', 'next'], { env });
  assert.equal(rUnused.code, 1, rUnused.stderr + rUnused.stdout);
  assert.match(rUnused.stdout, /仅声明于 package\.json.*已跳过/);
  assert.match(rUnused.stderr, /非空约束/);
  assert.match(rUnused.stderr, /title/);

  // 改为只读受保护字段（兼容 0.3.0-rc.1）→ 仅 package.json 缺包跳过，整体 exit 0
  writeFileSync(
    join(manifestOnlyUnused, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (!s) return;
  console.log(s.brand.name);
  if (s.title) console.log(s.title);
}
`,
  );
  const rUnusedOk = runSeamCli(['verify', '--root', manifestOnlyUnused, '--upstream', 'next'], { env });
  assert.equal(rUnusedOk.code, 0, rUnusedOk.stderr + rUnusedOk.stdout);
  assert.match(rUnusedOk.stdout, /仅声明于 package\.json.*已跳过/);

  // 场景 C：宿主版本不存在 → exit 2；网络超时 → exit 2
  assert.equal(runSeamCli(['verify', '--root', manifestOnlyUnused, '--upstream', '9.9.9'], { env }).code, 2);
  assert.equal(runSeamCli(['verify', '--root', manifestOnlyUnused, '--upstream', 'timeout'], { env }).code, 2);

  // 临时目录全部清理（隔离 TMPDIR 下零残留）
  assert.deepEqual(readdirSync(envTmp), []);
});

test('prepareEnvironment：--types-root 非 dsh-* 基础包准确标注实际来源，且 SIGTERM 中断时自动清理临时目录', async (t) => {
  // 1. B9：本地缺失 @deepseek-ai/cordis、由 --types-root 兜底时 source 必须为 'types-root'；本地存在时为 'local'
  const typesRoot = createTypesRoot(t, {
    '@deepseek-ai/cordis': { version: '4.1.0', dts: `export interface Context {}\n` },
    '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
  });
  const noLocalCordis = createPluginFixture(t, {
    withCordis: false,
    upstreams: {},
    manifest: { name: 'no-local-cordis', version: '1.0.0', dsh: {} },
  });
  const envFromTypes = await prepareEnvironment({
    root: noLocalCordis,
    manifest: { name: 'no-local-cordis', version: '1.0.0', dsh: {} },
    packages: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session'],
    typesRoot,
  });
  try {
    const cordisEntry = envFromTypes.packages.find((p) => p.name === '@deepseek-ai/cordis');
    assert.equal(cordisEntry?.source, 'types-root', '非 dsh-* 基础包由 --types-root 兜底时应标注 types-root');
  } finally {
    envFromTypes.dispose();
  }

  const withLocalCordis = createPluginFixture(t, { withCordis: true, upstreams: {} });
  const envFromLocal = await prepareEnvironment({
    root: withLocalCordis,
    manifest: { name: 'with-local-cordis', version: '1.0.0', dsh: {} },
    packages: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session'],
    typesRoot,
  });
  try {
    const cordisEntry = envFromLocal.packages.find((p) => p.name === '@deepseek-ai/cordis');
    assert.equal(cordisEntry?.source, 'local', '非 dsh-* 基础包命中本地 node_modules 时应标注 local');
  } finally {
    envFromLocal.dispose();
  }

  // 2. B8②：子进程持有临时环境目录时收到 SIGTERM 必须自动清理临时目录（Windows 无 POSIX SIGTERM）
  if (process.platform !== 'win32') {
    const isoTmp = mkdtempSync(join(tmpdir(), 'dsh-seam-sig-'));
    t.after(() => rmSync(isoTmp, { recursive: true, force: true }));
    const envUrl = pathToFileURL(join(REPO_ROOT, 'payload', 'scripts', 'lib', 'env.mjs')).href;
    const script = `
      import { prepareEnvironment } from ${JSON.stringify(envUrl)};
      const env = await prepareEnvironment({
        root: ${JSON.stringify(withLocalCordis)},
        manifest: { name: 'sig', version: '1.0.0', dsh: {} },
        packages: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session'],
        typesRoot: ${JSON.stringify(typesRoot)},
      });
      console.log('READY:' + env.envRoot);
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TMPDIR: isoTmp, TMP: isoTmp, TEMP: isoTmp },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('READY:')) resolveReady(undefined);
      });
      child.on('exit', (code) => rejectReady(new Error(`child exited early: ${code}`)));
    });
    assert.ok(readdirSync(isoTmp).length > 0, '中断前临时目录应存在');
    child.kill('SIGTERM');
    const exitCode = await new Promise((res) => child.on('exit', (code) => res(code)));
    assert.equal(exitCode, 143);
    assert.deepEqual(readdirSync(isoTmp), [], '收到 SIGTERM 后应自动清理全部临时目录');
  }
});

test('verify --recursive --upstream 跨子包复用上游包缓存（零重复 npm pack）且零临时目录残留', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-rec-cache-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const tarStore = join(work, 'tars');
  mkdirSync(tarStore, { recursive: true });
  const sessionTar = join(tarStore, 'dsh-session-0.3.0-rc.1.tgz');
  const brandTar = join(tarStore, 'dsh-brand-0.3.0-rc.1.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-session',
    {
      version: '0.3.0-rc.1',
      manifest: { dependencies: { '@deepseek-ai/dsh-brand': '0.3.0-rc.1' } },
      dts: `import type { Context } from '@deepseek-ai/cordis';
import type { Brand } from '@deepseek-ai/dsh-brand';
export interface Session { id: string; brand: Brand; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }
`,
    },
    sessionTar,
  );
  buildFakeTarball(work, '@deepseek-ai/dsh-brand', { version: '0.3.0-rc.1', dts: `export interface Brand { name: string; }\n` }, brandTar);

  const mono = join(work, 'mono');
  mkdirSync(join(mono, 'packages', 'p1', 'src'), { recursive: true });
  mkdirSync(join(mono, 'packages', 'p2', 'src'), { recursive: true });
  writeFileSync(join(mono, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }));
  // 根部放置共享 node_modules（hoist）
  mkdirSync(join(mono, 'node_modules', '@deepseek-ai'), { recursive: true });
  symlinkSync(
    join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'cordis'),
    join(mono, 'node_modules', '@deepseek-ai', 'cordis'),
    'junction',
  );
  writeFakeUpstream(mono, '@deepseek-ai/dsh-session', {
    version: '0.2.2-rc.5',
    dts: `import type { Context } from '@deepseek-ai/cordis';
export interface Session { id: string; brand: { name: string }; }
export interface SessionService { get(id: string): Session | undefined; }
declare module '@deepseek-ai/cordis' { interface Context { sessions: SessionService; } }
`,
  });

  for (const name of ['p1', 'p2']) {
    const pDir = join(mono, 'packages', name);
    writeFileSync(
      join(pDir, 'package.json'),
      JSON.stringify({
        name,
        version: '1.0.0',
        type: 'module',
        devDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
      }),
    );
    writeFileSync(
      join(pDir, 'src', 'index.ts'),
      `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('${name}');
  if (s) console.log(s.brand.name);
}
`,
    );
  }

  const logFile = join(work, 'npm.log');
  const binDir = createFakeNpmBin(t, {
    logFile,
    views: { '@deepseek-ai/dsh@next': { status: 0, stdout: '"0.3.0-rc.1"\n' } },
    packs: {
      '@deepseek-ai/dsh-session@0.3.0-rc.1': sessionTar,
      '@deepseek-ai/dsh-brand@0.3.0-rc.1': brandTar,
    },
  });
  const envTmp = join(work, 'iso-tmp');
  mkdirSync(envTmp, { recursive: true });
  const env = {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: envTmp,
    TMP: envTmp,
    TEMP: envTmp,
  };

  const r = runSeamCli(['verify', '--recursive', '--root', mono, '--upstream', 'next'], { env });
  assert.equal(r.code, 0, r.stderr + r.stdout);

  const packLines = readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.startsWith('pack '));
  assert.equal(packLines.filter((l) => l === 'pack @deepseek-ai/dsh-session@0.3.0-rc.1').length, 1, 'dsh-session 应跨子包只 pack 一次');
  assert.equal(packLines.filter((l) => l === 'pack @deepseek-ai/dsh-brand@0.3.0-rc.1').length, 1, '传递依赖 dsh-brand 应跨子包只 pack 一次');
  assert.deepEqual(readdirSync(envTmp), [], '所有临时环境目录与缓存目录必须清理干净');
});

test('verify --upstream 并发拉取首个失败时立即中止在途任务，不拖住进程且零缓存目录残留', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-abort-cache-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const tarStore = join(work, 'tars');
  mkdirSync(tarStore, { recursive: true });
  const sessionTar = join(tarStore, 'dsh-session-0.3.0-rc.1.tgz');
  buildFakeTarball(work, '@deepseek-ai/dsh-session', { version: '0.3.0-rc.1', dts: DEFAULT_SESSION_DTS }, sessionTar);

  const dir = createPluginFixture(t, {
    manifest: {
      name: 'concurrent-abort-plugin',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-brand': '0.2.2-rc.5',
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-brand': { version: '0.2.2-rc.5', dts: `export interface Brand { name: string; }\n` },
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
    },
    files: {
      'src/index.ts': `import type {} from '@deepseek-ai/dsh-session';
import type { Brand } from '@deepseek-ai/dsh-brand';
export const b: Brand = { name: 'x' };
`,
    },
  });

  const binDir = createFakeNpmBin(t, {
    views: { '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' } },
    packs: {
      '@deepseek-ai/dsh-brand@0.3.0-rc.1': { status: 1, stderr: 'npm error code ECONNRESET\n' },
      '@deepseek-ai/dsh-session@0.3.0-rc.1': { tarball: sessionTar, delayMs: 8000 },
    },
  });
  const envTmp = join(work, 'iso-tmp');
  mkdirSync(envTmp, { recursive: true });
  const env = {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: envTmp,
    TMP: envTmp,
    TEMP: envTmp,
  };

  const startedAt = Date.now();
  const r = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.1'], { env });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(r.code, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /ECONNRESET/);
  assert.ok(elapsedMs < 6000, `首个失败后应立即中止在途任务，实际耗时 ${elapsedMs}ms`);
  assert.deepEqual(readdirSync(envTmp), [], '在途任务中止后隔离 TMPDIR 必须零残留');
});

test('装配层 2A / 8A：monorepo 子包与根 node_modules 跨层混装（含子包仅含 cordis 时）均按依赖环境未对齐判 exit 2', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-mono-lockstep-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 场景 1：子包安装 dsh-session@0.2.2-rc.5，monorepo 根部 hoist dsh-tools@0.2.2-rc.3（均满足 ^0.2.2-rc.3）
  const mono1 = join(work, 'mono-split');
  const p1 = join(mono1, 'packages', 'p1');
  mkdirSync(join(p1, 'src'), { recursive: true });
  writeFileSync(join(mono1, 'package.json'), JSON.stringify({ name: 'mono-split', private: true, workspaces: ['packages/*'] }));
  writeFakeUpstream(mono1, '@deepseek-ai/dsh-tools', { version: '0.2.2-rc.3', dts: `export interface Tool { id: string; }\n` });
  mkdirSync(join(p1, 'node_modules', '@deepseek-ai'), { recursive: true });
  symlinkSync(join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'cordis'), join(p1, 'node_modules', '@deepseek-ai', 'cordis'), 'junction');
  writeFakeUpstream(p1, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });
  writeFileSync(
    join(p1, 'package.json'),
    JSON.stringify({
      name: 'p1',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '^0.2.2-rc.3',
        '@deepseek-ai/dsh-tools': '^0.2.2-rc.3',
      },
    }),
  );
  writeFileSync(
    join(p1, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import type { Tool } from '@deepseek-ai/dsh-tools';
export function apply(ctx: Context, tool: Tool) {
  void ctx.sessions.get(tool.id);
}
`,
  );

  const rSplit = runSeamCli(['verify', '--root', p1]);
  assert.equal(rSplit.code, 2, rSplit.stderr + rSplit.stdout);
  assert.match(rSplit.stderr, /未能完成验证.*本地 node_modules/);

  // 场景 2：子包 node_modules/@deepseek-ai 中仅有 cordis，根部 node_modules 混装两个版本的 dsh-* → 不得因遇到 cordis 提前截断而放行
  const mono2 = join(work, 'mono-cordis-only');
  const p2 = join(mono2, 'packages', 'p2');
  mkdirSync(join(p2, 'src'), { recursive: true });
  writeFileSync(join(mono2, 'package.json'), JSON.stringify({ name: 'mono-cordis-only', private: true, workspaces: ['packages/*'] }));
  writeFakeUpstream(mono2, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });
  writeFakeUpstream(mono2, '@deepseek-ai/dsh-tools', { version: '0.2.2-rc.3', dts: `export interface Tool { id: string; }\n` });
  mkdirSync(join(p2, 'node_modules', '@deepseek-ai'), { recursive: true });
  symlinkSync(join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'cordis'), join(p2, 'node_modules', '@deepseek-ai', 'cordis'), 'junction');
  writeFileSync(
    join(p2, 'package.json'),
    JSON.stringify({
      name: 'p2',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '^0.2.2-rc.3',
        '@deepseek-ai/dsh-tools': '^0.2.2-rc.3',
      },
    }),
  );
  writeFileSync(
    join(p2, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  void ctx.sessions.get('1');
}
`,
  );

  const rCordisOnly = runSeamCli(['verify', '--root', p2]);
  assert.equal(rCordisOnly.code, 2, rCordisOnly.stderr + rCordisOnly.stdout);
  assert.match(rCordisOnly.stderr, /未能完成验证.*本地 node_modules/);
});

test('I5：manifest-only 包被上游目标包声明为缺失传递依赖时必须升级按传递依赖判 exit 2（不降级为 notice）', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-manifest-trans-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const tarStore = join(work, 'tars');
  mkdirSync(tarStore, { recursive: true });
  // 覆盖两种字典序：dsh-alpha < dsh-session 与 dsh-zebra > dsh-session
  const sessionTarAlpha = join(tarStore, 'dsh-session-alpha.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-session',
    {
      version: '0.3.0-rc.1',
      manifest: { dependencies: { '@deepseek-ai/dsh-alpha': '0.3.0-rc.1' } },
      dts: DEFAULT_SESSION_DTS,
    },
    sessionTarAlpha,
  );
  const sessionTarZebra = join(tarStore, 'dsh-session-zebra.tgz');
  buildFakeTarball(
    work,
    '@deepseek-ai/dsh-session',
    {
      version: '0.3.0-rc.2',
      manifest: { dependencies: { '@deepseek-ai/dsh-zebra': '0.3.0-rc.2' } },
      dts: DEFAULT_SESSION_DTS,
    },
    sessionTarZebra,
  );

  const dir = createPluginFixture(t, {
    manifest: {
      name: 'manifest-to-transitive',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.2.2-rc.5',
        '@deepseek-ai/dsh-alpha': '0.2.2-rc.5',
        '@deepseek-ai/dsh-zebra': '0.2.2-rc.5',
      },
    },
    upstreams: {
      '@deepseek-ai/dsh-session': { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS },
      '@deepseek-ai/dsh-alpha': { version: '0.2.2-rc.5', dts: `export interface Alpha { a: string; }\n` },
      '@deepseek-ai/dsh-zebra': { version: '0.2.2-rc.5', dts: `export interface Zebra { z: string; }\n` },
    },
    files: {
      // 源码仅静态引用 dsh-session；dsh-alpha 与 dsh-zebra 初始为 manifest-only
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
export function apply(ctx: Context) {
  const s = ctx.sessions.get('1');
  if (s) console.log(s.id);
}
`,
    },
  });

  const binDir = createFakeNpmBin(t, {
    views: {
      '@deepseek-ai/dsh@0.3.0-rc.1': { status: 0, stdout: '"0.3.0-rc.1"\n' },
      '@deepseek-ai/dsh@0.3.0-rc.2': { status: 0, stdout: '"0.3.0-rc.2"\n' },
    },
    packs: {
      '@deepseek-ai/dsh-session@0.3.0-rc.1': sessionTarAlpha,
      '@deepseek-ai/dsh-session@0.3.0-rc.2': sessionTarZebra,
      // dsh-alpha 与 dsh-zebra 在目标 registry 中均缺失（ETARGET）
    },
  });
  const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

  const rAlpha = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.1'], { env });
  assert.equal(rAlpha.code, 2, rAlpha.stderr + rAlpha.stdout);
  assert.match(rAlpha.stderr, /传递依赖 @deepseek-ai\/dsh-alpha 在 npm registry 中不存在/);

  const rZebra = runSeamCli(['verify', '--root', dir, '--upstream', '0.3.0-rc.2'], { env });
  assert.equal(rZebra.code, 2, rZebra.stderr + rZebra.stdout);
  assert.match(rZebra.stderr, /传递依赖 @deepseek-ai\/dsh-zebra 在 npm registry 中不存在/);
});

test('装配层 dsh.bundle.patch（6B）：合法字符串/数组/空数组(0)、格式非法(1)、缺失文件/目录(1)、路径或符号链接越界(1)', (t) => {
  // 1. 合法单文件字符串
  const okSingle = createPluginFixture(t, {
    manifest: { name: 'bundle-ok-single', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } },
    withCordis: false,
    upstreams: {},
    files: { 'cordis.patch.yml': '- insert:\n    - id: demo\n' },
  });
  const rSingle = runSeamCli(['verify', '--root', okSingle]);
  assert.equal(rSingle.code, 0, rSingle.stderr + rSingle.stdout);
  assert.match(rSingle.stdout, /bundle\.patch\(1\)/);

  // 2. 合法有序文件列表与空数组
  const okArray = createPluginFixture(t, {
    manifest: { name: 'bundle-ok-array', version: '1.0.0', dsh: { bundle: { patch: ['./a.patch.yml', 'patches/b.patch.yml'] } } },
    withCordis: false,
    upstreams: {},
    files: { 'a.patch.yml': '[]\n', 'patches/b.patch.yml': '[]\n' },
  });
  const rArray = runSeamCli(['verify', '--root', okArray]);
  assert.equal(rArray.code, 0, rArray.stderr + rArray.stdout);
  assert.match(rArray.stdout, /bundle\.patch\(2\)/);

  const okEmpty = createPluginFixture(t, {
    manifest: { name: 'bundle-ok-empty', version: '1.0.0', dsh: { bundle: { patch: [] } } },
    withCordis: false,
    upstreams: {},
  });
  assert.equal(runSeamCli(['verify', '--root', okEmpty]).code, 0);

  // 3. 字段格式非法（非字符串/非数组、空字符串、含空元素数组）→ exit 1
  for (const badPatch of [123, '', '   ', ['./a.yml', ''], ['./a.yml', 42]]) {
    const dir = createPluginFixture(t, {
      manifest: { name: 'bundle-bad-type', version: '1.0.0', dsh: { bundle: { patch: badPatch } } },
      withCordis: false,
      upstreams: {},
      files: { 'a.yml': '[]\n' },
    });
    const r = runSeamCli(['verify', '--root', dir]);
    assert.equal(r.code, 1, `expected exit 1 for ${JSON.stringify(badPatch)}: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /装配层\/bundle\.patch/);
  }

  // 4. 补丁文件不存在或指向目录 → exit 1
  const missingDir = createPluginFixture(t, {
    manifest: { name: 'bundle-missing', version: '1.0.0', dsh: { bundle: { patch: './missing.patch.yml' } } },
    withCordis: false,
    upstreams: {},
  });
  const rMissing = runSeamCli(['verify', '--root', missingDir]);
  assert.equal(rMissing.code, 1, rMissing.stderr + rMissing.stdout);
  assert.match(rMissing.stderr, /装配层\/bundle\.patch/);
  assert.match(rMissing.stderr, /不存在/);

  const dirTarget = createPluginFixture(t, {
    manifest: { name: 'bundle-dir-target', version: '1.0.0', dsh: { bundle: { patch: './patches' } } },
    withCordis: false,
    upstreams: {},
    files: { 'patches/keep.yml': '[]\n' },
  });
  const rDirTarget = runSeamCli(['verify', '--root', dirTarget]);
  assert.equal(rDirTarget.code, 1, rDirTarget.stderr + rDirTarget.stdout);
  assert.match(rDirTarget.stderr, /装配层\/bundle\.patch/);

  // 5. 相对路径越出插件包根目录或绝对路径 → exit 1
  const escapeDir = createPluginFixture(t, {
    manifest: { name: 'bundle-escape', version: '1.0.0', dsh: { bundle: { patch: '../outside.patch.yml' } } },
    withCordis: false,
    upstreams: {},
  });
  const rEscape = runSeamCli(['verify', '--root', escapeDir]);
  assert.equal(rEscape.code, 1, rEscape.stderr + rEscape.stdout);
  assert.match(rEscape.stderr, /装配层\/bundle\.patch/);
  assert.match(rEscape.stderr, /越出插件包根目录/);

  const absDir = createPluginFixture(t, {
    manifest: { name: 'bundle-abs', version: '1.0.0', dsh: { bundle: { patch: join(tmpdir(), 'abs.patch.yml') } } },
    withCordis: false,
    upstreams: {},
  });
  const rAbs = runSeamCli(['verify', '--root', absDir]);
  assert.equal(rAbs.code, 1, rAbs.stderr + rAbs.stdout);
  assert.match(rAbs.stderr, /装配层\/bundle\.patch/);

  // 6. 符号链接指向插件包外部 → exit 1（非 Windows 无权限环境）
  const outsideWork = mkdtempSync(join(tmpdir(), 'dsh-seam-outside-patch-'));
  t.after(() => rmSync(outsideWork, { recursive: true, force: true }));
  const outsideFile = join(outsideWork, 'outside.patch.yml');
  writeFileSync(outsideFile, '[]\n');
  const linkPkg = createPluginFixture(t, {
    manifest: { name: 'bundle-symlink-escape', version: '1.0.0', dsh: { bundle: { patch: './link.patch.yml' } } },
    withCordis: false,
    upstreams: {},
  });
  let linked = false;
  try {
    symlinkSync(outsideFile, join(linkPkg, 'link.patch.yml'));
    linked = true;
  } catch {
    // Windows 未开开发者模式时可能无文件软链权限
  }
  if (linked) {
    const rLink = runSeamCli(['verify', '--root', linkPkg]);
    assert.equal(rLink.code, 1, rLink.stderr + rLink.stdout);
    assert.match(rLink.stderr, /装配层\/bundle\.patch/);
    assert.match(rLink.stderr, /越出插件包根目录/);
  }
});
