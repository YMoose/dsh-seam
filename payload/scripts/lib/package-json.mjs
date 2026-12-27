// 读取并校验 package.json；识别 DSH 插件包。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UnverifiedError } from './errors.mjs';

export const DEP_FIELDS = /** @type {const} */ (['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']);
export const UPSTREAM_SCOPE = '@deepseek-ai/';

/**
 * @typedef {Record<string, unknown>} Manifest
 */

/**
 * 读取 `<dir>/package.json`；缺失、语法损坏或非对象 → exit 2。
 * @param {string} dir
 * @returns {Manifest}
 */
export function readManifest(dir) {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) throw new UnverifiedError(`缺少 package.json：${file}`);
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UnverifiedError(`package.json 语法损坏：${file}（${/** @type {Error} */ (err).message}）`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UnverifiedError(`package.json 不是合法对象：${file}`);
  }
  return /** @type {Manifest} */ (data);
}

/**
 * 某依赖段中的条目（非对象视为空）。
 * @param {Manifest} manifest
 * @param {typeof DEP_FIELDS[number]} field
 * @returns {Record<string, string>}
 */
export function depField(manifest, field) {
  const v = manifest[field];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, spec] of Object.entries(v)) if (typeof spec === 'string') out[k] = spec;
  return out;
}

/**
 * 所有依赖段中声明的 `@deepseek-ai/*` 依赖（名称 → 首个出现的版本规格）。
 * @param {Manifest} manifest
 * @returns {Map<string, { spec: string, field: typeof DEP_FIELDS[number] }>}
 */
export function upstreamDependencies(manifest) {
  /** @type {Map<string, { spec: string, field: typeof DEP_FIELDS[number] }>} */
  const out = new Map();
  for (const field of DEP_FIELDS) {
    for (const [name, spec] of Object.entries(depField(manifest, field))) {
      if (name.startsWith(UPSTREAM_SCOPE) && !out.has(name)) out.set(name, { spec, field });
    }
  }
  return out;
}

/**
 * DSH 插件包判定：声明了 `@deepseek-ai/*` 依赖，或包含 `dsh` 对象字段 / 非空 `engines.dsh` 字符串。
 * @param {Manifest} manifest
 */
export function isPluginManifest(manifest) {
  if (upstreamDependencies(manifest).size > 0) return true;
  if (manifest.dsh !== null && typeof manifest.dsh === 'object' && !Array.isArray(manifest.dsh)) return true;
  const engines = manifest.engines;
  if (engines && typeof engines === 'object' && !Array.isArray(engines)) {
    const dsh = /** @type {Record<string, unknown>} */ (engines).dsh;
    if (typeof dsh === 'string' && dsh.trim() !== '') return true;
  }
  return false;
}

/**
 * 提取 package.json 中的运行时 manifest 扩展提示信息（不写入 coupling.json，仅用于 scan 提示）。
 * @param {Manifest} manifest
 * @returns {{ clientInject: string[], clientExternal: string[], bundlePatch: unknown }}
 */
export function manifestAdvisory(manifest) {
  const dsh = manifest.dsh && typeof manifest.dsh === 'object' && !Array.isArray(manifest.dsh)
    ? /** @type {Record<string, unknown>} */ (manifest.dsh)
    : null;
  const client = dsh?.client && typeof dsh.client === 'object' && !Array.isArray(dsh.client)
    ? /** @type {Record<string, unknown>} */ (dsh.client)
    : null;
  const rawInject = client?.inject;
  const clientInject = Array.isArray(rawInject)
    ? [...new Set(rawInject.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))].sort()
    : [];
  const rawExternal = client?.external;
  const clientExternal = Array.isArray(rawExternal)
    ? [...new Set(rawExternal.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))].sort()
    : [];
  const bundle = dsh?.bundle && typeof dsh.bundle === 'object' && !Array.isArray(dsh.bundle)
    ? /** @type {Record<string, unknown>} */ (dsh.bundle)
    : null;
  const bundlePatch = bundle && Object.hasOwn(bundle, 'patch') ? bundle.patch : undefined;
  return { clientInject, clientExternal, bundlePatch };
}

/** @param {Manifest} manifest */
export function manifestName(manifest) {
  return typeof manifest.name === 'string' ? manifest.name : '(unnamed)';
}
