// 加载 TypeScript 编译器内核：优先插件仓自带的 typescript（5.x / 6.x 经典内核或 >= 7.1.2 原生内核）；
// 未安装、或是尚未暴露受支持 Compiler API 的 7.0.x 时回退到工具侧内核；两者都不可用 → exit 2。

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { UnverifiedError } from './errors.mjs';

/**
 * @typedef {typeof import('typescript')} TS
 * @typedef {'classic' | 'native'} CompilerBackend
 * @typedef {'not-installed' | 'unsupported-version'} TsFallbackReason
 * @typedef {{ version: string, sync: Record<string, any>, ast: Record<string, any>, fs: Record<string, any> }} NativeTypeScriptBundle
 * @typedef {{ ts: TS | null, native: NativeTypeScriptBundle | null, version: string, backend: CompilerBackend, source: 'plugin' | 'tool', fallbackReason: TsFallbackReason | null, pluginVersion: string | null }} LoadedTypeScript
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
 * 尝试通过原生 7.1.2+ 稳定导出（typescript/sync + typescript/ast + typescript/fs）加载内核。
 * @param {NodeRequire} req
 * @param {string} version
 * @returns {NativeTypeScriptBundle | null}
 */
function tryLoadNativeBundle(req, version) {
  if (/^7\.0\./.test(version)) return null;
  try {
    const sync = /** @type {Record<string, any>} */ (req('typescript/sync'));
    const ast = /** @type {Record<string, any>} */ (req('typescript/ast'));
    const fs = /** @type {Record<string, any>} */ (req('typescript/fs'));
    if (typeof sync?.API !== 'function' || typeof ast?.SyntaxKind !== 'object' || typeof fs?.createFileSystemLayer !== 'function') {
      return null;
    }
    return { version, sync, ast, fs };
  } catch {
    return null;
  }
}

/**
 * @param {string} from 用于 createRequire 的基准文件
 * @returns {{ ts: TS | null, native: NativeTypeScriptBundle | null, version: string | null, backend: CompilerBackend | null, reason: TsFallbackReason | null, pluginVersion: string | null }}
 */
function tryLoadDetailed(from) {
  try {
    const req = createRequire(from);
    const mod = req('typescript');
    if (hasClassicApi(mod)) {
      return { ts: mod, native: null, version: mod.version, backend: 'classic', reason: null, pluginVersion: mod.version };
    }
    const pluginVersion =
      mod && typeof mod === 'object' && typeof /** @type {Record<string, unknown>} */ (mod).version === 'string'
        ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (mod).version)
        : null;
    if (pluginVersion) {
      const native = tryLoadNativeBundle(req, pluginVersion);
      if (native) {
        return { ts: null, native, version: pluginVersion, backend: 'native', reason: null, pluginVersion };
      }
    }
    return { ts: null, native: null, version: null, backend: null, reason: 'unsupported-version', pluginVersion };
  } catch {
    return { ts: null, native: null, version: null, backend: null, reason: 'not-installed', pluginVersion: null };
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
  if (fromPlugin.backend && fromPlugin.version) {
    result = {
      ts: fromPlugin.ts,
      native: fromPlugin.native,
      version: fromPlugin.version,
      backend: fromPlugin.backend,
      source: 'plugin',
      fallbackReason: null,
      pluginVersion: fromPlugin.pluginVersion,
    };
  } else {
    const fromTool = tryLoadDetailed(import.meta.url);
    if (fromTool.backend && fromTool.version) {
      result = {
        ts: fromTool.ts,
        native: fromTool.native,
        version: fromTool.version,
        backend: fromTool.backend,
        source: 'tool',
        fallbackReason: fromPlugin.reason,
        pluginVersion: fromPlugin.pluginVersion,
      };
    }
  }
  if (!result) {
    throw new UnverifiedError('插件包与工具侧均没有受支持的 typescript 内核（需要 5.x / 6.x 或 >= 7.1.2）', {
      hint: '请在插件包安装 typescript 5.x / 6.x 或 >= 7.1.2 作为 devDependency',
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
    return `插件包自带的 TypeScript${ver} 未暴露受支持的 Compiler API（需要 5.x / 6.x 或 >= 7.1.2），已自动回退至工具侧 TypeScript ${info.version}（tool）`;
  }
  return `插件包未安装 TypeScript，已自动回退至工具侧 TypeScript ${info.version}（tool）`;
}
