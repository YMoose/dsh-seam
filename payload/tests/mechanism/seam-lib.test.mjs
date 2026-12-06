// DSH 耦合面测试库（payload/tests/seam/index.mjs）机制测试：
//   - Understanding B 严格 Mock（声明属性/方法记录 calls、未声明访问抛错、仅豁免 then/inspect/Symbol.*）
//   - mountPlugin（真实 Context、setup 真实服务优先、injectedServices 补齐 Mock、omit 降级、inject 预检防 PENDING 挂起、幂等 dispose）
//   - 事件派发校验（emit 含异步拒绝 / parallel / serial / bail / waterfall、子插件 hook 归属、未注册与未触发抛错）
//   - runSeamTests（顶层共享 stubs + 用例覆盖、禁止空函数假通过、coupling.json v2 校验、自定义 runner 与真实 node --test 子进程）

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMockService, defineSeamTest, mountPlugin, runSeamTests } from '../seam/index.mjs';
import { REPO_ROOT } from './helpers.mjs';

test('createMockService（Understanding B 严格策略）：记录 calls、返回属性与桩值、未声明即抛错、豁免 then/inspect/Symbol', () => {
  const mock = createMockService('sessions', {
    version: '1.0',
    get(/** @type {string} */ id) {
      return { id, title: `title-${id}` };
    },
  });

  assert.equal(mock.version, '1.0');
  const getFn = /** @type {(id: string) => unknown} */ (mock.get);
  assert.deepEqual(getFn('s1'), { id: 's1', title: 'title-s1' });
  assert.deepEqual(mock.calls, [{ method: 'get', args: ['s1'] }]);

  // 仅豁免 then / inspect / Symbol.*
  assert.equal(mock.then, undefined);
  assert.equal(mock.inspect, undefined);
  assert.equal(mock[Symbol.toStringTag], undefined);

  // 未声明的方法或属性访问直接抛错（不做命名启发式豁免）
  assert.throws(() => mock.unknownProp, /未声明属性或方法 "unknownProp"/);
  assert.throws(() => mock.on, /未声明属性或方法 "on"/);
  assert.throws(() => mock.toString, /未声明属性或方法 "toString"/);
});

test('mountPlugin：setup 真实服务优先、Mock 补齐、omit 省略可选服务、inject 预检防挂起与幂等 dispose', async () => {
  let cleanedUp = 0;
  let seenOptional = false;
  const plugin = {
    name: 'sample-plugin',
    inject: ['sessions'],
    /** @param {any} ctx */
    apply(ctx) {
      const s = ctx.sessions.get('a');
      assert.equal(s.id, 'a');
      seenOptional = ctx.get('optionalSvc', false) !== undefined;
      ctx.effect(() => () => {
        cleanedUp += 1;
      });
    },
  };

  // 1. 正常挂载 + setup 提供真实服务时不覆盖 + 幂等 dispose
  const realSessions = { get: (/** @type {string} */ id) => ({ id, real: true }) };
  const h1 = await mountPlugin(plugin, {
    services: ['sessions', 'optionalSvc'],
    setup(root) {
      root.provide(/** @type {any} */ ('sessions'), realSessions);
    },
    stubs: { optionalSvc: { flag: true } },
  });
  assert.equal(h1.mocks.sessions, undefined, 'setup 已提供的真实服务不应被 Mock 覆盖');
  assert.ok(h1.mocks.optionalSvc, '其余服务应由测试库补齐 Mock');
  assert.equal(seenOptional, true);
  await h1.dispose();
  await h1.dispose(); // 幂等
  assert.equal(cleanedUp, 1);

  // 2. omit 故意省略可选服务验证降级
  const h2 = await mountPlugin(plugin, {
    services: ['sessions', 'optionalSvc'],
    omit: ['optionalSvc'],
    stubs: { sessions: { get: (/** @type {string} */ id) => ({ id }) } },
  });
  assert.equal(seenOptional, false);
  await h2.dispose();

  // 3. omit 必需服务（声明在 plugin.inject）→ inject 预检立即失败，不挂起
  await assert.rejects(
    () => mountPlugin(plugin, { services: ['sessions'], omit: ['sessions'] }),
    /缺少必需的注入服务 "sessions"/,
  );
});

