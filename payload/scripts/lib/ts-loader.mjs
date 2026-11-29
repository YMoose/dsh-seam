// 加载 TypeScript 编译器内核：优先插件仓自带的 typescript；
// 未安装、或是尚未暴露经典 Compiler API 的 7.0.x 时回退到工具侧内核；两者都不可用 → exit 2。

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { UnverifiedError } from './errors.mjs';

/** @typedef {typeof import('typescript')} TS */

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
 * @returns {TS | null}
 */
function tryLoad(from) {
  try {
    const req = createRequire(from);
    const mod = req('typescript');
    return hasClassicApi(mod) ? mod : null;
  } catch {
    return null;
  }
}

/** @type {Map<string, { ts: TS, source: 'plugin' | 'tool' }>} */
const cache = new Map();

/**
 * @param {string} pluginRoot
 * @returns {{ ts: TS, source: 'plugin' | 'tool' }}
 */
export function loadTypeScript(pluginRoot) {
  const hit = cache.get(pluginRoot);
  if (hit) return hit;
  const fromPlugin = tryLoad(join(pluginRoot, 'package.json'));
  /** @type {{ ts: TS, source: 'plugin' | 'tool' } | undefined} */
  let result;
  if (fromPlugin) result = { ts: fromPlugin, source: 'plugin' };
  else {
    const fromTool = tryLoad(import.meta.url);
    if (fromTool) result = { ts: fromTool, source: 'tool' };
  }
  if (!result) {
    throw new UnverifiedError('插件仓与工具侧均没有暴露经典 Compiler API 的 typescript 内核（需要 5.x / 6.x）', {
      hint: '请在插件仓安装 typescript 5.x 或 6.x 作为 devDependency',
    });
  }
  cache.set(pluginRoot, result);
  return result;
}
