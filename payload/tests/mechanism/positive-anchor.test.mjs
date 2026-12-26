// 正向锚合成仓基准（G8）与 workspace 发现器单源对齐（probe-loop ↔ locate.mjs）机制测试。
// 防止发现器退化为部分漏扫（0 < M' < M）或扫描器/表面解析退化为 0/0 空契约导致 routine 假绿。

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { locateWorkspacePlugins, toPosix } from '../../scripts/lib/locate.mjs';
import {
  DEFAULT_SESSION_DTS,
  REPO_ROOT,
  ROOT_CLI,
  buildFakeTarball,
  createFakeNpmBin,
  linkCordis,
  writeFakeUpstream,
} from './helpers.mjs';

const PROBE_LOOP_PATH = join(REPO_ROOT, 'ci', 'probe-loop.mjs');
const PROBE_HISTORY_PATH = join(REPO_ROOT, 'ci', 'probe-history.mjs');

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('SSOT 对齐：ci/probe-loop.mjs#workspacePluginDirs 与 locate.mjs 在 ** / 中间通配 / !排除 / 流式 YAML / 去重上完全一致', async (t) => {
  if (!existsSync(PROBE_LOOP_PATH)) return t.skip('缺少 ci/probe-loop.mjs');
  const mod = /** @type {{ workspacePluginDirs: (repo: string) => string[] }} */ (
    await import(pathToFileURL(PROBE_LOOP_PATH).href)
  );

  const root = mkdtempSync(join(tmpdir(), 'dsh-seam-ssot-ws-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 同时配置 package.json#workspaces 与 pnpm-workspace.yaml（含 **、中间通配、!排除、流式数组与重复项）
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'complex-mono',
        private: true,
        workspaces: ['packages/**', 'apps/*/plugin'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    `packages: ["packages/**", "!packages/ignored-plugin", "./packages/nested/p-alpha"]\n`,
  );

  const mkPkg = (/** @type {string} */ rel, /** @type {Record<string, unknown>} */ pkg) => {
    const dir = join(root, ...rel.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  };

  // M = 3 个应命中的插件子包（涵盖 3 种准入形态与多种目录深度）
  mkPkg('packages/nested/p-alpha', { name: 'p-alpha', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } });
  mkPkg('packages/p-manifest', { name: 'p-manifest', dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] } } });
  mkPkg('apps/web/plugin', { name: 'p-web', engines: { dsh: '>=0.2.0' } });
  // 1 个普通非插件子包（应被跳过）
  mkPkg('packages/shared-util', { name: 'shared-util', version: '1.0.0' });
  // 1 个被 ! 排除的插件子包（不应命中）
  mkPkg('packages/ignored-plugin', { name: 'p-ignored', dsh: {} });

  const expected = ['apps/web/plugin', 'packages/nested/p-alpha', 'packages/p-manifest'];
  const corePlugins = locateWorkspacePlugins(root).plugins.map((p) => toPosix(relative(root, p.root)));
  const ciPlugins = mod.workspacePluginDirs(root).map((p) => toPosix(relative(root, p)));

  assert.deepEqual(corePlugins, expected, '核心 locateWorkspacePlugins 应精确命中 M=3 个插件子包');
  assert.deepEqual(ciPlugins, corePlugins, 'ci/probe-loop.mjs#workspacePluginDirs 必须与核心 locate.mjs 发现结果逐项一致');

  // packages: ['.'] 反爬升根单包仓：workspacePluginDirs 应排除根自身（返回空数组以走单根模式）
  const singleRoot = mkdtempSync(join(tmpdir(), 'dsh-seam-ssot-dot-'));
  t.after(() => rmSync(singleRoot, { recursive: true, force: true }));
  writeFileSync(join(singleRoot, 'package.json'), JSON.stringify({ name: 'single', dsh: {} }));
  writeFileSync(join(singleRoot, 'pnpm-workspace.yaml'), "packages:\n  - '.'\n");
  assert.deepEqual(mod.workspacePluginDirs(singleRoot), []);
});