test('mountPlugin 事件派发与回调执行校验：emit(同步/异步拒绝)、parallel、serial、bail、waterfall、子插件 hook 与防空跑', async () => {
  /** @type {string[]} */
  const seen = [];
  const plugin = {
    name: 'event-plugin',
    /** @param {any} ctx */
    apply(ctx) {
      ctx.on('demo/sync', (/** @type {string} */ msg) => {
        seen.push(msg);
      });
      ctx.on('demo/async-fail', async () => {
        await Promise.resolve();
        throw new Error('async callback boom');
      });
      ctx.on('demo/sync-fail', () => {
        throw new Error('sync callback boom');
      });
      ctx.on('demo/bail', (/** @type {number} */ n) => n * 10);
      ctx.on('demo/wf', (/** @type {number} */ n, /** @type {() => number} */ next) => next() + n);
      ctx.plugin({
        name: 'child-plugin',
        /** @param {any} sub */
        apply(sub) {
          sub.on('demo/child', (/** @type {string} */ v) => {
            seen.push(`child:${v}`);
          });
        },
      });
    },
  };

  const h = await mountPlugin(plugin);
  try {
    await h.emit('demo/sync', 'hello');
    await h.parallel('demo/child', 'ok');
    assert.deepEqual(seen, ['hello', 'child:ok']);
    assert.equal(h.bail('demo/bail', 3), 30);
    assert.equal(await h.serial('demo/bail', 4), 40);
    assert.equal(await h.waterfall('demo/wf', 5, () => 100), 105);

    // emit 必须捕获异步回调抛出的拒绝异常
    await assert.rejects(() => h.emit('demo/async-fail'), /async callback boom/);
    // 同步回调抛错立即失败
    await assert.rejects(() => h.emit('demo/sync-fail'), /sync callback boom/);
    // 未注册事件名派发立即失败（防止空跑通过）
    assert.throws(() => h.emit('demo/not-registered'), /未注册事件 "demo\/not-registered"/);
  } finally {
    await h.dispose();
  }
});

test('runSeamTests：顶层共享 stubs + 用例覆盖、禁止空函数假通过、coupling.json 校验与自定义 runner 适配', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-suite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const plugin = {
    name: 'suite-plugin',
    inject: ['sessions'],
    /** @param {any} ctx */
    apply(ctx) {
      ctx.sessions.init();
      ctx.on('ev/run', () => {
        return ctx.sessions.read();
      });
    },
  };

  // 缺 coupling.json → 立即报错
  assert.throws(() => runSeamTests({ plugin, root: dir, test: () => {} }), /缺少.*coupling\.json/);

  // 旧版 schemaVersion 1 → 立即报错
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 1, injectedServices: ['sessions'] }));
  assert.throws(() => runSeamTests({ plugin, root: dir, test: () => {} }), /schemaVersion/);

  // 合法 v2 coupling.json
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, injectedServices: ['sessions'] }));

  /** @type {Array<{ name: string, fn: () => void | Promise<void> }>} */
  const registered = [];
  runSeamTests({
    plugin,
    root: dir,
    stubs: { sessions: { init: () => 'ok', read: () => 'shared-val' } },
    describe: (_title, fn) => fn(),
    test: (name, fn) => {
      registered.push({ name, fn });
    },
    tests: [
      defineSeamTest('src/index.ts#apply:as:shared', async () => {
        const h = await mountPlugin(plugin);
        assert.equal(h.bail('ev/run'), 'shared-val');
      }),
      defineSeamTest('src/index.ts#apply:as:override', async ({ mountPlugin: mount }) => {
        const h = await mount(plugin, { stubs: { sessions: { read: () => 'case-val' } } });
        assert.equal(h.bail('ev/run'), 'case-val');
        // 共享 stubs 上的 init 仍保留并被调用
        assert.ok(h.mocks.sessions.calls.some((c) => c.method === 'init'));
      }),
      defineSeamTest('src/index.ts#apply:as:empty', () => {}),
    ],
  });

  assert.equal(registered.length, 4, '应注册 1 个基础挂载测试 + 3 条 seam 测试');
  await registered[0].fn(); // 基础挂载测试通过
  await registered[1].fn(); // 共享 stubs 用例通过
  await registered[2].fn(); // 局部覆盖 stubs 用例通过
  await assert.rejects(async () => await registered[3].fn(), /禁止空函数假通过/);
});

