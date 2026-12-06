// DSH 耦合面测试库（同步到消费仓 tests/seam/index.mjs）：
// 专注于 Cordis 运行层（docs/design.md §3.3.1），仅依赖 `@deepseek-ai/cordis` 与 Node.js 内置模块。
// 提供 `defineSeamTest`、`mountPlugin`、`runSeamTests`、`createMockService`，优先适配 Vitest、兼容 node:test。

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Context, Inject } from '@deepseek-ai/cordis';

const FIBER_STATE_ACTIVE = 2;
const EXPECTED_SCHEMA_VERSION = 2;

/** @type {{ test: TestRegisterFn, describe?: DescribeRegisterFn } | null} */
let loadedVitest = null;
if (process.env.VITEST) {
  try {
    const vitestSpec = 'vitest';
    const vitest = await import(vitestSpec);
    if (typeof vitest?.test === 'function') {
      loadedVitest = {
        test: vitest.test,
        describe: typeof vitest.describe === 'function' ? vitest.describe : undefined,
      };
    }
  } catch {
    // 找不到 vitest 或无法动态导入时回退到 globals 或显式传参提示
  }
}

/**
 * @typedef {{ method: string, args: unknown[] }} MockCall
 * @typedef {Record<PropertyKey, unknown> & { readonly calls: MockCall[] }} MockService
 * @typedef {Record<string, Record<PropertyKey, unknown>>} StubsMap
 *
 * @typedef {object} MountOptions
 * @property {unknown} [config] 传给插件的配置
 * @property {(root: Context) => void | Promise<void>} [setup] 挂载前在真实 Context 上预装真实上游服务或官方 testkit
 * @property {string[]} [omit] 故意省略的服务名列表（用于测试可选服务缺失降级）
 * @property {StubsMap} [stubs] 按服务名声明的 Mock 方法/属性表（与顶层 stubs 按服务合并覆盖）
 * @property {string[]} [services] 覆盖默认的待补齐依赖服务清单（缺省合并 coupling.json#injectedServices 与 plugin.inject）
 *
 * @typedef {object} MountHandle
 * @property {Context} root
 * @property {import('@deepseek-ai/cordis').Fiber} fiber
 * @property {Record<string, MockService>} mocks
 * @property {(event: string, ...args: unknown[]) => Promise<void>} emit
 * @property {(event: string, ...args: unknown[]) => Promise<void>} parallel
 * @property {(event: string, ...args: unknown[]) => Promise<unknown>} serial
 * @property {(event: string, ...args: unknown[]) => unknown} bail
 * @property {(event: string, ...args: unknown[]) => Promise<unknown>} waterfall
 * @property {() => Promise<void>} dispose
 *
 * @typedef {{ mountPlugin: typeof mountPlugin }} SeamTestContext
 * @typedef {(ctx: SeamTestContext) => void | Promise<void>} SeamTestFn
 * @typedef {{ readonly id: string, readonly fn: SeamTestFn }} SeamTestCase
 *
 * @typedef {(name: string, fn: () => void | Promise<void>) => unknown} TestRegisterFn
 * @typedef {(name: string, fn: () => void) => unknown} DescribeRegisterFn
 *
 * @typedef {object} RunSeamTestsOptions
 * @property {unknown} plugin 被测 Cordis 插件
 * @property {readonly SeamTestCase[]} [tests] 由 defineSeamTest 定义的隐含依赖测试集合
 * @property {string} [root] 插件包根目录（缺省为 process.cwd()）
 * @property {unknown} [config] 基础挂载测试与默认挂载配置
 * @property {(root: Context) => void | Promise<void>} [setup] 基础挂载测试与默认预装钩子
 * @property {StubsMap} [stubs] 顶层共享 stubs（各用例可通过 mountPlugin(..., { stubs }) 按服务覆盖）
 * @property {TestRegisterFn} [test] 显式传入测试框架的 test 注册函数
 * @property {DescribeRegisterFn} [describe] 显式传入测试框架的 describe 注册函数
 */

