// 机制测试通用辅助：在系统临时目录搭建隔离的假插件仓（含假 @deepseek-ai/dsh-* 包、软链 cordis 与跨平台假 npm shim）。

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..', '..');
export const TOOL_NODE_MODULES = join(REPO_ROOT, 'node_modules');
export const DSH_SEAM_BIN = resolve(HERE, '..', '..', 'scripts', 'dsh-seam.mjs');
export const ROOT_CLI = join(REPO_ROOT, 'cli.mjs');

/** @param {string} target @param {string} linkPath */
function linkDir(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * 写入单个假 `@deepseek-ai/*` 包到 `node_modules`。
 * @param {string} root
 * @param {string} pkgName 例如 `@deepseek-ai/dsh-session`
 * @param {{ version?: string, dts: string, manifest?: Record<string, unknown> }} spec
 */
export function writeFakeUpstream(root, pkgName, spec) {
  const pkgDir = join(root, 'node_modules', ...pkgName.split('/'));
  mkdirSync(pkgDir, { recursive: true });
  const manifest = {
    name: pkgName,
    version: spec.version ?? '0.2.2-rc.5',
    type: 'module',
    types: 'index.d.ts',
    exports: { '.': { types: './index.d.ts', default: './index.js' } },
    ...(spec.manifest ?? {}),
  };
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(pkgDir, 'index.d.ts'), spec.dts);
  writeFileSync(join(pkgDir, 'index.js'), 'export {};\n');
}

/**
 * 在 `root/node_modules` 下软链 cordis / cosmokit / @standard-schema/spec。
 * @param {string} root
 */
export function linkCordis(root) {
  linkDir(join(TOOL_NODE_MODULES, '@deepseek-ai', 'cordis'), join(root, 'node_modules', '@deepseek-ai', 'cordis'));
  linkDir(join(TOOL_NODE_MODULES, '@deepseek-ai', 'cosmokit'), join(root, 'node_modules', '@deepseek-ai', 'cosmokit'));
  const stdSpec = join(TOOL_NODE_MODULES, '@standard-schema', 'spec');
  if (existsSync(stdSpec)) linkDir(stdSpec, join(root, 'node_modules', '@standard-schema', 'spec'));
}

/**
 * 默认假 `@deepseek-ai/dsh-session` 声明。
 */
export const DEFAULT_SESSION_DTS = `import type { Context } from '@deepseek-ai/cordis';

export interface SessionInfo {
  owner: string;
}

export interface Session {
  id: string;
  title: string;
  info: SessionInfo;
  status: 'open' | 'closed';
  items: string[];
  meta: Record<string, unknown>;
}

export type SessionEvent =
  | { type: 'created'; id: string }
  | { type: 'closed'; reason: string };

export interface SessionService {
  get(id: string): Session | undefined;
  list(): Promise<Session[]>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionService;
  }
  interface Events {
    'session/event'(session: Session, event: SessionEvent): void;
  }
}
`;

/**
 * 创建临时插件目录；自动挂载到 `t.after` 清理。
 * @param {{ after: (fn: () => void) => void }} t
 * @param {{
 *   manifest?: Record<string, unknown>,
 *   files?: Record<string, string>,
 *   withCordis?: boolean,
 *   upstreams?: Record<string, { version?: string, dts: string, manifest?: Record<string, unknown> }>,
 * }} [spec]
 */