test('runSeamTests 端到端适配原生 node:test 子进程（剥离 NODE_TEST_CONTEXT）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-nodetest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, injectedServices: ['sessions'] }));

  const seamIndexUrl = pathToFileURL(join(REPO_ROOT, 'payload', 'tests', 'seam', 'index.mjs')).href;
  const testFile = join(dir, 'seam.test.mjs');
  writeFileSync(
    testFile,
    `import assert from 'node:assert/strict';
import { defineSeamTest, mountPlugin, runSeamTests } from ${JSON.stringify(seamIndexUrl)};
const plugin = {
  name: 'e2e',
  inject: ['sessions'],
  apply(ctx) {
    ctx.on('ping', () => ctx.sessions.pong());
  },
};
runSeamTests({
  plugin,
  root: ${JSON.stringify(dir)},
  stubs: { sessions: { pong: () => 'PONG' } },
  tests: [
    defineSeamTest('src/index.ts#apply:as:x', async () => {
      const h = await mountPlugin(plugin);
      assert.equal(h.bail('ping'), 'PONG');
    }),
  ],
});
`,
  );

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', testFile], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('runSeamTests 在 Vitest 默认模式（globals: false + ESM-only vitest）下通过 ESM import 自动加载 test/describe', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-vitest-esm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, 'node_modules', '@deepseek-ai'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'vitest'), { recursive: true });
  mkdirSync(join(dir, 'tests', 'seam'), { recursive: true });

  symlinkSync(
    join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'cordis'),
    join(dir, 'node_modules', '@deepseek-ai', 'cordis'),
    'junction',
  );
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vitest-esm-fixture', type: 'module' }));
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, injectedServices: ['sessions'] }));
  copyFileSync(join(REPO_ROOT, 'payload', 'tests', 'seam', 'index.mjs'), join(dir, 'tests', 'seam', 'index.mjs'));

  // 模拟 Vitest 4/5：CJS require('vitest') 必抛错，仅 ESM import('vitest') 可用
  writeFileSync(
    join(dir, 'node_modules', 'vitest', 'package.json'),
    JSON.stringify({
      name: 'vitest',
      version: '4.1.0',
      exports: { '.': { import: './index.mjs', require: './index.cjs' } },
    }),
  );
  writeFileSync(
    join(dir, 'node_modules', 'vitest', 'index.cjs'),
    `throw new Error('Vitest cannot be imported in a CommonJS module using require()');\n`,
  );
  writeFileSync(
    join(dir, 'node_modules', 'vitest', 'index.mjs'),
    `export const registered = [];
export function describe(title, fn) { registered.push({ kind: 'describe', title }); fn(); }
export function test(name, fn) { registered.push({ kind: 'test', name, fn }); }
`,
  );

  const testFile = join(dir, 'tests', 'seam.test.mjs');
  writeFileSync(
    testFile,
    `import assert from 'node:assert/strict';
import { registered } from 'vitest';
import { defineSeamTest, mountPlugin, runSeamTests } from './seam/index.mjs';

const plugin = {
  name: 'vitest-esm-plugin',
  inject: ['sessions'],
  apply(ctx) {
    ctx.on('ping', () => ctx.sessions.pong());
  },
};

runSeamTests({
  plugin,
  root: ${JSON.stringify(dir)},
  stubs: { sessions: { pong: () => 'PONG' } },
  tests: [
    defineSeamTest('src/index.ts#apply:as:x', async () => {
      const h = await mountPlugin(plugin);
      assert.equal(h.bail('ping'), 'PONG');
    }),
  ],
});

const tests = registered.filter((x) => x.kind === 'test');
assert.equal(tests.length, 2);
for (const item of tests) await item.fn();
`,
  );

  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, VITEST: 'true' };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [testFile], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('I8：mountPlugin 在 setup / inject 预检失败路径自动回收已挂载资源，正常路径 handle.dispose() 幂等回收全部资源', async () => {
  // 1. setup(root) 挂载带 effect 的预装插件后抛错 → mountPlugin reject，已挂 fiber 与 effect 必须全部回收
  let active = 0;
  let disposed = 0;
  /** @type {any} */
  let setupFiber = null;
  const setupPlugin = {
    name: 'setup-fixture-plugin',
    /** @param {any} ctx */
    apply(ctx) {
      ctx.effect(() => {
        active += 1;
        return () => {
          active -= 1;
          disposed += 1;
        };
      });
    },
  };
  const targetPlugin = {
    name: 'target-plugin',
    inject: ['sessions'],
    /** @param {any} _ctx */
    apply(_ctx) {},
  };

  await assert.rejects(
    () =>
      mountPlugin(targetPlugin, {
        async setup(root) {
          setupFiber = root.plugin(setupPlugin);
          await setupFiber.await();
          throw new Error('setup boom');
        },
      }),
    /setup boom/,
  );
  assert.notEqual(setupFiber.state, 2, 'setup 失败后已挂载的 fiber 不得保持 ACTIVE');
  assert.deepEqual({ active, disposed }, { active: 0, disposed: 1 }, 'setup 失败后已注册的 effect 必须全部回收');

  // 2. setup 成功挂载后，inject 预检失败 → 已挂 setup 插件同样必须回收
  let preflightDisposed = 0;
  await assert.rejects(
    () =>
      mountPlugin(targetPlugin, {
        services: ['sessions'],
        omit: ['sessions'],
        async setup(root) {
          const f = root.plugin({
            name: 'preflight-setup',
            /** @param {any} ctx */
            apply(ctx) {
              ctx.effect(() => () => {
                preflightDisposed += 1;
              });
            },
          });
          await f.await();
        },
      }),
    /缺少必需的注入服务 "sessions"/,
  );
  assert.equal(preflightDisposed, 1, 'inject 预检失败后 setup 已挂载的插件必须回收');

  // 3. 正对照：正常挂载并调用 handle.dispose() 幂等回收 setup 与目标插件全部资源
  let okSetupDisposed = 0;
  let okTargetDisposed = 0;
  const h = await mountPlugin(
    {
      name: 'ok-target',
      /** @param {any} ctx */
      apply(ctx) {
        ctx.effect(() => () => {
          okTargetDisposed += 1;
        });
      },
    },
    {
      async setup(root) {
        const f = root.plugin({
          name: 'ok-setup',
          /** @param {any} ctx */
          apply(ctx) {
            ctx.effect(() => () => {
              okSetupDisposed += 1;
            });
          },
        });
        await f.await();
      },
    },
  );
  await h.dispose();
  await h.dispose();
  assert.equal(okTargetDisposed, 1);
  assert.equal(okSetupDisposed, 1);
});