/**
 * @typedef {{
 *   injectedServices: string[],
 *   stubs?: StubsMap,
 *   config?: unknown,
 *   setup?: (root: Context) => void | Promise<void>,
 *   mounts: number,
 *   interactions: number,
 *   disposers: Array<() => Promise<void>>,
 * }} RunScope
 */

/** @type {AsyncLocalStorage<RunScope>} */
const runScope = new AsyncLocalStorage();

/**
 * 定义一条关联源码隐含依赖唯一标识的运行时测试。
 * @param {string} id 隐含依赖唯一标识（与 `scan` 报告一致）
 * @param {SeamTestFn} fn 运行时测试函数
 * @returns {SeamTestCase}
 */
export function defineSeamTest(id, fn) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new TypeError('defineSeamTest 的第一个参数 id 必须是非空字符串');
  }
  if (typeof fn !== 'function') {
    throw new TypeError(`defineSeamTest("${id}") 的第二个参数必须是测试函数`);
  }
  return Object.freeze({ id, fn });
}

/**
 * 创建严格 Mock 服务代理（Understanding B）：
 * - 暴露 `calls` 调用记录数组；
 * - 已在 `stubs` 中声明的方法在调用时自动记录到 `calls` 并返回桩结果，声明的非函数属性直接返回值；
 * - 仅豁免 `then`（防 Promise 误判 thenable）、`inspect` 与 `Symbol.*` 运行时探针；
 * - 访问任何未在 `stubs` 中声明的属性或方法立即抛错，绝不静默返回空函数或 undefined。
 * @param {string} name 服务名
 * @param {Record<PropertyKey, unknown>} [stubs]
 * @returns {MockService}
 */
export function createMockService(name, stubs = {}) {
  if (stubs !== null && typeof stubs !== 'object') {
    throw new TypeError(`Mock 服务 "${name}" 的 stubs 必须是对象`);
  }
  const declared = stubs ?? {};
  /** @type {MockCall[]} */
  const calls = [];
  /** @type {Map<PropertyKey, (...args: unknown[]) => unknown>} */
  const wrapped = new Map();

  const proxy = new Proxy(Object.create(null), {
    get(_target, prop, receiver) {
      if (prop === 'calls') return calls;
      if (Object.hasOwn(declared, prop)) {
        const val = declared[prop];
        if (typeof val === 'function') {
          let fn = wrapped.get(prop);
          if (!fn) {
            fn = (...args) => {
              calls.push({ method: String(prop), args });
              return Reflect.apply(val, receiver, args);
            };
            wrapped.set(prop, fn);
          }
          return fn;
        }
        return val;
      }
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'then' || prop === 'inspect') return undefined;
      throw new Error(`Mock 服务 "${name}" 上未声明属性或方法 "${prop}"（请在 stubs.${name}.${prop} 中显式声明）`);
    },
    has(_target, prop) {
      return prop === 'calls' || Object.hasOwn(declared, prop);
    },
    ownKeys() {
      return ['calls', ...Reflect.ownKeys(declared)];
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === 'calls' || Object.hasOwn(declared, prop)) {
        return { configurable: true, enumerable: true, value: prop === 'calls' ? calls : declared[prop] };
      }
      return undefined;
    },
  });

  return /** @type {MockService} */ (proxy);
}

/**
 * 合并顶层共享 stubs 与用例局部 stubs（按服务浅合并，局部键覆盖共享键）。
 * @param {StubsMap | undefined} base
 * @param {StubsMap | undefined} override
 * @returns {StubsMap}
 */
function mergeStubs(base, override) {
  /** @type {StubsMap} */
  const out = {};
  if (base) {
    for (const [svc, spec] of Object.entries(base)) {
      out[svc] = { ...spec };
    }
  }
  if (override) {
    for (const [svc, spec] of Object.entries(override)) {
      out[svc] = { ...(out[svc] ?? {}), ...spec };
    }
  }
  return out;
}

/**
 * 判断 Cordis 事件 hook 是否归属于被测插件 fiber（含其注册的子插件 fiber）。
 * @param {{ ctx?: { fiber?: { uid?: number, parent?: { fiber?: unknown } } } }} hook
 * @param {number} targetUid
 */
