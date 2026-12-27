// 基础模块机制测试：version / semver / args（含别名）/ locate / coupling v2 白名单与 schema。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { parseArgs } from '../../scripts/lib/args.mjs';
import { SCHEMA_VERSION, checkSchemaVersion, validateSnapshot } from '../../scripts/lib/coupling.mjs';
import { UnverifiedError, UsageError, worstExitCode } from '../../scripts/lib/errors.mjs';
import { locatePlugin, locateWorkspacePlugins, parsePnpmWorkspacePackages, toPosix } from '../../scripts/lib/locate.mjs';
import { isPluginManifest } from '../../scripts/lib/package-json.mjs';
import { compareVersions, isValidRange, parseVersion, satisfies } from '../../scripts/lib/semver.mjs';
import { collectImportedPackages } from '../../scripts/lib/sources.mjs';
import { createCompilerSession } from '../../scripts/lib/ts-compiler.mjs';
import { loadTypeScript } from '../../scripts/lib/ts-loader.mjs';
import { TOOL_VERSION } from '../../scripts/lib/version.mjs';
import { REPO_ROOT } from './helpers.mjs';

test('TOOL_VERSION 与根目录 package.json 保持一致，且 typescript 声明于运行期 dependencies', (t) => {
  const pkgFile = join(REPO_ROOT, 'package.json');
  if (!existsSync(pkgFile)) return t.skip('缺少仓库根目录 package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  assert.equal(TOOL_VERSION, pkg.version);
  assert.equal(typeof pkg.dependencies?.typescript, 'string', 'npx 零配置调用依赖工具侧 typescript 回退，必须声明于 dependencies');
});

test('worstExitCode 遵循 2 > 1 > 0 优先级', () => {
  assert.equal(worstExitCode([0, 0]), 0);
  assert.equal(worstExitCode([0, 1, 0]), 1);
  assert.equal(worstExitCode([1, 2, 0]), 2);
  assert.equal(worstExitCode([0, 2]), 2);
});

test('semver 解析、比较与 includePrerelease 范围判定', () => {
  const rc3 = parseVersion('0.2.2-rc.3');
  const rc5 = parseVersion('0.2.2-rc.5');
  const rel = parseVersion('0.2.2');
  const next0 = parseVersion('0.3.0-0');
  assert.ok(rc3 && rc5 && rel && next0);
  assert.equal(compareVersions(rc3, rc5), -1);
  assert.equal(compareVersions(rc5, rel), -1);
  assert.equal(compareVersions(rel, next0), -1);

  assert.equal(satisfies('0.2.2-rc.5', '>=0.2.2-rc.3 <0.3.0-0'), true);
  assert.equal(satisfies('0.2.3-alpha.3', '>=0.2.2-rc.3 <0.3.0-0'), true);
  assert.equal(satisfies('0.3.0-0', '>=0.2.2-rc.3 <0.3.0-0'), false);
  assert.equal(satisfies('0.2.2-rc.2', '>=0.2.2-rc.3 <0.3.0-0'), false);
  assert.equal(satisfies('4.1.0', '~4.1.0'), true);
  assert.equal(satisfies('4.2.0-alpha.1', '~4.1.0'), false);
  assert.equal(satisfies('1.2.0', '1.0.0 - 1.5.0'), true);
  assert.equal(satisfies('2.0.0', '^1.0.0 || ^2.0.0'), true);
  assert.equal(isValidRange('>=0.2.2-rc.3 <0.3.0-0'), true);
  assert.equal(isValidRange('not-a-range'), false);

  // 严格 SemVer 语法边界：拒绝 =/vv 前缀版本、数字预发布前导零、x-range 附带预发布与空 || 析取分支
  assert.ok(parseVersion('v1.0.0'));
  assert.equal(parseVersion('=1.0.0'), null);
  assert.equal(parseVersion('vv1.0.0'), null);
  assert.equal(parseVersion('v 1.0.0'), null);
  assert.equal(isValidRange('1.0.0-01'), false);
  assert.equal(isValidRange('1.0.0-01a'), true);
  assert.equal(isValidRange('1.0.0+..'), false);
  assert.equal(isValidRange('1.2.x-alpha'), false);
  assert.equal(isValidRange('>=0.2.0 || '), false);
  assert.equal(isValidRange('|| >=0.2.0'), false);
  assert.equal(isValidRange('>=0.2.0 || || >=0.3.0'), false);
});

test('args 参数校验：未知选项、别名冲突、互斥、依赖与缺值均抛 UsageError', () => {
  const spec = {
    options: {
      write: /** @type {const} */ ('boolean'),
      check: /** @type {const} */ ('boolean'),
      implicit: /** @type {const} */ ('boolean'),
      root: /** @type {const} */ ('string'),
      tsconfig: /** @type {const} */ ('string[]'),
    },
    aliases: { repo: 'root' },
    exclusive: [['write', 'check']],
    requires: { implicit: ['check'] },
  };
  assert.deepEqual(parseArgs('scan', ['--check', '--implicit', '--repo', 'foo', '--tsconfig', 'a.json', '--tsconfig=b.json'], spec).options, {
    check: true,
    implicit: true,
    root: 'foo',
    tsconfig: ['a.json', 'b.json'],
  });
  assert.throws(() => parseArgs('scan', ['--tsconfig'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--tsconfig='], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--root', 'a', '--repo', 'b'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--unknown'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--write', '--check'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--implicit'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--root'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['--write=true'], spec), UsageError);
  assert.throws(() => parseArgs('scan', ['extra-pos'], spec), UsageError);
});

test('isPluginManifest 与 locate 识别插件包、monorepo 引导提示与 workspace 展开', (t) => {
  assert.equal(isPluginManifest({ name: 'a' }), false);
  assert.equal(isPluginManifest({ name: 'a', dsh: null }), false);
  assert.equal(isPluginManifest({ name: 'a', engines: { dsh: '' } }), false);
  assert.equal(isPluginManifest({ name: 'a', engines: { dsh: '   ' } }), false);
  assert.equal(isPluginManifest({ name: 'a', dsh: {} }), true);
  assert.equal(isPluginManifest({ name: 'a', engines: { dsh: '>=0.2.0' } }), true);
  assert.equal(isPluginManifest({ name: 'a', devDependencies: { '@deepseek-ai/cordis': '4.1.0' } }), true);

  const dir = mkdtempSync(join(tmpdir(), 'dsh-loc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 普通非插件目录 → exit 2
  const plain = join(dir, 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, 'package.json'), JSON.stringify({ name: 'plain' }));
  assert.throws(() => locatePlugin(plain), UnverifiedError);

  // monorepo 根目录（含插件子包）→ exit 2 且提示 --recursive
  const mono = join(dir, 'mono');
  mkdirSync(join(mono, 'packages', 'p1'), { recursive: true });
  mkdirSync(join(mono, 'packages', 'util'), { recursive: true });
  mkdirSync(join(mono, 'packages', 'ignored'), { recursive: true });
  writeFileSync(join(mono, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }));
  writeFileSync(join(mono, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - '!packages/ignored'\n");
  writeFileSync(join(mono, 'packages', 'p1', 'package.json'), JSON.stringify({ name: 'p1', engines: { dsh: '>=0.2.0' } }));
  writeFileSync(join(mono, 'packages', 'util', 'package.json'), JSON.stringify({ name: 'util' }));
  writeFileSync(join(mono, 'packages', 'ignored', 'package.json'), JSON.stringify({ name: 'ignored', dsh: {} }));

  assert.throws(
    () => locatePlugin(mono),
    (err) => err instanceof UnverifiedError && /--recursive/.test(err.hint ?? '') && /packages\/p1/.test(err.message),
  );
  const ws = locateWorkspacePlugins(mono);
  assert.equal(ws.plugins.length, 1);
  assert.equal(ws.plugins[0].manifest.name, 'p1');
  assert.equal(ws.skipped.length, 1);

  assert.deepEqual(parsePnpmWorkspacePackages('packages: ["a/*", \'b/*\']\n', 'x'), ['a/*', 'b/*']);
  // YAML 规范允许块序列与父键同缩进（零缩进）
  assert.deepEqual(
    parsePnpmWorkspacePackages("packages:\n- 'packages/*'\n- '!packages/ignored'\nonlyBuiltDependencies:\n  - esbuild\n", 'x'),
    ['packages/*', '!packages/ignored'],
  );
  assert.throws(() => parsePnpmWorkspacePackages('packages:\n-\n', 'x'), UnverifiedError);

  // 复杂 workspace 展开：** / 中间通配 / !排除 / 流式 YAML / 去重
  const complexMono = join(dir, 'complex-mono');
  mkdirSync(complexMono, { recursive: true });
  writeFileSync(
    join(complexMono, 'package.json'),
    JSON.stringify({ name: 'complex-mono', private: true, workspaces: ['packages/**', 'apps/*/plugin'] }, null, 2),
  );
  writeFileSync(
    join(complexMono, 'pnpm-workspace.yaml'),
    'packages: ["packages/**", "!packages/ignored-plugin", "./packages/nested/p-alpha"]\n',
  );
  const mkPkg = (/** @type {string} */ rel, /** @type {Record<string, unknown>} */ pkg) => {
    const pkgDir = join(complexMono, ...rel.split('/'));
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkg, null, 2));
  };
  mkPkg('packages/nested/p-alpha', { name: 'p-alpha', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } });
  mkPkg('packages/p-manifest', { name: 'p-manifest', dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] } } });
  mkPkg('apps/web/plugin', { name: 'p-web', engines: { dsh: '>=0.2.0' } });
  mkPkg('packages/shared-util', { name: 'shared-util', version: '1.0.0' });
  mkPkg('packages/ignored-plugin', { name: 'p-ignored', dsh: {} });

  const complexWs = locateWorkspacePlugins(complexMono);
  assert.deepEqual(
    complexWs.plugins.map((p) => toPosix(relative(complexMono, p.root))),
    ['apps/web/plugin', 'packages/nested/p-alpha', 'packages/p-manifest'],
  );
  assert.deepEqual(
    complexWs.skipped.map((s) => toPosix(relative(complexMono, s))),
    ['packages/shared-util'],
  );
});

