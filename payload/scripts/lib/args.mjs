// 逐命令声明合法选项；未知命令/选项、互斥组合、依赖缺失、缺值一律抛 UsageError（exit 2）。

import { UsageError } from './errors.mjs';

/**
 * @typedef {'boolean' | 'string' | 'string[]'} OptionType
 * @typedef {object} CommandSpec
 * @property {Record<string, OptionType>} options 选项名（不含 `--`）到类型
 * @property {Record<string, string>} [aliases] 选项别名 → 规范选项名（如 `{ repo: 'root' }`）
 * @property {string[][]} [exclusive] 互斥选项组（同组至多出现一个）
 * @property {Record<string, string[]>} [requires] 选项 → 必须同时出现的选项
 * @property {string} [usage] 用法提示
 * @typedef {{ options: Record<string, string | boolean | string[]>, positionals: string[] }} ParsedArgs
 */

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {CommandSpec} spec
 * @returns {ParsedArgs}
 */
export function parseArgs(command, argv, spec) {
  /** @type {Record<string, string | boolean | string[]>} */
  const options = {};
  /** @type {string[]} */
  const positionals = [];
  const hint = spec.usage ? `用法：${spec.usage}` : undefined;
  const aliases = spec.aliases ?? {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const name = Object.hasOwn(aliases, rawName) ? aliases[rawName] : rawName;
    const type = Object.hasOwn(spec.options, name) ? spec.options[name] : undefined;
    if (!type) throw new UsageError(`命令 ${command} 不支持选项 --${rawName}`, { hint });
    if (type !== 'string[]' && Object.hasOwn(options, name)) {
      throw new UsageError(`选项 --${rawName} 重复出现（或与 --${name} 冲突）`, { hint });
    }
    if (type === 'boolean') {
      if (eq !== -1) throw new UsageError(`选项 --${rawName} 不接受取值`, { hint });
      options[name] = true;
      continue;
    }
    const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (value === undefined || value === '' || (eq === -1 && value.startsWith('--'))) {
      throw new UsageError(`选项 --${rawName} 缺少取值`, { hint });
    }
    if (type === 'string[]') {
      const existing = options[name];
      if (Array.isArray(existing)) existing.push(value);
      else options[name] = [value];
    } else {
      options[name] = value;
    }
  }
  if (positionals.length > 0) {
    throw new UsageError(`命令 ${command} 不接受位置参数：${positionals.join(' ')}`, { hint });
  }
  for (const group of spec.exclusive ?? []) {
    const present = group.filter((n) => Object.hasOwn(options, n));
    if (present.length > 1) {
      throw new UsageError(`选项 ${present.map((n) => `--${n}`).join(' 与 ')} 不能同时使用`, { hint });
    }
  }
  for (const [name, needs] of Object.entries(spec.requires ?? {})) {
    if (!Object.hasOwn(options, name)) continue;
    for (const need of needs) {
      if (!Object.hasOwn(options, need)) {
        throw new UsageError(`选项 --${name} 必须与 --${need} 同时使用`, { hint });
      }
    }
  }
  return { options, positionals };
}

/**
 * @param {ParsedArgs} parsed
 * @param {string} name
 * @returns {string | undefined}
 */
export function stringOption(parsed, name) {
  const v = parsed.options[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * @param {ParsedArgs} parsed
 * @param {string} name
 * @returns {string[] | undefined}
 */
export function stringArrayOption(parsed, name) {
  const v = parsed.options[name];
  return Array.isArray(v) ? v : undefined;
}

/**
 * @param {ParsedArgs} parsed
 * @param {string} name
 */
export function flag(parsed, name) {
  return parsed.options[name] === true;
}