function isOwnedHook(hook, targetUid) {
  /** @type {any} */
  let f = hook?.ctx?.fiber;
  const seen = new Set();
  while (f && !seen.has(f)) {
    seen.add(f);
    if (f.uid === targetUid) return true;
    const next = f.parent?.fiber;
    if (!next || next === f) break;
    f = next;
  }
  return false;
}

/**
 * 获取被测插件（含子插件）在某事件名下注册的 hook 记录。
 * @param {Context} root
 * @param {number} fiberUid
 * @param {string} eventName
 * @returns {Array<{ callback: (...args: unknown[]) => unknown, ctx?: any }>}
 */
function ownedHooksFor(root, fiberUid, eventName) {
  const hooksMap = /** @type {Record<string, Array<{ callback: (...args: unknown[]) => unknown, ctx?: any }> | undefined>} */ (
    /** @type {any} */ (root.events)?._hooks
  );
  const list = hooksMap?.[eventName];
  if (!Array.isArray(list)) return [];
  return list.filter((h) => isOwnedHook(h, fiberUid));
}

/**
 * 派发事件并校验被测插件的监听回调确实执行且未抛出/拒绝异常。
 * @param {'emit' | 'parallel' | 'serial' | 'bail' | 'waterfall'} mode
 * @param {Context} root
 * @param {number} fiberUid
 * @param {string} eventName
 * @param {unknown[]} args
 */
function dispatchEvent(mode, root, fiberUid, eventName, args) {
  const scope = runScope.getStore();
  if (scope) scope.interactions += 1;

  const owned = ownedHooksFor(root, fiberUid, eventName);
  if (owned.length === 0) {
    throw new Error(`插件未注册事件 "${eventName}" 的监听回调（无法执行 ${mode} 验证）`);
  }

  let invoked = 0;
  /** @type {unknown[]} */
  const capturedErrors = [];
  /** @type {Promise<unknown>[]} */
  const pendingPromises = [];
  const originals = owned.map((hook) => ({ hook, callback: hook.callback }));

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const { hook, callback } of originals) {
      hook.callback = callback;
    }
  };

  for (const { hook, callback } of originals) {
    hook.callback = function wrappedSeamCallback(...cbArgs) {
      invoked += 1;
      // Cordis 已在 _resolve 阶段同步拷贝本轮回调快照；在执行原回调前立即还原全部 hook.callback，
      // 确保 ctx.once 与回调内 dispose() 调用 unregister(name, originalCallback) 时能精确命中并移除监听。
      restore();
      try {
        const res = Reflect.apply(callback, this, cbArgs);
        if (mode === 'emit' && res !== null && (typeof res === 'object' || typeof res === 'function') && typeof (/** @type {any} */ (res).then) === 'function') {
          pendingPromises.push(
            Promise.resolve(res).catch((err) => {
              capturedErrors.push(err);
            }),
          );
        }
        return res;
      } catch (err) {
        capturedErrors.push(err);
        throw err;
      }
    };
  }

  const verifyAfter = () => {
    if (capturedErrors.length > 0) throw capturedErrors[0];
    if (invoked === 0) {
      throw new Error(`派发事件 "${eventName}"（${mode}）后插件监听回调一次未执行（已注册 ${owned.length} 个监听但全部未触发）`);
    }
  };

  if (mode === 'bail') {
    try {
      const result = /** @type {any} */ (root).bail(eventName, ...args);
      verifyAfter();
      return result;
    } finally {
      restore();
    }
  }

  return (async () => {
    try {
      /** @type {unknown} */
      let result;
      if (mode === 'emit') {
        /** @type {any} */ (root).emit(eventName, ...args);
        if (pendingPromises.length > 0) await Promise.all(pendingPromises);
      } else if (mode === 'parallel') {
        await /** @type {any} */ (root).parallel(eventName, ...args);
      } else if (mode === 'serial') {
        result = await /** @type {any} */ (root).serial(eventName, ...args);
      } else {
        result = await /** @type {any} */ (root).waterfall(eventName, ...args);
      }
      verifyAfter();
      return result;
    } finally {
      restore();
    }
  })();
}

