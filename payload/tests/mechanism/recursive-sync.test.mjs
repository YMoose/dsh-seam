// --recursive 编排、根 CLI 裁剪（仅 scan / verify / sync）与 sync [--update] 机制测试。

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SESSION_DTS,
  REPO_ROOT,
  ROOT_CLI,
  createPluginFixture,
  linkCordis,
  runSeamCli,
  writeFakeUpstream,
} from './helpers.mjs';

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
  });
}

/**
 * 创建临时 git 仓库并做一次初始提交。
 * @param {{ after: (fn: () => void) => void }} t
 * @param {string} prefix
 */
function createGitRepo(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  return dir;
}

/**
 * 复制一个干净的 dsh-seam 源仓（含已提交的 payload/），用于离线测试 sync 与 sync --update。
 * @param {{ after: (fn: () => void) => void }} t
 * @param {string} toolVersion
 */
function createCleanSourceRepo(t, toolVersion) {
  const dir = createGitRepo(t, 'dsh-seam-src-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-seam', version: toolVersion, type: 'module' }, null, 2));
  cpSync(join(REPO_ROOT, 'payload', 'scripts'), join(dir, 'payload', 'scripts'), { recursive: true });
  cpSync(join(REPO_ROOT, 'payload', 'tests', 'seam'), join(dir, 'payload', 'tests', 'seam'), { recursive: true });
  writeFileSync(join(dir, 'payload', 'scripts', 'lib', 'version.mjs'), `export const TOOL_VERSION = ${JSON.stringify(toolVersion)};\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', `release ${toolVersion}`]);
  return dir;
}

test('CLI 命令面收窄：移除的旧命令（baseline/bump/check/outdated/compat）一律 exit 2', (t) => {
  if (!existsSync(ROOT_CLI)) return t.skip('缺少仓库根目录 cli.mjs');
  for (const legacy of ['baseline', 'bump', 'check', 'outdated', 'compat']) {
    const r = runSeamCli([legacy], { bin: ROOT_CLI });
    assert.equal(r.code, 2, `旧命令 ${legacy} 应被拒绝并返回 exit 2`);
  }
  assert.equal(runSeamCli(['--help'], { bin: ROOT_CLI }).code, 0);
});

test('--recursive 发现表、0 目标(2)、monorepo 根未加 --recursive 引导(2) 与多包退出码聚合(2 > 1 > 0)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-seam-mono-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 搭建 monorepo（依赖提升在根目录 node_modules）
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }, null, 2));
  linkCordis(root);
  writeFakeUpstream(root, '@deepseek-ai/dsh-session', { version: '0.2.2-rc.5', dts: DEFAULT_SESSION_DTS });

  // 子包 1：兼容插件 (0)
  const pOk = join(root, 'packages', 'p-ok');
  mkdirSync(join(pOk, 'src'), { recursive: true });
  writeFileSync(
    join(pOk, 'package.json'),
    JSON.stringify({ name: 'p-ok', version: '1.0.0', devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' } }),
  );
  writeFileSync(
    join(pOk, 'src', 'index.ts'),
    `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) { const s = ctx.sessions.get('1'); if (s) console.log(s.title); }\n`,
  );

  // 子包 2：普通非插件包（应被跳过并在发现表列出）
  const pUtil = join(root, 'packages', 'p-util');
  mkdirSync(pUtil, { recursive: true });
  writeFileSync(join(pUtil, 'package.json'), JSON.stringify({ name: 'p-util', version: '1.0.0' }));

  // monorepo 根未加 --recursive → exit 2 且列出检测到的插件子包路径与 --recursive 提示
  const noRec = runSeamCli(['verify', '--root', root]);
  assert.equal(noRec.code, 2);
  assert.match(noRec.stderr, /--recursive/);
  assert.match(noRec.stderr, /packages\/p-ok/);

  // 仅 1 个正常插件子包 → scan --write --recursive 与 verify --recursive 均返回 0，且打印发现表（含跳过子包）
  const scanW = runSeamCli(['scan', '--write', '--recursive', '--root', root]);
  assert.equal(scanW.code, 0, scanW.stderr + scanW.stdout);
  assert.match(scanW.stdout, /p-ok/);
  assert.match(scanW.stdout, /p-util.*跳过/);
  assert.equal(existsSync(join(pOk, 'coupling.json')), true);

  const verOk = runSeamCli(['verify', '--recursive', '--root', root]);
  assert.equal(verOk.code, 0, verOk.stderr + verOk.stdout);
  assert.match(verOk.stdout, /==> verify packages\/p-ok/);

  // 新增子包 3：engines.dsh 不兼容 → 聚合 0 + 1 = 1
  const pFail = join(root, 'packages', 'p-fail');
  mkdirSync(pFail, { recursive: true });
  writeFileSync(
    join(pFail, 'package.json'),
    JSON.stringify({
      name: 'p-fail',
      version: '1.0.0',
      engines: { dsh: '>=9.0.0' },
      devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
    }),
  );
  const ver1 = runSeamCli(['verify', '--recursive', '--root', root]);
  assert.equal(ver1.code, 1, ver1.stderr + ver1.stdout);
  assert.match(ver1.stderr, /engines\.dsh/);

  // 新增子包 4：损坏的 coupling.json → 聚合 0 + 1 + 2 = 2（2 > 1 > 0）
  const pBroken = join(root, 'packages', 'p-broken');
  mkdirSync(pBroken, { recursive: true });
  writeFileSync(join(pBroken, 'package.json'), JSON.stringify({ name: 'p-broken', version: '1.0.0', dsh: {} }));
  writeFileSync(join(pBroken, 'coupling.json'), '{ broken json');
  const ver2 = runSeamCli(['verify', '--recursive', '--root', root]);
  assert.equal(ver2.code, 2, ver2.stderr + ver2.stdout);

  // 0 个插件子包的 workspace → exit 2
  const emptyWs = mkdtempSync(join(tmpdir(), 'dsh-seam-empty-ws-'));
  t.after(() => rmSync(emptyWs, { recursive: true, force: true }));
  mkdirSync(join(emptyWs, 'packages', 'plain'), { recursive: true });
  writeFileSync(join(emptyWs, 'package.json'), JSON.stringify({ name: 'empty', workspaces: ['packages/*'] }));
  writeFileSync(join(emptyWs, 'packages', 'plain', 'package.json'), JSON.stringify({ name: 'plain' }));
  assert.equal(runSeamCli(['scan', '--recursive', '--root', emptyWs]).code, 2);
  assert.equal(runSeamCli(['verify', '--recursive', '--root', emptyWs]).code, 2);

  // pnpm-workspace.yaml 的 packages: ['.'] 声明根单包也支持 --recursive
  const pnpmDot = createPluginFixture(t, {
    files: {
      'pnpm-workspace.yaml': "packages:\n  - '.'\n",
      'src/index.ts': `import type { Context } from '@deepseek-ai/cordis';\nimport type {} from '@deepseek-ai/dsh-session';\nexport function apply(ctx: Context) { void ctx.sessions.get('1'); }\n`,
    },
  });
  const rDot = runSeamCli(['verify', '--recursive', '--root', pnpmDot]);
  assert.equal(rDot.code, 0, rDot.stderr + rDot.stdout);
});

test('sync 单向同步：仅同步 scripts/ 与 tests/seam/、不写 .dsh-seam.json、清理废弃文件不碰用户脚本、拦截脏工作区与非 Git 目录', (t) => {
  if (!existsSync(ROOT_CLI)) return t.skip('缺少仓库根目录 cli.mjs');

  const source = createCleanSourceRepo(t, '0.2.0');

  // 1. 非 Git 目录 → exit 2
  const nonGit = mkdtempSync(join(tmpdir(), 'dsh-seam-nongit-'));
  t.after(() => rmSync(nonGit, { recursive: true, force: true }));
  assert.equal(runSeamCli(['sync', '--into', nonGit, '--source', source], { bin: ROOT_CLI }).code, 2);

  // 2. 干净消费 Git 仓（含自有脚本与旧版废弃文件）→ 同步成功，废弃文件被清，自有脚本保留，无 .dsh-seam.json 且无 mechanism 测试
  const consumer = createGitRepo(t, 'dsh-seam-consumer-');
  mkdirSync(join(consumer, 'scripts', 'lib'), { recursive: true });
  mkdirSync(join(consumer, 'tests', 'seam'), { recursive: true });
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0', type: 'module' }));
  writeFileSync(join(consumer, 'scripts', 'my-custom.mjs'), 'console.log("keep me");\n');
  writeFileSync(join(consumer, 'scripts', 'lib', 'obsolete.mjs'), 'export const old = 1;\n');
  writeFileSync(join(consumer, 'tests', 'seam', 'engine.ts'), '// legacy file\n');
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'init']);

  const s1 = runSeamCli(['sync', '--into', consumer, '--source', source], { bin: ROOT_CLI });
  assert.equal(s1.code, 0, s1.stderr + s1.stdout);
  assert.equal(existsSync(join(consumer, 'scripts', 'dsh-seam.mjs')), true);
  assert.equal(existsSync(join(consumer, 'scripts', 'lib', 'version.mjs')), true);
  assert.equal(existsSync(join(consumer, 'tests', 'seam', 'index.mjs')), true);
  assert.equal(existsSync(join(consumer, 'tests', 'seam', 'index.d.mts')), true);
  assert.equal(existsSync(join(consumer, '.dsh-seam.json')), false, '不应写入 .dsh-seam.json');
  assert.equal(existsSync(join(consumer, 'tests', 'mechanism')), false, '不应同步 mechanism 测试');
  assert.equal(existsSync(join(consumer, 'scripts', 'lib', 'obsolete.mjs')), false, 'scripts/lib/ 中废弃同步文件应被清理');
  assert.equal(existsSync(join(consumer, 'tests', 'seam', 'engine.ts')), false, 'tests/seam/ 中旧文件应被清理');
  assert.equal(existsSync(join(consumer, 'scripts', 'my-custom.mjs')), true, '用户自有脚本不得被触碰');

  // 3. 目标同步路径存在未提交修改 → 拒绝覆盖（exit 2）
  const sDirtyConsumer = runSeamCli(['sync', '--into', consumer, '--source', source], { bin: ROOT_CLI });
  assert.equal(sDirtyConsumer.code, 2);
  assert.match(sDirtyConsumer.stderr, /未提交修改/);

  // 提交消费仓改动；在其他非受管路径有脏文件不应误拦 sync
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'sync 0.2.0']);
  writeFileSync(join(consumer, 'README.md'), 'unrelated dirty edit\n');
  const sCleanManaged = runSeamCli(['sync', '--into', consumer, '--source', source], { bin: ROOT_CLI });
  assert.equal(sCleanManaged.code, 0, sCleanManaged.stderr + sCleanManaged.stdout);

  // 4. 源仓 payload/ 存在未提交改动 → 拒绝同步（exit 2）
  writeFileSync(join(source, 'payload', 'scripts', 'lib', 'dirty.mjs'), 'export const x = 1;\n');
  const sDirtySource = runSeamCli(['sync', '--into', consumer, '--source', source], { bin: ROOT_CLI });
  assert.equal(sDirtySource.code, 2);
  assert.match(sDirtySource.stderr, /源仓库 payload\/ 存在未提交修改/);

  // 5. 目标同步子路径为指向仓外的符号链接 → realpath 边界校验拦截（exit 2）且绝不写向仓外目录
  const cleanSource = createCleanSourceRepo(t, '0.2.0');
  const outside = mkdtempSync(join(tmpdir(), 'dsh-seam-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const escapeConsumer = createGitRepo(t, 'dsh-seam-escape-consumer-');
  mkdirSync(join(escapeConsumer, 'scripts'), { recursive: true });
  writeFileSync(join(escapeConsumer, 'package.json'), JSON.stringify({ name: 'escape-plugin', version: '1.0.0' }));
  symlinkSync(outside, join(escapeConsumer, 'scripts', 'lib'), process.platform === 'win32' ? 'junction' : 'dir');
  git(escapeConsumer, ['add', '.']);
  git(escapeConsumer, ['commit', '-m', 'init with external symlink']);

  const sEscape = runSeamCli(['sync', '--into', escapeConsumer, '--source', cleanSource], { bin: ROOT_CLI });
  assert.equal(sEscape.code, 2, sEscape.stderr + sEscape.stdout);
  assert.match(sEscape.stderr, /越界|符号链接/);
  assert.deepEqual(readdirSync(outside), [], '拒绝越界同步后，仓外目录不得被写入任何文件');

  // 6. I1：受管路径为指向仓内其他用户目录的符号链接（如 scripts/lib -> ../src）→ 必须拒绝（exit 2），严禁覆盖/删除非受管用户文件
  const inRepoConsumer = createGitRepo(t, 'dsh-seam-inrepo-symlink-');
  mkdirSync(join(inRepoConsumer, 'src'), { recursive: true });
  mkdirSync(join(inRepoConsumer, 'scripts'), { recursive: true });
  writeFileSync(join(inRepoConsumer, 'package.json'), JSON.stringify({ name: 'inrepo-symlink-plugin', version: '1.0.0' }));
  writeFileSync(join(inRepoConsumer, 'src', 'keep-user.ts'), 'export const keep = true;\n');
  writeFileSync(join(inRepoConsumer, 'src', 'version.mjs'), 'export const USER_VERSION = "keep";\n');
  symlinkSync(
    process.platform === 'win32' ? join(inRepoConsumer, 'src') : '../src',
    join(inRepoConsumer, 'scripts', 'lib'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  git(inRepoConsumer, ['add', '.']);
  git(inRepoConsumer, ['commit', '-m', 'init with in-repo symlink']);

  const sInRepo = runSeamCli(['sync', '--into', inRepoConsumer, '--source', cleanSource], { bin: ROOT_CLI });
  assert.equal(sInRepo.code, 2, sInRepo.stderr + sInRepo.stdout);
  assert.match(sInRepo.stderr, /符号链接/);
  assert.match(sInRepo.stderr, /src/);
  assert.equal(existsSync(join(inRepoConsumer, 'src', 'keep-user.ts')), true, '不得删除非受管用户文件 src/keep-user.ts');
  assert.equal(readFileSync(join(inRepoConsumer, 'src', 'version.mjs'), 'utf8'), 'export const USER_VERSION = "keep";\n', '不得覆盖非受管用户文件 src/version.mjs');
});

test('sync --update 远端版本检测与自动更新：忽略预发布 tag、已是最新(0)、有新版自动拉取更新(0)、无正式 tag / 远端不可达(2)', (t) => {
  if (!existsSync(ROOT_CLI)) return t.skip('缺少仓库根目录 cli.mjs');

  // 1. 搭建本地裸仓模拟远端
  const bare = mkdtempSync(join(tmpdir(), 'dsh-seam-remote-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  git(bare, ['init', '--bare']);

  const work = createCleanSourceRepo(t, '0.2.0');
  git(work, ['remote', 'add', 'origin', bare]);

  // 消费仓已同步 0.2.0
  const consumer = createGitRepo(t, 'dsh-seam-upd-consumer-');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }));
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'init']);

  // 远端尚无任何正式 tag（只有一个预发布 tag）→ sync --update 返回 exit 2
  git(work, ['tag', 'v0.3.0-rc.1']);
  git(work, ['push', 'origin', 'main', '--tags']);
  const noRelease = runSeamCli(['sync', '--into', consumer, '--source', work, '--update'], { bin: ROOT_CLI });
  assert.equal(noRelease.code, 2);
  assert.match(noRelease.stderr, /未找到任何正式 SemVer tag/);

  // 推送正式 tag v0.2.0，消费仓尚未同步 → 自动拉取 v0.2.0 并同步
  git(work, ['tag', 'v0.2.0']);
  git(work, ['push', 'origin', 'v0.2.0']);
  const firstUpdate = runSeamCli(['sync', '--into', consumer, '--source', work, '--update'], { bin: ROOT_CLI });
  assert.equal(firstUpdate.code, 0, firstUpdate.stderr + firstUpdate.stdout);
  assert.match(readFileSync(join(consumer, 'scripts', 'lib', 'version.mjs'), 'utf8'), /0\.2\.0/);
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'synced v0.2.0']);

  // 再次执行 --update（远端仍有更高预发布 v0.3.0-rc.1，但正式版仍是 v0.2.0）→ 已是最新(0)
  const upToDate = runSeamCli(['sync', '--into', consumer, '--source', work, '--update'], { bin: ROOT_CLI });
  assert.equal(upToDate.code, 0, upToDate.stderr + upToDate.stdout);
  assert.match(upToDate.stdout, /已是最新版本/);

  // 远端发布正式 tag v0.3.0 → 自动更新至 0.3.0
  writeFileSync(join(work, 'payload', 'scripts', 'lib', 'version.mjs'), `export const TOOL_VERSION = '0.3.0';\n`);
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'release 0.3.0']);
  git(work, ['tag', 'v0.3.0']);
  git(work, ['push', 'origin', 'main', 'v0.3.0']);

  const secondUpdate = runSeamCli(['sync', '--into', consumer, '--source', work, '--update'], { bin: ROOT_CLI });
  assert.equal(secondUpdate.code, 0, secondUpdate.stderr + secondUpdate.stdout);
  assert.match(readFileSync(join(consumer, 'scripts', 'lib', 'version.mjs'), 'utf8'), /0\.3\.0/);
  assert.match(secondUpdate.stdout, /0\.2\.0 -> v0\.3\.0/);

  // 远端不可达 → exit 2
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'synced v0.3.0']);
  const badRemote = createCleanSourceRepo(t, '0.2.0');
  git(badRemote, ['remote', 'add', 'origin', join(bare, 'nonexistent-remote-repo')]);
  const failRemote = runSeamCli(['sync', '--into', consumer, '--source', badRemote, '--update'], { bin: ROOT_CLI });
  assert.equal(failRemote.code, 2);
});

test('sync --update 在 git clone 期间收到 SIGTERM 时自动中止子进程并清理临时目录', async (t) => {
  if (!existsSync(ROOT_CLI)) return t.skip('缺少仓库根目录 cli.mjs');
  if (process.platform === 'win32') return t.skip('Windows 无 POSIX SIGTERM');

  const bare = mkdtempSync(join(tmpdir(), 'dsh-seam-sig-remote-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  git(bare, ['init', '--bare']);

  const work = createCleanSourceRepo(t, '0.2.0');
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['tag', 'v0.2.0']);
  git(work, ['push', 'origin', 'main', 'v0.2.0']);

  const consumer = createGitRepo(t, 'dsh-seam-sig-consumer-');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }));
  git(consumer, ['add', '.']);
  git(consumer, ['commit', '-m', 'init']);

  // 构造拦截 git clone 的假 git shim（其余子命令透传给系统真实 git）
  const shimDir = mkdtempSync(join(tmpdir(), 'dsh-seam-git-shim-'));
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));
  const readyFile = join(shimDir, 'clone-started');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitShim = join(shimDir, 'git');
  writeFileSync(
    gitShim,
    `#!/bin/sh