test('coupling v2 白名单与 schemaVersion 校验（旧版拒绝校验但允许 --write 迁移，新版对称拒绝）', () => {
  assert.equal(SCHEMA_VERSION, 2);

  /** @param {Record<string, unknown>} [overrides] */
  const fullSnapshot = (overrides = {}) => ({
    schemaVersion: 2,
    package: 'demo',
    upstream: { packages: [] },
    imports: [],
    declarationFiles: [],
    augmentations: [],
    anchoredAugmentations: [],
    injectedServices: [],
    contextProperties: { declared: [], undeclared: [] },
    hooks: [],
    fieldPaths: {},
    ...overrides,
  });

  const valid = validateSnapshot(
    fullSnapshot({
      fieldPaths: {
        'type:@deepseek-ai/cordis:Context': {
          anchor: { kind: 'type', module: '@deepseek-ai/cordis', name: 'Context' },
          paths: [{ steps: ['sessions'], nonNull: true, files: ['src/index.ts'] }],
        },
      },
    }),
  );
  assert.equal(valid.schemaVersion, 2);
  assert.deepEqual(valid.anchoredAugmentations, []);

  // 旧版 v1 或缺失 schemaVersion：校验/验证拒绝（exit 2），scan --write（allowLegacy: true）允许迁移
  assert.throws(() => validateSnapshot(fullSnapshot({ schemaVersion: 1 })), UnverifiedError);
  const noVersion = fullSnapshot();
  delete (/** @type {Record<string, unknown>} */ (noVersion).schemaVersion);
  assert.throws(() => validateSnapshot(noVersion), UnverifiedError);
  assert.equal(checkSchemaVersion({ schemaVersion: 1, fieldPaths: {} }, { allowLegacy: true }), 1);
  assert.equal(checkSchemaVersion({ fieldPaths: {} }, { allowLegacy: true }), 0);

  // 高版本 schemaVersion (> 2) → 无论是否 allowLegacy 均对称拒绝（exit 2）
  assert.throws(() => checkSchemaVersion({ schemaVersion: 3, fieldPaths: {} }), UnverifiedError);
  assert.throws(() => checkSchemaVersion({ schemaVersion: 3, fieldPaths: {} }, { allowLegacy: true }), UnverifiedError);

  // 任一必需顶层区块缺失 → 全部拒绝（exit 2），禁止静默回退为空
  for (const key of [
    'package',
    'upstream',
    'imports',
    'declarationFiles',
    'augmentations',
    'anchoredAugmentations',
    'injectedServices',
    'contextProperties',
    'hooks',
    'fieldPaths',
  ]) {
    const partial = /** @type {Record<string, unknown>} */ (fullSnapshot());
    delete partial[key];
    assert.throws(
      () => validateSnapshot(partial),
      (err) => err instanceof UnverifiedError && err.message.includes(key),
      `缺失 ${key} 应抛出 UnverifiedError`,
    );
  }

  // 嵌套必需字段缺失 → 同样拒绝（exit 2）
  assert.throws(() => validateSnapshot(fullSnapshot({ upstream: {} })), /upstream\.packages/);
  assert.throws(() => validateSnapshot(fullSnapshot({ contextProperties: { undeclared: [] } })), /contextProperties\.declared/);
  assert.throws(() => validateSnapshot(fullSnapshot({ contextProperties: { declared: [] } })), /contextProperties\.undeclared/);
  assert.throws(
    () =>
      validateSnapshot(
        fullSnapshot({
          contextProperties: { declared: [], undeclared: [{ name: 'foo', injected: false }] },
        }),
      ),
    /contextProperties\.undeclared\[0\]\.files/,
  );
  assert.throws(
    () => validateSnapshot(fullSnapshot({ hooks: [{ event: 'ready', declared: true }] })),
    /hooks\[0\]\.files/,
  );
  assert.throws(
    () =>
      validateSnapshot(
        fullSnapshot({
          fieldPaths: {
            'type:@deepseek-ai/cordis:Context': {
              anchor: { kind: 'type', module: '@deepseek-ai/cordis', name: 'Context' },
              paths: [{ steps: ['sessions'], files: ['src/index.ts'] }],
            },
          },
        }),
      ),
    /nonNull/,
  );
  assert.throws(
    () =>
      validateSnapshot(
        fullSnapshot({
          fieldPaths: {
            'type:@deepseek-ai/cordis:Context': {
              anchor: { kind: 'type', module: '@deepseek-ai/cordis', name: 'Context' },
              paths: [{ steps: ['sessions'], nonNull: true }],
            },
          },
        }),
      ),
    /files/,
  );
  assert.throws(() => validateSnapshot(fullSnapshot({ generator: { dshSeam: '0.2.0' } })), /generator\.typescript/);

  // 非法模块名注入 → exit 2
  assert.throws(
    () =>
      validateSnapshot(
        fullSnapshot({
          imports: ['@deepseek-ai/dsh-session"; process.exit(0); //'],
        }),
      ),
    UnverifiedError,
  );
  // 锚点键与 anchor 不一致 → exit 2
  assert.throws(
    () =>
      validateSnapshot(
        fullSnapshot({
          fieldPaths: {
            wrong: {
              anchor: { kind: 'type', module: '@deepseek-ai/cordis', name: 'Context' },
              paths: [{ steps: ['sessions'], nonNull: false, files: [] }],
            },
          },
        }),
      ),
    UnverifiedError,
  );
  // 路径越界 → exit 2
  assert.throws(() => validateSnapshot(fullSnapshot({ declarationFiles: ['../evil.d.ts'] })), UnverifiedError);
  assert.throws(() => validateSnapshot(fullSnapshot({ tsconfig: ['../evil.json'] })), UnverifiedError);
  assert.throws(() => validateSnapshot(fullSnapshot({ tsconfig: [] })), UnverifiedError);
  const withTsconfig = validateSnapshot(fullSnapshot({ tsconfig: ['tsconfig.build.json'] }));
  assert.deepEqual(withTsconfig.tsconfig, ['tsconfig.build.json']);
});