export function createPluginFixture(t, spec = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = spec.manifest ?? {
    name: 'test-plugin',
    version: '1.0.0',
    type: 'module',
    peerDependencies: { '@deepseek-ai/cordis': '~4.1.0' },
    devDependencies: { '@deepseek-ai/dsh-session': '0.2.2-rc.5' },
  };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  if (spec.withCordis !== false) linkCordis(dir);
  const upstreams = spec.upstreams ?? (spec.withCordis === false ? {} : { '@deepseek-ai/dsh-session': { dts: DEFAULT_SESSION_DTS } });
  for (const [name, u] of Object.entries(upstreams)) writeFakeUpstream(dir, name, u);
  for (const [rel, content] of Object.entries(spec.files ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

/**
 * 在临时目录中搭建一份目标版本 node_modules（供 --types-root 使用）。
 * @param {{ after: (fn: () => void) => void }} t
 * @param {Record<string, { version?: string, dts: string, manifest?: Record<string, unknown> }>} upstreams
 * @param {{ withCordis?: boolean }} [options]
 */
export function createTypesRoot(t, upstreams, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-types-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (options.withCordis) linkCordis(dir);
  for (const [name, spec] of Object.entries(upstreams)) writeFakeUpstream(dir, name, spec);
  return dir;
}

/**
 * 打包假 npm 包为 `.tgz`（含 `package/package.json`、`package/index.d.ts`、`package/index.js`）。
 * @param {string} workDir
 * @param {string} pkgName
 * @param {{ version: string, dts: string, manifest?: Record<string, unknown> }} spec
 * @param {string} outTarball
 */
export function buildFakeTarball(workDir, pkgName, spec, outTarball) {
  const stage = join(workDir, 'stage');
  rmSync(stage, { recursive: true, force: true });
  const pkgDir = join(stage, 'package');
  mkdirSync(pkgDir, { recursive: true });
  const manifest = {
    name: pkgName,
    version: spec.version,
    type: 'module',
    types: 'index.d.ts',
    exports: { '.': { types: './index.d.ts', default: './index.js' } },
    ...(spec.manifest ?? {}),
  };
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(pkgDir, 'index.d.ts'), spec.dts);
  writeFileSync(join(pkgDir, 'index.js'), 'export {};\n');
  execFileSync('tar', ['-czf', outTarball, '-C', stage, 'package']);
}

/**
 * 创建跨平台（POSIX + Windows）假 `npm` 命令目录，用 Node.js 脚本离线响应 `npm view` / `npm pack`。
 * @param {{ after: (fn: () => void) => void }} t
 * @param {{
 *   views?: Record<string, { status: number, stdout?: string, stderr?: string }>,
 *   packs?: Record<string, string | { tarball?: string, status?: number, stderr?: string, delayMs?: number }>,
 *   logFile?: string,
 * }} config
 * @returns {string} 可置于 PATH 最前的 binDir
 */
export function createFakeNpmBin(t, config) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-seam-fake-npm-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const binDir = join(work, 'bin');
  mkdirSync(binDir, { recursive: true });
  const cfgPath = join(work, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(config, null, 2));

  const implPath = join(work, 'npm-shim.mjs');
  writeFileSync(
    implPath,
    `import { appendFileSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const cfg = JSON.parse(readFileSync(${JSON.stringify(cfgPath)}, 'utf8'));
const args = process.argv.slice(2);
const cmd = args[0];
const spec = args[1];
if (cfg.logFile) appendFileSync(cfg.logFile, cmd + ' ' + spec + '\\n');
if (cmd === 'view') {
  const hit = cfg.views?.[spec];
  if (hit) {
    if (hit.stdout) process.stdout.write(hit.stdout);
    if (hit.stderr) process.stderr.write(hit.stderr);
    process.exit(hit.status);
  }
  process.stderr.write('npm error code E404\\n');
  process.exit(1);
}
if (cmd === 'pack') {
  let dest = process.cwd();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--pack-destination' && args[i + 1]) dest = args[i + 1];
  }
  const entry = cfg.packs?.[spec];
  if (typeof entry === 'string') {
    const file = basename(entry);
    mkdirSync(dest, { recursive: true });
    copyFileSync(entry, join(dest, file));
    process.stdout.write(JSON.stringify([{ filename: file }]) + '\\n');
    process.exit(0);
  }
  if (entry && typeof entry === 'object') {
    if (entry.delayMs > 0) await new Promise((r) => setTimeout(r, entry.delayMs));
    if (entry.status !== undefined && entry.status !== 0) {
      if (entry.stderr) process.stderr.write(entry.stderr);
      process.exit(entry.status);
    }
    if (entry.tarball) {
      const file = basename(entry.tarball);
      mkdirSync(dest, { recursive: true });
      copyFileSync(entry.tarball, join(dest, file));
      process.stdout.write(JSON.stringify([{ filename: file }]) + '\\n');
      process.exit(0);
    }
  }
  process.stderr.write('npm error code ETARGET\\n');
  process.exit(1);
}
process.stderr.write('unexpected npm invocation: ' + args.join(' ') + '\\n');
process.exit(1);
`,
  );

  const posixShim = join(binDir, 'npm');
  writeFileSync(posixShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${implPath}" "$@"\n`);
  chmodSync(posixShim, 0o755);

  const winShim = join(binDir, 'npm.cmd');
  writeFileSync(winShim, `@echo off\r\n"${process.execPath}" "${implPath}" %*\r\n`);

  return binDir;
}

/**
 * 隔离运行 CLI 子进程（剔除 NODE_TEST_CONTEXT 避免测试框架通信串扰）。
 * @param {string[]} args
 * @param {{ cwd?: string, bin?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function runSeamCli(args, options = {}) {
  const env = { ...process.env, ...(options.env ?? {}) };
  delete env.NODE_TEST_CONTEXT;
  const bin = options.bin ?? DSH_SEAM_BIN;
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: options.cwd,
    env,
    encoding: 'utf8',
  });
  return {
    code: r.status ?? -1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}