test('mountPlugin 与 runSeamTests 默认按 coupling.json#injectedServices 与 plugin.inject 共同补齐服务，显式 services 仍严格覆盖', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-seam-union-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 模拟静态扫描只采到 apply 内 ctx.inject(['optionalSvc'])，漏掉非常量字面量的顶层 plugin.inject
  writeFileSync(join(dir, 'coupling.json'), JSON.stringify({ schemaVersion: 2, injectedServices: ['optionalSvc'] }));

  const DEPS = ['sessions'];
  let seenOptional = false;
  const plugin = {
    name: 'non-literal-inject-plugin',
    inject: DEPS,
    /** @param {any} ctx */
    apply(ctx) {
      seenOptional = ctx.get('optionalSvc', false) !== undefined;
      ctx.on('ev/check', () => ctx.sessions.ping());
    },
  };
  const subPlugin = {
    name: 'sub-plugin-with-own-inject',
    inject: ['subSvc'],
    /** @param {any} ctx */
    apply(ctx) {
      ctx.on('ev/sub', () => ctx.subSvc.ok());
    },
  };

  /** @type {Array<{ name: string, fn: () => void | Promise<void> }>} */
  const registered = [];
  runSeamTests({
    plugin,
    root: dir,
    stubs: { optionalSvc: { enabled: true } },
    describe: (_title, fn) => fn(),
    test: (name, fn) => {
      registered.push({ name, fn });
    },
    tests: [
      defineSeamTest('src/index.ts#apply:as:union', async ({ mountPlugin: mount }) => {
        // 未显式传 services：应同时补齐 coupling.json 的 optionalSvc 与 plugin.inject 的 sessions
        const h = await mount(plugin, { stubs: { sessions: { ping: () => 'pong' } } });
        assert.equal(seenOptional, true);
        assert.equal(h.bail('ev/check'), 'pong');
        // 挂载声明了自身 inject 的辅助子插件时，也不应被外层 coupling.json 屏蔽
        const sub = await mount(subPlugin, { stubs: { subSvc: { ok: () => 'sub-ok' } } });
        assert.equal(sub.bail('ev/sub'), 'sub-ok');
        // 显式传入 services: [] 时仍严格按传入清单覆盖，触发 inject 预检报错
        await assert.rejects(() => mount(plugin, { services: [] }), /缺少必需的注入服务 "sessions"/);
      }),
      defineSeamTest('src/index.ts#apply:as:omit', async ({ mountPlugin: mount }) => {
        const h = await mount(plugin, { omit: ['optionalSvc'] });
        assert.equal(seenOptional, false);
        await h.dispose();
      }),
    ],
  });

  assert.equal(registered.length, 3);
  await registered[0].fn(); // 基础挂载测试：sessions 占位放行且未在 apply 访问其方法，应通过
  await registered[1].fn(); // 联合补齐 + 子插件 + 显式 services 覆盖
  await registered[2].fn(); // omit 省略可选服务降级
});