/**
 * 在真实 Cordis `new Context()` 上挂载被测插件：
 * 1. 先执行 `setup(root)` 供测试挂载真实上游服务或官方 testkit；
 * 2. 对 `services`（缺省合并 `coupling.json#injectedServices` 与 `plugin.inject`）中尚未提供的服务补齐严格 Mock；
 * 3. `inject` 预检防止缺必需服务导致静默挂起（PENDING）；
 * 4. 挂载插件并等待进入 ACTIVE 状态；返回带事件校验原语和幂等 `dispose()` 的句柄。
 * @param {unknown} plugin
 * @param {MountOptions} [options]
 * @returns {Promise<MountHandle>}
 */
export async function mountPlugin(plugin, options = {}) {
  const scope = runScope.getStore();
  const root = new Context();
  const setupFn = options.setup ?? scope?.setup;
  const config = options.config !== undefined ? options.config : scope?.config;
  const mergedStubs = mergeStubs(scope?.stubs, options.stubs);

  /** @type {Record<string, MockService>} */
  const mocks = {};
  /** @type {import('@deepseek-ai/cordis').Fiber} */
  let fiber;

  try {
    if (setupFn) {
      await setupFn(root);
    }

    const resolvedInject = Inject.resolve(/** @type {any} */ (plugin)?.inject);
    const requiredNames = Object.keys(resolvedInject);
    const serviceSet = new Set(
      options.services !== undefined
        ? options.services
        : [...(scope?.injectedServices ?? []), ...requiredNames],
    );
    for (const name of Object.keys(mergedStubs)) serviceSet.add(name);
    const omitSet = new Set(options.omit ?? []);

    for (const svc of serviceSet) {
      if (omitSet.has(svc)) continue;
      if (root.get(/** @type {any} */ (svc), false) !== undefined) continue;
      const mock = createMockService(svc, mergedStubs[svc]);
      root.provide(/** @type {any} */ (svc), mock);
      mocks[svc] = mock;
    }

    for (const name of requiredNames) {
      if (root.get(/** @type {any} */ (name), false) === undefined) {
        throw new Error(
          `插件挂载前缺少必需的注入服务 "${name}"（声明于 plugin.inject）；请通过 setup 提供真实服务，或在 services / stubs 中补齐（勿放入 omit）`,
        );
      }
    }

    fiber = root.plugin(/** @type {any} */ (plugin), config);
    await fiber.await();
    if (fiber.state !== FIBER_STATE_ACTIVE) {
      throw new Error(`插件未能进入 ACTIVE 状态（当前 state=${fiber.state}）`);
    }
  } catch (err) {
    try {
      await root.fiber.dispose();
    } catch {
      // 保留原始失败原因，清理尽力而为
    }
    throw err;
  }

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await root.fiber.dispose();
  };

  if (scope) {
    scope.mounts += 1;
    scope.disposers.push(dispose);
  }

  const uid = fiber.uid;
  /** @type {MountHandle} */
  const handle = {
    root,
    fiber,
    mocks,
    emit: (event, ...args) => /** @type {Promise<void>} */ (dispatchEvent('emit', root, uid, event, args)),
    parallel: (event, ...args) => /** @type {Promise<void>} */ (dispatchEvent('parallel', root, uid, event, args)),
    serial: (event, ...args) => /** @type {Promise<unknown>} */ (dispatchEvent('serial', root, uid, event, args)),
    bail: (event, ...args) => dispatchEvent('bail', root, uid, event, args),
    waterfall: (event, ...args) => /** @type {Promise<unknown>} */ (dispatchEvent('waterfall', root, uid, event, args)),
    dispose,
  };
  return handle;
}

/**
 * 读取 `<root>/coupling.json` 中的 `injectedServices` 并核对 `schemaVersion === 2`。
 * @param {string} rootDir
 * @returns {string[]}
 */