if [ "$1" = "clone" ]; then
  printf ok > ${JSON.stringify(readyFile)}
  sleep 30
  exit 0
fi
exec ${JSON.stringify(realGit)} "$@"
`,
  );
  chmodSync(gitShim, 0o755);

  const isoTmp = mkdtempSync(join(tmpdir(), 'dsh-seam-sync-sigtmp-'));
  t.after(() => rmSync(isoTmp, { recursive: true, force: true }));

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    PATH: `${shimDir}${delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: isoTmp,
    TMP: isoTmp,
    TEMP: isoTmp,
  };
  delete env.NODE_TEST_CONTEXT;

  const child = spawn(process.execPath, [ROOT_CLI, 'sync', '--into', consumer, '--source', work, '--update'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errBuf = '';
  child.stderr.on('data', (chunk) => {
    errBuf += chunk.toString();
  });
  await new Promise((resolveReady, rejectReady) => {
    const timer = setInterval(() => {
      if (existsSync(readyFile)) {
        clearInterval(timer);
        clearTimeout(timeout);
        resolveReady(undefined);
      }
    }, 20);
    const timeout = setTimeout(() => {
      clearInterval(timer);
      rejectReady(new Error(`clone did not start in time; stderr=${errBuf}`));
    }, 10_000);
    child.on('exit', (code) => {
      clearInterval(timer);
      clearTimeout(timeout);
      rejectReady(new Error(`child exited before clone started: ${code}; stderr=${errBuf}`));
    });
  });

  assert.ok(
    readdirSync(isoTmp).some((name) => name.startsWith('dsh-seam-update-')),
    '中断前应已创建 dsh-seam-update-* 临时目录',
  );
  child.kill('SIGTERM');
  const exitCode = await new Promise((res) => child.on('exit', (code) => res(code)));
  assert.equal(exitCode, 143);
  assert.deepEqual(readdirSync(isoTmp), [], '收到 SIGTERM 后应自动清理 sync --update 临时目录');
});
