// 加载 TypeScript 编译器内核：优先插件仓自带的 typescript；
// 未安装、或是尚未暴露经典 Compiler API 的 7.0.x 时回退到工具侧内核；两者都不可用 → exit 2。

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { UnverifiedError } from './errors.mjs';

/**
 * @typedef {typeof import('typescript')} TS
 * @typedef {'classic'} CompilerBackend
 * @typedef {'not-installed' | 'unsupported-version'} TsFallbackReason
 * @typedef {{ ts: TS, backend: CompilerBackend, source: 'plugin' | 'tool', fallbackReason: TsFallbackReason | null, pluginVersion: string | null }} LoadedTypeScript
 */

/**
 * @param {unknown} mod
 * @returns {mod is TS}
 */
function hasClassicApi(mod) {
  if (!mod || typeof mod !== 'object') return false;
  const m = /** @type {Record<string, unknown>} */ (mod);
  return typeof m.createProgram === 'function' && typeof m.version === 'string' && !/^7\.0\./.test(m.version);
}

/**
 * @param {string} from 用于 createRequire 的基准文件
 * @returns {{ ts: TS | null, reason: TsFallbackReason | null, pluginVersion: string | null }}
 */
function tryLoadDetailed(from) {
  try {
    const req = createRequire(from);
    const mod = req('typescript');
    if (hasClassicApi(mod)) return { ts: mod, reason: null, pluginVersion: mod.version };
    const pluginVersion =
      mod && typeof mod === 'object' && typeof /** @type {Record<string, unknown>} */ (mod).version === 'string'
        ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (mod).version)
        : null;
    return { ts: null, reason: 'unsupported-version', pluginVersion };
  } catch {
    return { ts: null, reason: 'not-installed', pluginVersion: null };
  }
}

/** @type {Map<string, LoadedTypeScript>} */
const cache = new Map();

/**
 * @param {string} pluginRoot
 * @returns {LoadedTypeScript}
 */
export function loadTypeScript(pluginRoot) {
  const hit = cache.get(pluginRoot);
  if (hit) return hit;
  const fromPlugin = tryLoadDetailed(join(pluginRoot, 'package.json'));
  /** @type {LoadedTypeScript | undefined} */
  let result;
  if (fromPlugin.ts) {
    result = { ts: fromPlugin.ts, backend: 'classic', source: 'plugin', fallbackReason: null, pluginVersion: fromPlugin.pluginVersion };
  } else {
    const fromTool = tryLoadDetailed(import.meta.url);
    if (fromTool.ts) {
      result = {
        ts: fromTool.ts,
        backend: 'classic',
        source: 'tool',
        fallbackReason: fromPlugin.reason,
        pluginVersion: fromPlugin.pluginVersion,
      };
    }
  }
  if (!result) {
    throw new UnverifiedError('插件包与工具侧均没有暴露经典 Compiler API 的 typescript 内核（需要 5.x / 6.x）', {
      hint: '请在插件包安装 typescript 5.x 或 6.x 作为 devDependency',
    });
  }
  cache.set(pluginRoot, result);
  return result;
}

/**
 * 编译器内核发生回退至工具侧时生成可读终端提示；使用插件自身内核时返回 null。
 * @param {{ version: string, source: 'plugin' | 'tool', fallbackReason?: TsFallbackReason | null, pluginVersion?: string | null }} info
 * @returns {string | null}
 */
export function typescriptFallbackNotice(info) {
  if (info.source !== 'tool') return null;
  if (info.fallbackReason === 'unsupported-version') {
    const ver = info.pluginVersion ? `（${info.pluginVersion}）` : '';
    return `插件包自带的 TypeScript${ver} 未暴露经典 Compiler API，已自动回退至工具侧 TypeScript ${info.version}（tool）`;
  }
  return `插件包未安装 TypeScript，已自动回退至工具侧 TypeScript ${info.version}（tool）`;
}