function readInjectedServices(rootDir) {
  const file = join(rootDir, 'coupling.json');
  if (!existsSync(file)) {
    throw new Error(`runSeamTests 缺少 ${file}；请先运行 scan --write 生成 coupling.json`);
  }
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} JSON 语法损坏：${/** @type {Error} */ (err).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file} 不是合法对象`);
  }
  const obj = /** @type {Record<string, unknown>} */ (data);
  if (obj.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(`${file} 的 schemaVersion 为 ${JSON.stringify(obj.schemaVersion)}（需要 ${EXPECTED_SCHEMA_VERSION}）；请重新运行 scan --write`);
  }
  if (!Array.isArray(obj.injectedServices) || obj.injectedServices.some((x) => typeof x !== 'string')) {
    throw new Error(`${file} 缺少合法的 injectedServices 字符串数组`);
  }
  return /** @type {string[]} */ (obj.injectedServices);
}

/**
 * 自动适配当前测试框架：显式传入 > Vitest（globals 或 ESM import） > Node.js `node:test`。
 * @param {RunSeamTestsOptions} options
 * @returns {{ test: TestRegisterFn, describe?: DescribeRegisterFn }}
 */
function resolveTestRunner(options) {
  if (typeof options.test === 'function') {
    return { test: options.test, describe: options.describe };
  }
  if (process.env.VITEST) {
    const g = /** @type {any} */ (globalThis);
    if (typeof g.test === 'function') {
      return { test: g.test, describe: typeof g.describe === 'function' ? g.describe : undefined };
    }
    if (loadedVitest) {
      return loadedVitest;
    }
    throw new Error('在 Vitest 环境下未能自动加载 test/describe；请启用 globals 或向 runSeamTests 显式传入 { test, describe }');
  }
  const req = createRequire(import.meta.url);
  const nt = req('node:test');
  return { test: nt.test, describe: nt.describe };
}

/**
 * 结合本仓 `coupling.json`、当前运行环境与用户定义的隐含依赖测试，向测试框架注册：
 * 1. 基础真实 `new Context()` 插件挂载测试；
 * 2. 每条 `defineSeamTest` 用例（自动注入共享 `stubs` / `injectedServices`、自动 `dispose`，并校验至少执行了一次真实挂载或事件派发）。
 * @param {RunSeamTestsOptions} options
 */
export function runSeamTests(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('runSeamTests 需要传入配置对象');
  }
  const rootDir = resolve(options.root ?? process.cwd());
  const injectedServices = readInjectedServices(rootDir);
  const runner = resolveTestRunner(options);
  const cases = options.tests ?? [];

  const registerAll = () => {
    runner.test('mounts plugin in real Cordis Context', async () => {
      const pluginInject = Object.keys(Inject.resolve(/** @type {any} */ (options.plugin)?.inject));
      const handle = await mountPlugin(options.plugin, {
        config: options.config,
        setup: options.setup,
        stubs: options.stubs,
        services: [...new Set([...injectedServices, ...pluginInject])],
      });
      try {
        // 已通过 inject 预检、apply 执行与 ACTIVE 状态校验
      } finally {
        await handle.dispose();
      }
    });

    for (const item of cases) {
      if (!item || typeof item.id !== 'string' || typeof item.fn !== 'function') {
        throw new TypeError('runSeamTests.tests 中的每一项都必须由 defineSeamTest(id, fn) 创建');
      }
      runner.test(`seam: ${item.id}`, async () => {
        /** @type {RunScope} */
        const scope = {
          injectedServices,
          stubs: options.stubs,
          config: options.config,
          setup: options.setup,
          mounts: 0,
          interactions: 0,
          disposers: [],
        };
        await runScope.run(scope, async () => {
          try {
            await item.fn({ mountPlugin });
          } finally {
            for (const dispose of [...scope.disposers].reverse()) {
              await dispose();
            }
          }
          if (scope.mounts === 0 && scope.interactions === 0) {
            throw new Error(`隐含依赖测试 "${item.id}" 未执行任何 mountPlugin 或事件派发（禁止空函数假通过）`);
          }
        });
      });
    }
  };

  if (typeof runner.describe === 'function') {
    runner.describe('dsh-seam', registerAll);
  } else {
    registerAll();
  }
}
