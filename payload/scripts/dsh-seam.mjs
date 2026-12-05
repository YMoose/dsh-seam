#!/usr/bin/env node
// 离线 CLI 入口（同步到消费仓 scripts/dsh-seam.mjs）。

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import { SCAN_SPEC, runScan } from './lib/commands/scan.mjs';
import { VERIFY_SPEC, runVerify } from './lib/commands/verify.mjs';
import { EXIT_OK, EXIT_UNVERIFIED, UnverifiedError, UsageError } from './lib/errors.mjs';
import { log } from './lib/log.mjs';
import { TOOL_VERSION } from './lib/version.mjs';

/**
 * @typedef {{ spec: import('./lib/args.mjs').CommandSpec, run: (parsed: import('./lib/args.mjs').ParsedArgs) => number | Promise<number> }} CommandEntry
 */

/** @type {Record<string, CommandEntry>} */
const COMMANDS = {
  scan: { spec: SCAN_SPEC, run: runScan },
  verify: { spec: VERIFY_SPEC, run: runVerify },
};

const USAGE = `usage: dsh-seam <command> [options]
  scan   [--write | --check [--implicit] | --json] [--tsconfig <path>] [--recursive] [--root <dir>]
  verify [--upstream <ver|tag> | --types-root <dir>] [--tsconfig <path>] [--recursive] [--root <dir>]`;

/**
 * 执行命令行参数，返回退出码（0 / 1 / 2）。
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function runCli(argv) {
  try {
    const [command, ...rest] = argv;
    if (command === '--help' || command === '-h') {
      process.stdout.write(USAGE + '\n');
      return EXIT_OK;
    }
    if ((command === '--version' || command === '-v') && rest.length === 0) {
      process.stdout.write(TOOL_VERSION + '\n');
      return EXIT_OK;
    }
    if (!command || command.startsWith('-')) {
      throw new UsageError('缺少子命令', { hint: `可用命令：${Object.keys(COMMANDS).join(', ')}` });
    }
    const entry = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    if (!entry) {
      throw new UsageError(`未知命令：${command}`, { hint: `可用命令：${Object.keys(COMMANDS).join(', ')}` });
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(`usage: ${entry.spec.usage ?? `dsh-seam ${command}`}\n`);
      return EXIT_OK;
    }
    const parsed = parseArgs(command, rest, entry.spec);
    return await entry.run(parsed);
  } catch (err) {
    if (err instanceof UnverifiedError) {
      log.unverified(err.message, err.hint);
      return EXIT_UNVERIFIED;
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.unverified(`工具内部异常：${msg}`);
    return EXIT_UNVERIFIED;
  }
}

/** @param {string} metaUrl */
function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
