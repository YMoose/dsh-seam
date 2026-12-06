// 定位待检插件包：单包模式 / workspace 递归模式（package.json#workspaces + pnpm-workspace.yaml）。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { UnverifiedError } from './errors.mjs';
import { isPluginManifest, readManifest } from './package-json.mjs';

/**
 * @typedef {{ root: string, manifest: import('./package-json.mjs').Manifest }} PluginTarget
 */

/**
 * 解析 `--root` 选项（缺省为 cwd）；路径不存在或不是目录 → exit 2。
 * @param {string | undefined} value
 */
export function resolveRootDir(value) {
  const dir = resolve(value ?? process.cwd());
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new UnverifiedError(`目录不存在：${dir}`);
  }
  return dir;
}

/** @param {string} p */
export function toPosix(p) {
  return p.split(sep).join('/');
}

/**
 * 从目录向上查找最近的 `node_modules/@deepseek-ai`；找不到返回 null。
 * @param {string} startDir
 * @returns {string | null}
 */
export function findLocalUpstreamDir(startDir) {
  let cur = resolve(startDir);
  while (true) {
    const candidate = join(cur, 'node_modules', '@deepseek-ai');
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * 从目录向上收集全部存在的 `node_modules`（近者优先，与 Node/TS 模块解析向上寻址规则一致）。
 * @param {string} startDir
 * @returns {string[]}
 */
export function localNodeModulesDirs(startDir) {
  /** @type {string[]} */
  const out = [];
  let cur = resolve(startDir);
  while (true) {
    const nm = join(cur, 'node_modules');
    try {
      if (statSync(nm).isDirectory()) out.push(nm);
    } catch {
      // 不存在或无权限时忽略
    }
    const parent = dirname(cur);
    if (parent === cur) return out;
    cur = parent;
  }
}

/**
 * 从目录向上查找 `node_modules/<name>`（需含 package.json）；找不到返回 null。
 * @param {string} startDir
 * @param {string} name
 */
export function findPackageDir(startDir, name) {
  let cur = resolve(startDir);
  while (true) {
    const candidate = join(cur, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * 单包模式：目标目录必须是 DSH 插件包根目录。
 * 不是插件包时，若其 workspace 子包中存在插件包则提示 `--recursive`。
 * @param {string} dir
 * @returns {PluginTarget}
 */
export function locatePlugin(dir) {
  const manifest = readManifest(dir);
  if (isPluginManifest(manifest)) return { root: dir, manifest };
  const patterns = workspacePatterns(dir);
  if (patterns.length > 0) {
    const children = expandWorkspaces(dir, patterns)
      .filter((child) => resolve(child) !== resolve(dir))
      .filter((child) => {
        try {
          return isPluginManifest(readManifest(child));
        } catch {
          return false;
        }
      });
    if (children.length > 0) {
      const relList = children.map((child) => toPosix(relative(dir, child)));
      throw new UnverifiedError(
        `${dir} 是 monorepo 根目录，本身不是 DSH 插件包（检测到 ${children.length} 个插件子包：${relList.join(', ')}）`,
        {
          hint: '请加 --recursive 逐包检查',
        },
      );
    }
  }
  throw new UnverifiedError(`${dir} 不是 DSH 插件包：package.json 未声明 @deepseek-ai/* 依赖，也不含 dsh / engines.dsh 字段`);
}

/**
 * 递归模式：枚举 workspace 候选子包并筛选插件包。
 * @param {string} dir
 * @returns {{ plugins: PluginTarget[], skipped: string[] }}
 */
export function locateWorkspacePlugins(dir) {
  readManifest(dir);
  const patterns = workspacePatterns(dir);
  /** @type {PluginTarget[]} */
  const plugins = [];
  /** @type {string[]} */
  const skipped = [];
  for (const child of expandWorkspaces(dir, patterns)) {
    const manifest = readManifest(child);
    if (isPluginManifest(manifest)) plugins.push({ root: child, manifest });
    else skipped.push(child);
  }
  return { plugins, skipped };
}

/**
 * 汇总 package.json#workspaces 与 pnpm-workspace.yaml#packages 的模式。
 * @param {string} dir
 * @returns {string[]}
 */
export function workspacePatterns(dir) {
  const manifest = readManifest(dir);
  /** @type {string[]} */
  const patterns = [];
  const ws = manifest.workspaces;
  /** @type {unknown} */
  const list = Array.isArray(ws) ? ws : ws && typeof ws === 'object' ? /** @type {Record<string, unknown>} */ (ws).packages : undefined;
  if (list !== undefined) {
    if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) {
      throw new UnverifiedError(`package.json#workspaces 结构不合法：${join(dir, 'package.json')}`);
    }
    patterns.push(...list);
  }
  const pnpmFile = join(dir, 'pnpm-workspace.yaml');
  if (existsSync(pnpmFile)) patterns.push(...parsePnpmWorkspacePackages(readFileSync(pnpmFile, 'utf8'), pnpmFile));
  return patterns;
}

/**
 * 最小 YAML 子集：只读取顶层 `packages:` 的块序列或流序列。
 * @param {string} text
 * @param {string} file
 * @returns {string[]}
 */
export function parsePnpmWorkspacePackages(text, file) {
  const lines = text.split(/\r?\n/);
  /** @type {string[]} */
  const out = [];
  /** @param {string} raw */
  const unquote = (raw) => {
    const s = raw.trim();
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1);
    return s;
  };
  /** @param {string} line */
  const stripComment = (line) => line.replace(/(^|\s)#.*$/, '');
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]);
    const m = /^packages\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest.startsWith('[')) {
      if (!rest.endsWith(']')) throw new UnverifiedError(`pnpm-workspace.yaml 无法解析 packages：${file}`);
      return rest
        .slice(1, -1)
        .split(',')
        .map(unquote)
        .filter((s) => s !== '');
    }
    if (rest !== '') throw new UnverifiedError(`pnpm-workspace.yaml 无法解析 packages：${file}`);
    for (let j = i + 1; j < lines.length; j++) {
      const item = stripComment(lines[j]);
      if (item.trim() === '') continue;
      const im = /^\s*-\s+(.+)$/.exec(item);
      if (im) {
        out.push(unquote(im[1]));
        continue;
      }
      if (!/^\s/.test(item) && !item.startsWith('-')) break;
      throw new UnverifiedError(`pnpm-workspace.yaml 无法解析 packages 条目：${file}:${j + 1}`);
    }
    return out;
  }
  return out;
}