test('CI 正向锚合成仓基准（G8）：精确发现 M=2 插件子包、probe-history 三点矩阵检出 K=2 处真实破坏且适配后 FIXED=0', (t) => {
  if (!existsSync(PROBE_HISTORY_PATH)) return t.skip('缺少 ci/probe-history.mjs');

  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-pos-anchor-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const v1Dts = `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  title: string;
  status: 'open' | 'closed' | 'archived';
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

  // V2 引入两处跨子包真实破坏：1) 删除 Session.title；2) 从 Session.status 联合中删除 'archived'
  const v2Dts = `import type { Context } from '@deepseek-ai/cordis';
export interface Session {
  id: string;
  status: 'open' | 'closed';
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

  // 构建离线假 npm registry（V1 = 0.2.2-rc.5，V2 = 0.2.3-rc.1）
  const tgzDir = join(work, 'tgz');
  mkdirSync(tgzDir, { recursive: true });
  const tgzHostV1 = join(tgzDir, 'dsh-0.2.2-rc.5.tgz');
  const tgzHostV2 = join(tgzDir, 'dsh-0.2.3-rc.1.tgz');
  const tgzSessV1 = join(tgzDir, 'dsh-session-0.2.2-rc.5.tgz');
  const tgzSessV2 = join(tgzDir, 'dsh-session-0.2.3-rc.1.tgz');
  buildFakeTarball(join(work, 'pack-hv1'), '@deepseek-ai/dsh', { version: '0.2.2-rc.5', dts: 'export {};\n' }, tgzHostV1);
  buildFakeTarball(join(work, 'pack-hv2'), '@deepseek-ai/dsh', { version: '0.2.3-rc.1', dts: 'export {};\n' }, tgzHostV2);
  buildFakeTarball(join(work, 'pack-sv1'), '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: v1Dts }, tgzSessV1);
  buildFakeTarball(join(work, 'pack-sv2'), '@deepseek-ai/dsh-session', { version: '0.2.3-rc.1', dts: v2Dts }, tgzSessV2);

  const fakeBin = createFakeNpmBin(t, {
    views: {
      '@deepseek-ai/dsh@0.2.2-rc.5': { status: 0, stdout: '"0.2.2-rc.5"\n' },
      '@deepseek-ai/dsh@0.2.3-rc.1': { status: 0, stdout: '"0.2.3-rc.1"\n' },
    },
    packs: {
      '@deepseek-ai/dsh@0.2.2-rc.5': tgzHostV1,
      '@deepseek-ai/dsh@0.2.3-rc.1': tgzHostV2,
      '@deepseek-ai/dsh-session@0.2.2-rc.5': tgzSessV1,
      '@deepseek-ai/dsh-session@0.2.3-rc.1': tgzSessV2,
    },
  });

  // 搭建合成 git monorepo（位于 workspace/synth-mono，probe-history 直接复用其 git 历史与 node_modules）
  const wsDir = join(work, 'ws');
  const repo = join(wsDir, 'synth-mono');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'test']);
  git(repo, ['config', 'user.email', 'test@example.com']);

  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'synth-mono', private: true }, null, 2));
  writeFileSync(
    join(repo, 'pnpm-workspace.yaml'),
    "packages:\n  - 'packages/**'\n  - '!packages/ignored-plugin'\n",
  );

  // M = 2 个插件子包（含深层嵌套 packages/group/p-alpha 校验 ** 递归发现）+ 1 个非插件子包 + 1 个被排除子包
  const alphaDir = join(repo, 'packages', 'group', 'p-alpha');
  const betaDir = join(repo, 'packages', 'p-beta');
  const utilDir = join(repo, 'packages', 'shared-util');
  const ignoredDir = join(repo, 'packages', 'ignored-plugin');
  mkdirSync(join(alphaDir, 'src'), { recursive: true });
  mkdirSync(join(betaDir, 'src'), { recursive: true });
  mkdirSync(utilDir, { recursive: true });
  mkdirSync(ignoredDir, { recursive: true });

  writeFileSync(
    join(alphaDir, 'package.json'),
    JSON.stringify({ name: 'p-alpha', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }, null, 2),
  );
  writeFileSync(
    join(betaDir, 'package.json'),
    JSON.stringify({ name: 'p-beta', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }, null, 2),
  );
  writeFileSync(join(utilDir, 'package.json'), JSON.stringify({ name: 'shared-util', version: '1.0.0' }, null, 2));
  writeFileSync(
    join(ignoredDir, 'package.json'),
    JSON.stringify({ name: 'ignored-plugin', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }, null, 2),
  );

  // Commit P（适配前）：兼容 V1，但在 V2 上两子包各命中 1 处真实破坏（K = 2）
  writeFileSync(
    join(alphaDir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) {\n  const s = ctx.sessions.get('1');\n  if (s) console.log(s.title);\n}\n`,
  );
  writeFileSync(
    join(betaDir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) {\n  const s = ctx.sessions.get('2');\n  if (s && s.status === 'archived') console.log(s.id);\n}\n`,
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'P: compatible with 0.2.2-rc.5']);
  const commitP = git(repo, ['rev-parse', 'HEAD']);

  // Commit C_partial（半适配）：仅修复 p-alpha，p-beta 仍遗留 1 处破坏
  writeFileSync(
    join(alphaDir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) {\n  const s = ctx.sessions.get('1');\n  if (s) console.log(s.id);\n}\n`,
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'C_partial: adapt p-alpha only']);
  const commitPartial = git(repo, ['rev-parse', 'HEAD']);

  // Commit C_full（全适配）：同时修复 p-beta，V2 下两处破坏均消除（FIXED = ∅）
  writeFileSync(
    join(betaDir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) {\n  const s = ctx.sessions.get('2');\n  if (s && s.status === 'closed') console.log(s.id);\n}\n`,
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'C_full: adapt both p-alpha and p-beta to 0.2.3-rc.1']);
  const commitFull = git(repo, ['rev-parse', 'HEAD']);

  // 安装主仓本地依赖（cordis + V1 上游包），供 probe-history 软链进 worktree
  linkCordis(repo);
  writeFakeUpstream(repo, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: v1Dts });

  // 定量锚定下界 1：核心发现器精确发现 M = 2 个插件子包、跳过 shared-util、排除 ignored-plugin
  const discovered = locateWorkspacePlugins(repo);
  assert.deepEqual(
    discovered.plugins.map((p) => toPosix(relative(repo, p.root))),
    ['packages/group/p-alpha', 'packages/p-beta'],
  );
  assert.deepEqual(
    discovered.skipped.map((s) => toPosix(relative(repo, s))),
    ['packages/shared-util'],
  );

  const envTmp = mkdtempSync(join(tmpdir(), 'dsh-seam-pos-tmp-'));
  t.after(() => rmSync(envTmp, { recursive: true, force: true }));
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = {
    ...process.env,
    PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: envTmp,
    TMP: envTmp,
    TEMP: envTmp,
  };
  delete childEnv.NODE_TEST_CONTEXT;

  /**
   * @param {{ from: string, to: string, expect: string, expectNew?: number, expectMatch?: string[], recursive?: boolean, tsconfigs?: string[] }} histCase
   * @param {string} tag
   */
  const runProbeHistory = (histCase, tag) => {
    const listFile = join(work, `plugins-${tag}.json`);
    const reportFile = join(work, `report-${tag}.txt`);
    writeFileSync(
      listFile,
      JSON.stringify(
        {
          plugins: [
            {
              repo: 'https://example.invalid/org/synth-mono',
              level: 0,
              history: [
                {
                  from: histCase.from,
                  to: histCase.to,
                  dshFrom: '0.2.2-rc.5',
                  dshTo: '0.2.3-rc.1',
                  expect: histCase.expect,
                  ...(histCase.expectNew !== undefined ? { expectNew: histCase.expectNew } : {}),
                  ...(histCase.expectMatch !== undefined ? { expectMatch: histCase.expectMatch } : {}),
                  ...(histCase.recursive !== undefined ? { recursive: histCase.recursive } : {}),
                  ...(histCase.tsconfigs !== undefined ? { tsconfigs: histCase.tsconfigs } : {}),
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    const res = spawnSync(
      process.execPath,
      [PROBE_HISTORY_PATH, '--check', '--reuse-node-modules', '--list', listFile, '--workspace', wsDir, '--report', reportFile],
      { encoding: 'utf8', env: childEnv, timeout: 120_000 },
    );
    const report = existsSync(reportFile) ? readFileSync(reportFile, 'utf8') : '';
    return { code: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', report };
  };

  // 定量锚定下界 2（全适配正向锚）：expect "detected" + expectNew + expectMatch 通过，精确证明 NEW=2 (K>0) 与 FIXED=0
  const okDetected = runProbeHistory(
    { from: commitP, to: commitFull, expect: 'detected', expectNew: 2, expectMatch: ['title', 'archived'] },
    'detected',
  );
  assert.equal(okDetected.code, 0, okDetected.stderr + okDetected.stdout);
  assert.match(okDetected.report, /PASS\s+NEW=2 FIXED=0/);

  // 反向护栏 1（半适配必判失败）：遗留 1 处未修时断言 INCOMPLETE（NEW=2 FIXED=1）且 exit 1
  const failPartial = runProbeHistory({ from: commitP, to: commitPartial, expect: 'detected' }, 'partial');
  assert.equal(failPartial.code, 1, failPartial.stderr + failPartial.stdout);
  assert.match(failPartial.report, /INCOMPLETE\s+NEW=2 FIXED=1/);

  // 反向护栏 2（抗退化）：对存在 K=2 破坏的案例声明 expect "routine" 必须失败（exit 1）
  const failRoutine = runProbeHistory({ from: commitP, to: commitFull, expect: 'routine' }, 'routine');
  assert.equal(failRoutine.code, 1, failRoutine.stderr + failRoutine.stdout);
  assert.match(failRoutine.report, /VALIDATED\s+NEW=2 FIXED=0/);

  // 反向护栏 3（expectNew 数量失配必判失败）
  const failCount = runProbeHistory({ from: commitP, to: commitFull, expect: 'detected', expectNew: 1 }, 'count-mismatch');
  assert.equal(failCount.code, 1, failCount.stderr + failCount.stdout);
  assert.match(failCount.report, /expected NEW=1, got NEW=2/);

  // 反向护栏 4（expectMatch 关键词缺失必判失败）
  const failMatch = runProbeHistory(
    { from: commitP, to: commitFull, expect: 'detected', expectMatch: ['title', 'NONEXISTENT_ANCHOR'] },
    'match-missing',
  );
  assert.equal(failMatch.code, 1, failMatch.stderr + failMatch.stdout);
  assert.match(failMatch.report, /missing expected match\(es\) in NEW: NONEXISTENT_ANCHOR/);

  // 反向护栏 5（非法配置快速失败，不执行回放）
  const failBadRoutine = runProbeHistory({ from: commitP, to: commitFull, expect: 'routine', expectMatch: ['title'] }, 'bad-routine');
  assert.equal(failBadRoutine.code, 1);
  assert.match(failBadRoutine.report, /routine case cannot set expectMatch/);

  const failBadDetected = runProbeHistory({ from: commitP, to: commitFull, expect: 'detected', expectNew: 0 }, 'bad-detected');
  assert.equal(failBadDetected.code, 1);
  assert.match(failBadDetected.report, /detected case cannot set expectNew=0/);

  const failConflict = runProbeHistory(
    { from: commitP, to: commitFull, expect: 'detected', recursive: true, tsconfigs: ['tsconfig.json'] },
    'bad-conflict',
  );
  assert.equal(failConflict.code, 1);
  assert.match(failConflict.report, /recursive=true and tsconfigs are mutually exclusive/);
});

test('5A 分流对齐：probeRepo(L0) 支持纯清单插件与非 hoist monorepo 完整闭环，并准确区分缺依赖 skip 与非插件 skip', async (t) => {
  if (!existsSync(PROBE_LOOP_PATH) || !existsSync(ROOT_CLI)) return t.skip('缺少 ci/probe-loop.mjs 或 cli.mjs');
  const mod = /** @type {{ probeRepo: (repo: string, cli: string, level?: number) => { row: string[], failures: string[], notes: string[] } }} */ (
    await import(pathToFileURL(PROBE_LOOP_PATH).href)
  );

  const mkGitDir = (/** @type {string} */ prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.name', 'test']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    return dir;
  };

  // 1. 纯清单插件（只含 dsh.client.inject，天生无 node_modules/@deepseek-ai）→ 必须走完 L0 六步闭环且复原干净
  const manifestOnly = mkGitDir('dsh-seam-5a-manifest-');
  writeFileSync(
    join(manifestOnly, 'package.json'),
    JSON.stringify(
      {
        name: 'manifest-only-plugin',
        version: '1.0.0',
        dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] } },
      },
      null,
      2,
    ),
  );
  git(manifestOnly, ['add', '.']);
  git(manifestOnly, ['commit', '-m', 'init']);
  const rManifest = mod.probeRepo(manifestOnly, ROOT_CLI, 0);
  assert.deepEqual(rManifest.failures, []);
  assert.equal(rManifest.row[1], 'probed', `纯清单插件应跑通 L0 闭环，实得: ${JSON.stringify(rManifest.row)}`);
  assert.match(rManifest.row[2], /无 TypeScript 源码耦合面/);
  assert.equal(existsSync(join(manifestOnly, 'coupling.json')), false, 'L0 闭环结束后必须清理新建的 coupling.json');

  // 2. 非 hoist 的 monorepo（根目录无 node_modules，依赖装在子包 packages/p-sub/node_modules）→ 走完 recursive L0 闭环
  const nonHoist = mkGitDir('dsh-seam-5a-nonhoist-');
  const subDir = join(nonHoist, 'packages', 'p-sub');
  mkdirSync(join(subDir, 'src'), { recursive: true });
  writeFileSync(join(nonHoist, '.gitignore'), '**/node_modules/\n');
  writeFileSync(join(nonHoist, 'package.json'), JSON.stringify({ name: 'non-hoist-mono', private: true, workspaces: ['packages/*'] }, null, 2));
  writeFileSync(
    join(subDir, 'package.json'),
    JSON.stringify({ name: 'p-sub', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }, null, 2),
  );
  writeFileSync(
    join(subDir, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) { const s = ctx.sessions.get('1'); if (s) console.log(s.title); }\n`,
  );
  git(nonHoist, ['add', '.']);
  git(nonHoist, ['commit', '-m', 'init']);
  linkCordis(subDir);
  writeFakeUpstream(subDir, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });

  const rNonHoist = mod.probeRepo(nonHoist, ROOT_CLI, 0);
  assert.deepEqual(rNonHoist.failures, []);
  assert.equal(rNonHoist.row[1], 'probed*', `非 hoist monorepo 应走 --recursive 闭环，实得: ${JSON.stringify(rNonHoist.row)}`);
  assert.equal(existsSync(join(subDir, 'coupling.json')), false);

  // 3. 声明了 @deepseek-ai/* 依赖但未装 node_modules → skip 且明确标明缺依赖
  const missingDeps = mkGitDir('dsh-seam-5a-missing-');
  writeFileSync(
    join(missingDeps, 'package.json'),
    JSON.stringify({ name: 'missing-deps-plugin', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }, null, 2),
  );
  git(missingDeps, ['add', '.']);
  git(missingDeps, ['commit', '-m', 'init']);
  const rMissing = mod.probeRepo(missingDeps, ROOT_CLI, 0);
  assert.deepEqual(rMissing.failures, []);
  assert.equal(rMissing.row[1], 'skip');
  assert.match(rMissing.row[2], /missing node_modules\/@deepseek-ai/);

  // 4. 非 DSH 插件目录（无依赖、无 dsh/engines.dsh、无插件子包）→ skip 且明确标明非插件包
  const nonPlugin = mkGitDir('dsh-seam-5a-plain-');
  writeFileSync(join(nonPlugin, 'package.json'), JSON.stringify({ name: 'plain-lib', version: '1.0.0' }, null, 2));
  git(nonPlugin, ['add', '.']);
  git(nonPlugin, ['commit', '-m', 'init']);
  const rPlain = mod.probeRepo(nonPlugin, ROOT_CLI, 0);
  assert.deepEqual(rPlain.failures, []);
  assert.equal(rPlain.row[1], 'skip');
  assert.match(rPlain.row[2], /not a DSH plugin package/);
});

test('L0 基线与戳记后 verify 进程被中止时显式判红（不误报 diverged 且复原临时快照）', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows 无 POSIX SIGKILL');
  if (!existsSync(PROBE_LOOP_PATH)) return t.skip('缺少 ci/probe-loop.mjs');
  const mod = /** @type {{ probeRepo: (repo: string, cli: string, level?: number) => { row: string[], failures: string[], notes: string[] } }} */ (
    await import(pathToFileURL(PROBE_LOOP_PATH).href)
  );

  // 纯清单插件夹具：能通过 L0 准入，且不依赖 node_modules
  const repo = mkdtempSync(join(tmpdir(), 'dsh-seam-baseline-aborted-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify(
      { name: 'manifest-only-plugin', version: '1.0.0', dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-layout'] } } },
      null,
      2,
    ),
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);

  // 1. L0 基线 verify 同步写出一条裁决行后被信号杀死 → 判基线不可用，不进入第 5 步比较
  const fakeDir = mkdtempSync(join(tmpdir(), 'dsh-seam-baseline-aborted-cli-'));
  t.after(() => rmSync(fakeDir, { recursive: true, force: true }));
  const baselineKillCli = join(fakeDir, 'baseline-kill.mjs');
  writeFileSync(
    baselineKillCli,
    [
      "import { writeSync } from 'node:fs';",
      "if (process.argv[2] === 'verify') {",
      "  writeSync(1, '✓ 装配层检查通过\\n');",
      "  process.kill(process.pid, 'SIGKILL');",
      '}',
      '',
    ].join('\n'),
  );

  const rBase = mod.probeRepo(repo, baselineKillCli, 0);
  assert.equal(rBase.failures.length, 1, JSON.stringify(rBase.failures));
  assert.match(rBase.failures[0], /\[baseline\]: 基线 verify 被中止（SIGKILL），基线不可用$/);
  assert.equal(rBase.row[1], 'FAILED');
  assert.equal(rBase.row[2], 'baseline verify');

  // 2. L0 第 5 步 verify stamped 输出半截裁决行后被杀 → 报「被中止」而非误报 diverged，且第 6 步清理临时 coupling.json
  const stampedKillCli = join(fakeDir, 'stamped-kill.mjs');
  const stampedPayload = JSON.stringify({
    schemaVersion: 2,
    generator: { dshSeam: '0.2.0', typescript: '6.0.3' },
    generatedAt: '2026-12-24T00:00:00.000Z',
  });
  writeFileSync(
    stampedKillCli,
    [
      "import { existsSync, writeFileSync, writeSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const cmd = process.argv[2];",
      "const flagIdx = process.argv.includes('--root') ? process.argv.indexOf('--root') : process.argv.indexOf('--repo');",
      "const root = process.argv[flagIdx + 1];",
      "const snap = join(root, 'coupling.json');",
      "if (cmd === 'verify') {",
      "  writeSync(1, '✓ 装配层检查通过\\n');",
      "  if (existsSync(snap)) process.kill(process.pid, 'SIGKILL');",
      "} else if (cmd === 'scan' && process.argv.includes('--write')) {",
      `  if (existsSync(snap)) { writeSync(1, '✓ coupling.json 已是最新\\n'); }`,
      `  else { writeFileSync(snap, ${JSON.stringify(stampedPayload)}); writeSync(1, '✓ 已写入 coupling.json\\n'); }`,
      "} else if (cmd === 'scan' && process.argv.includes('--check')) {",
      "  writeSync(1, '✓ coupling.json 与源码同步\\n');",
      '}',
      '',
    ].join('\n'),
  );

  const rStamped = mod.probeRepo(repo, stampedKillCli, 0);
  assert.equal(rStamped.failures.length, 1, JSON.stringify(rStamped.failures));
  assert.match(rStamped.failures[0], /\[verify stamped\]: stamped verify 被中止（SIGKILL）/);
  assert.doesNotMatch(rStamped.failures[0], /diverged from baseline/);
  assert.equal(rStamped.row[1], 'FAILED');
  assert.match(rStamped.row[2], /^verify stamped: stamped verify 被中止（SIGKILL）/);
  assert.equal(rStamped.row[3], '✖');
  assert.equal(existsSync(join(repo, 'coupling.json')), false, '第 6 步必须清理临时 coupling.json');
});

test('probeRepo 支持显式 recursive: false（根自身为插件且含 workspace 子包）与多 tsconfigs 透传', async (t) => {
  if (!existsSync(PROBE_LOOP_PATH) || !existsSync(ROOT_CLI)) return t.skip('缺少 ci/probe-loop.mjs 或 cli.mjs');
  const mod = /** @type {{ probeRepo: (repo: string, cli: string, level?: number, options?: { recursive?: boolean, tsconfigs?: string[] }) => { row: string[], failures: string[], notes: string[] } }} */ (
    await import(pathToFileURL(PROBE_LOOP_PATH).href)
  );

  const mkGitDir = (/** @type {string} */ prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.name', 'test']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    return dir;
  };

  // 1. 根本身是插件，同时 pnpm-workspace.yaml 包含 vendor 子包（模拟 dsh-TUI）
  const rootWithVendor = mkGitDir('dsh-seam-root-vendor-');
  const vendorSub = join(rootWithVendor, 'vendor', 'sub');
  mkdirSync(join(rootWithVendor, 'src'), { recursive: true });
  mkdirSync(vendorSub, { recursive: true });
  writeFileSync(join(rootWithVendor, '.gitignore'), 'node_modules/\n');
  writeFileSync(
    join(rootWithVendor, 'package.json'),
    JSON.stringify(
      { name: 'root-plugin', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } },
      null,
      2,
    ),
  );
  writeFileSync(join(rootWithVendor, 'pnpm-workspace.yaml'), "packages:\n  - 'vendor/*'\n");
  writeFileSync(
    join(rootWithVendor, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) { const s = ctx.sessions.get('1'); if (s) console.log(s.title); }\n`,
  );
  writeFileSync(join(vendorSub, 'package.json'), JSON.stringify({ name: 'vendor-sub', version: '1.0.0', dsh: {} }, null, 2));
  git(rootWithVendor, ['add', '.']);
  git(rootWithVendor, ['commit', '-m', 'init']);
  linkCordis(rootWithVendor);
  writeFakeUpstream(rootWithVendor, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });

  // 默认自动发现走 --recursive（probed*）
  const rAuto = mod.probeRepo(rootWithVendor, ROOT_CLI, 0);
  assert.deepEqual(rAuto.failures, []);
  assert.equal(rAuto.row[1], 'probed*', `默认应自动识别 workspace 子包走 recursive，实得: ${JSON.stringify(rAuto.row)}`);

  // 显式 recursive: false 强制只扫根插件单包（probed）且复原干净
  const rSingle = mod.probeRepo(rootWithVendor, ROOT_CLI, 0, { recursive: false });
  assert.deepEqual(rSingle.failures, []);
  assert.equal(rSingle.row[1], 'probed', `recursive=false 应走单根包闭环，实得: ${JSON.stringify(rSingle.row)}`);
  assert.equal(existsSync(join(rootWithVendor, 'coupling.json')), false);

  // 2. 多 tsconfig 仓（模拟 dsh-connect-workbuddy：根 tsconfig 排除 src/client，由 tsconfig.client.json 覆盖）
  const multiTs = mkGitDir('dsh-seam-multi-ts-');
  mkdirSync(join(multiTs, 'src', 'server'), { recursive: true });
  mkdirSync(join(multiTs, 'src', 'client'), { recursive: true });
  writeFileSync(join(multiTs, '.gitignore'), 'node_modules/\n');
  writeFileSync(
    join(multiTs, 'package.json'),
    JSON.stringify(
      { name: 'multi-ts-plugin', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } },
      null,
      2,
    ),
  );
  writeFileSync(
    join(multiTs, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true }, include: ['src/server'] }, null, 2),
  );
  writeFileSync(
    join(multiTs, 'tsconfig.client.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true }, include: ['src/client'] }, null, 2),
  );
  writeFileSync(join(multiTs, 'src', 'server', 'index.ts'), 'export const serverReady = true;\n');
  writeFileSync(
    join(multiTs, 'src', 'client', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function useTitle(ctx: Context) { const s = ctx.sessions.get('1'); return s ? s.title : ''; }\n`,
  );
  git(multiTs, ['add', '.']);
  git(multiTs, ['commit', '-m', 'init']);
  linkCordis(multiTs);
  writeFakeUpstream(multiTs, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });

  const rMulti = mod.probeRepo(multiTs, ROOT_CLI, 0, { tsconfigs: ['tsconfig.json', 'tsconfig.client.json'] });
  assert.deepEqual(rMulti.failures, []);
  assert.equal(rMulti.row[1], 'probed', `多 tsconfig 仓应跑通 L0 闭环，实得: ${JSON.stringify(rMulti.row)}`);
  assert.equal(existsSync(join(multiTs, 'coupling.json')), false);

  // 3. recursive: true 与 tsconfigs 互斥判红
  const rConflict = mod.probeRepo(multiTs, ROOT_CLI, 0, { recursive: true, tsconfigs: ['tsconfig.json'] });
  assert.equal(rConflict.row[1], 'FAILED');
  assert.equal(rConflict.failures.length, 1);
  assert.match(rConflict.failures[0], /recursive 与 tsconfigs 互斥/);
});