test('dispatchEvent 保持 Cordis ctx.once 一次触发语义，且不破坏回调内 dispose 自卸载与同事件卸载其他监听', async () => {
  let onceCalls = 0;
  let selfDisposeCalls = 0;
  let otherCalls = 0;

  const plugin = {
    name: 'once-and-dispose-plugin',
    /** @param {any} ctx */
    apply(ctx) {
      ctx.once('ev/once', () => {
        onceCalls += 1;
      });
      const disposeSelf = ctx.on('ev/self-dispose', () => {
        selfDisposeCalls += 1;
        disposeSelf();
      });
      /** @type {() => boolean} */
      let disposeOther = () => false;
      ctx.on('ev/cross-dispose', () => {
        disposeOther();
      });
      disposeOther = ctx.on('ev/cross-dispose', () => {
        otherCalls += 1;
      });
    },
  };

  const h = await mountPlugin(plugin);
  try {
    await h.emit('ev/once');
    assert.equal(onceCalls, 1);
    // ctx.once 触发一次后必须已被卸载，二次派发应报未注册且原始 root.emit 不再触发
    assert.throws(() => h.emit('ev/once'), /未注册事件 "ev\/once"/);
    /** @type {any} */ (h.root).emit('ev/once');
    assert.equal(onceCalls, 1);

    await h.emit('ev/self-dispose');
    assert.equal(selfDisposeCalls, 1);
    assert.throws(() => h.emit('ev/self-dispose'), /未注册事件 "ev\/self-dispose"/);

    await h.emit('ev/cross-dispose');
    assert.equal(otherCalls, 1, '本次快照内的第二个监听照常执行');
    // 下次派发时被第一个监听卸载掉的第二个监听不得再次执行
    await h.emit('ev/cross-dispose');
    assert.equal(otherCalls, 1, '回调内卸载同事件其他监听后，后续派发不得再次触发被卸载的监听');
  } finally {
    await h.dispose();
  }
});