/**
 * 展开 workspace 模式为含 package.json 的目录（去重、排序；支持 `!` 排除）。
 * 仅支持 `*`、`?`、`**` 与字面量；其他 glob 语法显式失败。
 * @param {string} root
 * @param {string[]} patterns
 * @returns {string[]}
 */
export function expandWorkspaces(root, patterns) {
  /** @type {Set<string>} */
  const included = new Set();
  /** @type {RegExp[]} */
  const excludes = [];
  const rootAbs = resolve(root);
  for (const raw of patterns) {
    const negate = raw.startsWith('!');
    const pattern = normalizePattern(negate ? raw.slice(1) : raw);
    if (/[{}[\]]/.test(pattern)) throw new UnverifiedError(`不支持的 workspace glob 语法：${raw}`);
    if (negate) {
      excludes.push(globToRegExp(pattern));
      continue;
    }
    const explicitRoot = pattern === '.' || pattern === '';
    const segments = explicitRoot ? [] : pattern.split('/');
    for (const dir of matchDirs(root, segments)) {
      if (!explicitRoot && resolve(dir) === rootAbs) continue;
      if (existsSync(join(dir, 'package.json'))) included.add(dir);
    }
  }
  return [...included]
    .filter((dir) => {
      const rel = toPosix(relative(root, dir));
      return !excludes.some((re) => re.test(rel));
    })
    .sort();
}

/** @param {string} p */
function normalizePattern(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** @param {string} segment */
function segmentToRegExpSource(segment) {
  return segment.replace(/[.+^$()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
}

/** @param {string} pattern */
function globToRegExp(pattern) {
  const src = pattern
    .split('/')
    .map((seg) => (seg === '**' ? '(?:.*)' : segmentToRegExpSource(seg)))
    .join('/')
    .replace(/\(\?:\.\*\)\//g, '(?:.*/)?');
  return new RegExp(`^${src}$`);
}

/** @param {string} dir */
function subdirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * @param {string} base
 * @param {string[]} segments
 * @returns {string[]}
 */
function matchDirs(base, segments) {
  if (segments.length === 0 || (segments.length === 1 && segments[0] === '')) return [base];
  const [head, ...rest] = segments;
  if (head === '**') {
    const out = matchDirs(base, rest);
    for (const name of subdirs(base)) out.push(...matchDirs(join(base, name), segments));
    return out;
  }
  if (!/[*?]/.test(head)) {
    const next = join(base, head);
    return existsSync(next) && statSync(next).isDirectory() ? matchDirs(next, rest) : [];
  }
  const re = new RegExp(`^${segmentToRegExpSource(head)}$`);
  return subdirs(base)
    .filter((name) => re.test(name))
    .flatMap((name) => matchDirs(join(base, name), rest));
}