test('collectImportedPackages 基于 AST 提取所有上游包引用形态并忽略注释、普通字符串与 excludedModules', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-imp-ast-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const srcFile = join(dir, 'index.ts');
  const dtsFile = join(dir, 'ambient.d.ts');
  writeFileSync(
    srcFile,
    `// import '@deepseek-ai/dsh-comment';
/* require('@deepseek-ai/dsh-block-comment') */
import type { A } from '@deepseek-ai/dsh-static/sub';
export { B } from '@deepseek-ai/dsh-reexport';
import C = require('@deepseek-ai/dsh-equals');
export type D = import('@deepseek-ai/dsh-import-type/deep').T;
export async function load(name: string) {
  const plain = "@deepseek-ai/dsh-plain-string";
  const dyn = await import('@deepseek-ai/dsh-dynamic');
  const req1 = require('@deepseek-ai/dsh-require/sub');
  const req2 = require(name);
  const req3 = require('@deepseek-ai/dsh-two-args', 1);
  const excl = await import('@deepseek-ai/dsh-excluded');
  return [plain, dyn, req1, req2, req3, excl, C];
}
`,
  );
  writeFileSync(
    dtsFile,
    `declare module '@deepseek-ai/dsh-declared/extra' {
  export const ok: boolean;
}
declare module '@deepseek-ai/dsh-excluded' {
  export const skip: boolean;
}
`,
  );

  const compiler = createCompilerSession(loadTypeScript(dir));
  t.after(() => compiler.dispose());
  const pkgs = collectImportedPackages(compiler, [srcFile, dtsFile], new Set(['@deepseek-ai/dsh-excluded']));
  assert.deepEqual(pkgs, [
    '@deepseek-ai/dsh-declared',
    '@deepseek-ai/dsh-dynamic',
    '@deepseek-ai/dsh-equals',
    '@deepseek-ai/dsh-import-type',
    '@deepseek-ai/dsh-reexport',
    '@deepseek-ai/dsh-require',
    '@deepseek-ai/dsh-static',
  ]);
});
