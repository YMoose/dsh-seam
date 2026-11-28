import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * verify 的输入门（design.md 原则 8，批 3 G5）：契约文件「存在、可解析、是
 * 契约对象、schema 受支持、通过白名单」五查先于环境判定——文件缺失或 JSON
 * 损坏时就地报错返回 exit 2（无调用栈）；脱离插件包目录的孤儿 coupling.json
 * 位置参数同样在用法门拦截（exit 2）；多包递归场景下按包隔离失败并按
 * max(2 > 1 > 0) 汇总退出码。
 *
 * 三态退出码（docs/target-discovery-exit2.md / AGENTS 信号源归因）：
 * 输入门失败、用法错误与依赖环境缺失属「问题空间外、未能完成验证」→ exit 2；
 * 契约编译失败（探针红、ambient 断裂）属问题空间内违约 → exit 1。
 */

function locate(candidates: string[]): string {
  for (const candidate of candidates) {
    const path = fileURLToPath(new URL(candidate, import.meta.url))
    if (existsSync(path)) return path
  }
  assert.fail(`cannot locate payload file (tried ${candidates.join(', ')})`)
}

const ANALYZE = locate(['../../scripts/analyze-dsh-coupling.mjs'])
const VERIFY = locate(['../../scripts/verify-coupling.mjs'])

function writePackage(dir: string, name: string, version: string, dts: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name, version, types: './index.d.ts', main: './index.js' }, null, 2)}\n`)
  writeFileSync(join(dir, 'index.d.ts'), dts)
  writeFileSync(join(dir, 'index.js'), '')
}

/** 健康仓 fixture：mock 上游 + L1 显式 import，scan 后 verify 全绿。 */
function writeHealthyRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-input-gate-'))
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'fixture-input-gate',
    private: true,
    type: 'module',
    devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
  }, null, 2)}\n`)
  writePackage(join(root, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
    'export interface AgentHandle { id: string }\n')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.ts'),
    "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
    + 'export function render(handle: AgentHandle): string { return handle.id }\n')
  return root
}

function runVerify(root: string, args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const hasExplicitRoot = args.includes('--root') || args.includes('--repo')
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (hasExplicitRoot) {
    delete env.DSH_SEAM_ROOT
    delete env.DSH_LOG_ENHANCE_ROOT
  } else {
    env.DSH_SEAM_ROOT = root
  }
  const result = spawnSync(process.execPath, [VERIFY, ...args], {
    encoding: 'utf8', timeout: 120_000, cwd: root, env,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('verify fails cleanly (no stack trace) when coupling.json is missing in the plugin package', () => {
  const root = writeHealthyRepo()
  try {
    const verified = runVerify(root)
    assert.equal(verified.status, 2, 'a missing contract file must fail the input gate as exit 2 (outside the problem space)')
    assert.match(verified.stderr, /coupling\.json/, 'the error must name the offending file')
    assert.match(verified.stderr, /not found|不存在/i, 'the error must say what is wrong')
    assert.doesNotMatch(verified.stderr, /\n\s+at\s/, 'an uncaught-exception stack trace is not a gate message (principle 8: report in place)')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify fails cleanly on a coupling.json that is not valid JSON', () => {
  const root = writeHealthyRepo()
  try {
    writeFileSync(join(root, 'coupling.json'), '{"packages": ')
    const verified = runVerify(root)
    assert.equal(verified.status, 2, 'an unparseable contract file must fail the input gate as exit 2')
    assert.match(verified.stderr, /coupling\.json/, 'the error must name the offending file')
    assert.match(verified.stderr, /JSON/i, 'the error must say what is wrong')
    assert.doesNotMatch(verified.stderr, /\n\s+at\s/, 'no stack traces in gate messages')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- A4 后半：合法 JSON ≠ 契约对象（外部 review A4 的另一半） ----
//
// 「可解析」只保证是合法 JSON；`{}` / `[1,2]` / `"str"` / `null` 都能过
// JSON.parse，但拿去当契约用会在深处崩溃：非对象形态在
// probeSpecsFromCoupling 内 Object.entries(undefined) 裸栈（engine.ts:246），
// null 在输入门的 schemaVersion 读取处裸栈（verify-coupling.mjs）。
// `{}` 最隐蔽——过身份检查、过 schema 缺省，死在结构消费点。
// 且无依赖环境下这些形态还会先走 skip 分支 → exit 0 假绿，所以本
// 测试必须用带依赖的 fixture 把执行推过环境判定。「是契约对象」
// （身份 + fieldPaths 最低结构）是输入门的第四查，先于 schema 检查
// （null 恰好是被 schemaVersion 读取炸掉的）。
const NON_OBJECT_SHAPES = ['{}', '[1,2]', '"str"', 'null'] as const

test('verify fails cleanly when coupling.json is valid JSON but not a contract object (A4 second half)', () => {
  const root = writeHealthyRepo()
  try {
    for (const shape of NON_OBJECT_SHAPES) {
      writeFileSync(join(root, 'coupling.json'), `${shape}\n`)
      const verified = runVerify(root)
      assert.equal(verified.status, 2, `shape ${shape} must fail the input gate as exit 2, got exit ${verified.status}`)
      assert.match(verified.stderr, /coupling\.json/, `shape ${shape}: the error must name the offending file`)
      assert.match(verified.stderr, /contract|契约/i, `shape ${shape}: the error must say what is wrong`)
      assert.doesNotMatch(verified.stderr, /\n\s+at\s/, `shape ${shape}: no stack traces in gate messages`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- L5：verify 的 root 锚定指定插件包（决策 15：目标单位=包根） ----

test('a missing coupling.json fails even when no @deepseek-ai packages are installed (input gate precedes the skip branch)', () => {
  // review 原始形态（G5）：依赖探测曾排在文件读取之前——「无依赖 + 契约
  // 缺失」走 skip 分支 exit 0，CI 依赖未安装/契约缺失/schema 不受支持
  // 都可能被静默跳过。输入门必须先行。
  const root = mkdtempSync(join(tmpdir(), 'dsh-input-gate-bare-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-input-gate-bare', private: true, type: 'module',
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    const verified = runVerify(root)
    assert.equal(verified.status, 2,
      `the input gate must reject a missing contract before the no-dependencies skip:\n${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stderr, /coupling\.json/)
    assert.doesNotMatch(verified.stdout, /skipped/, 'a missing file must never read as a clean skip')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify anchors each target to its own package root via --root, not the process cwd (L5)', () => {
  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-l5-mono-'))
  try {
    // workspaces 提升布局：上游装在仓根 node_modules；子包带 L1 锚定与一个
    // 断裂的 ambient 声明（上游不导出 AgentHandle）。
    writeFileSync(join(monorepo, 'package.json'), `${JSON.stringify({
      name: 'mono-root', private: true, workspaces: ['packages/*'],
    }, null, 2)}\n`)
    writePackage(join(monorepo, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
      'export interface Other { ok: string }\n')
    const pkg = join(monorepo, 'packages', 'foo')
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({
      name: '@scope/foo', version: '0.0.0', type: 'module',
      devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
    }, null, 2)}\n`)
    writeFileSync(join(pkg, 'src', 'index.ts'),
      "import type { Other } from '@deepseek-ai/dsh-foo'\n"
      + 'export function render(value: Other): string { return value.ok }\n')
    writeFileSync(join(pkg, 'ambient.d.ts'),
      "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
      + "declare module 'fixture-l5' {\n"
      + '  export interface Handle extends AgentHandle { extra: string }\n'
      + '}\n')
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: pkg, env: { ...process.env, DSH_SEAM_ROOT: pkg },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    // 从仓根跑子包验证：cwd ≠ 包根。--root 显式锚定子包根目录，ambient 收集
    // 与向上 node_modules 查找均从子包根出发（无 TS1287 假红且断裂可见）。
    const verified = runVerify(monorepo, ['--root', 'packages/foo'])
    assert.equal(verified.status, 1,
      `a broken ambient .d.ts is an in-scope contract failure from any cwd (L5 root anchoring + decision 19 A1):\n${verified.stdout}\n${verified.stderr}`)
    const output = `${verified.stdout}\n${verified.stderr}`
    assert.match(output, /1\/1 probes compile clean/, 'the probe verdict stays green from any cwd')
    assert.match(output, /ambient\.d\.ts/, 'ambient collection stays anchored to the package (visibility survives cwd changes)')
    assert.match(output, /AgentHandle/, 'the ambient breakage is still listed and gates the run')
    assert.doesNotMatch(output, /TS1287/, 'no module-semantics false red from a misanchored root')
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})

// ---- 三态退出码：用法/参数错误 = 问题空间外（exit 2） ----

test('usage errors (positional coupling.json, unknown option, missing --root/--types-root value) exit 2', () => {
  const root = writeHealthyRepo()
  try {
    const positional = runVerify(root, ['coupling.json'])
    assert.equal(positional.status, 2, 'positional coupling.json arguments are rejected (verify operates on plugin package roots)')
    assert.match(positional.stderr, /unexpected argument/)

    const unknown = runVerify(root, ['--frob'])
    assert.equal(unknown.status, 2, 'unknown options are usage errors (exit 2)')
    assert.match(unknown.stderr, /unknown option/)

    const danglingTypesRoot = runVerify(root, ['--types-root'])
    assert.equal(danglingTypesRoot.status, 2, 'a missing --types-root value is a usage error (exit 2)')
    assert.match(danglingTypesRoot.stderr, /--types-root/)

    const danglingRoot = runVerify(root, ['--root'])
    assert.equal(danglingRoot.status, 2, 'a missing --root value is a usage error (exit 2)')
    assert.match(danglingRoot.stderr, /--root/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 依赖环境门（docs/target-discovery-exit2.md：nodeModulesBase === null） ----

/** 手写最小契约到插件包根 coupling.json（绕过扫描器，聚焦环境判定本身）。 */
function writeBareCoupling(root: string, withPackageRefs: boolean): string {
  const path = join(root, 'coupling.json')
  writeFileSync(path, `${JSON.stringify({
    schemaVersion: 1,
    packages: withPackageRefs ? { '@deepseek-ai/dsh-foo': {} } : {},
    injectedServices: [],
    srcHooks: [],
    testHooks: [],
    ctxAccesses: {},
    fieldPaths: withPackageRefs
      ? { '@deepseek-ai/dsh-foo': { id: { rootType: 'AgentHandle', accesses: [{ site: 'src/index.ts:1', guards: [] }] } } }
      : {},
    discriminants: {},
  }, null, 2)}\n`)
  return path
}

test('declared @deepseek-ai deps without node_modules is an environment failure (exit 2), never a green skip', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-env-gate-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-env-gate', private: true, type: 'module',
      devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeBareCoupling(root, true)
    const verified = runVerify(root)
    assert.equal(verified.status, 2,
      `declared deps + missing node_modules is 2.2.1 environment failure:\n${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stderr, /missing @deepseek-ai\/\* in node_modules/, 'the error names the missing environment')
    assert.doesNotMatch(verified.stdout, /skipped/, 'an unmet dependency tree must never read as a clean skip')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('coupling package references without node_modules fail as exit 2 even when package.json declares nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-env-gate-bare-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-env-gate-bare', private: true, type: 'module',
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeBareCoupling(root, true)
    const verified = runVerify(root)
    assert.equal(verified.status, 2,
      `a contract with non-empty package references needs a dependency tree:\n${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stderr, /missing @deepseek-ai\/\* in node_modules/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Q1-2 / Q1-3（docs/target-discovery-exit2.md 场景 4 统一准入）：零声明 +
// 零耦合不再是「显式 skip 绿」——统一准入判定先于环境判定：
// ① 完全无关的非插件目录（无 @deepseek-ai/* 依赖、无 package.json#dsh、
//    无 engines.dsh）像 git 一样拒绝：exit 2 具名报错，--write 绝不落盘
//    空 coupling.json；
// ② 凭 dsh / engines.dsh 清单字段准入的纯清单插件（dsh-nce 形态）是合法
//    的零静态类型探针目标——显式边界提示 + exit 0，绝不是 skip。
test('a completely unrelated non-plugin directory fails verify and scan --write as exit 2 (not a DSH plugin package)', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-env-gate-empty-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-env-gate-empty', private: true, type: 'module',
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeBareCoupling(root, false)
    const verified = runVerify(root)
    assert.equal(verified.status, 2,
      `an unrelated directory holding a zero-coupling contract is not a verification target:\n${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stderr, /not a DSH plugin package/, 'the refusal names the admission verdict')
    assert.doesNotMatch(verified.stdout, /skipped/, 'a non-plugin target must never read as a clean skip')

    // 扫描侧同一规则（Q1-2）：--write 拒绝，且绝不落盘空 coupling.json。
    rmSync(join(root, 'coupling.json'), { force: true })
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 2, `scan --write on a non-plugin directory must refuse:\n${scanned.stdout}\n${scanned.stderr}`)
    assert.match(scanned.stderr, /not a DSH plugin package/)
    assert.equal(existsSync(join(root, 'coupling.json')), false, 'a refused scan must never write an empty coupling.json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a manifest-only plugin (engines.dsh) with a zero-coupling contract stays green with the explicit hint', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-env-gate-manifest-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-env-gate-manifest', private: true, type: 'module',
      engines: { dsh: '^0.2.0' },
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeBareCoupling(root, false)
    const verified = runVerify(root)
    assert.equal(verified.status, 0,
      `a manifest-admitted plugin with zero static probes is a legal green target:\n${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stdout, /0\/0 probes compile clean/, 'the verdict line keeps its familiar shape')
    assert.match(verified.stdout, /no type-anchored surfaces/i, 'the hint names the empty anchor surface')
    assert.match(verified.stdout, /manifest\/runtime-only coupling/, 'the hint names the manifest/runtime-only admission basis')
    assert.match(verified.stdout, /does not apply/i, 'the hint states the type contract does not apply here')
    assert.doesNotMatch(verified.stdout, /skipped/, 'this is an explicit zero-probe verdict, not a skip')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 输入门第 5 查：代码合成白名单校验（读路径前置） ----
//
// 契约里的包名、属性访问链、rootType 与判别字面量会被直接合成进探针
// TypeScript 代码——引号/分号/换行等既是非法字符也是代码注入面，必须在
// 进入引擎前拦截（exit 2：契约不被接受，未进入问题空间裁决）。

function writeCoupling(root: string, coupling: Record<string, unknown>): void {
  writeFileSync(join(root, 'coupling.json'), `${JSON.stringify(coupling, null, 2)}\n`)
}

test('coupling keys and synthesized identifiers pass a whitelist gate before the engine runs', () => {
  const root = writeHealthyRepo()
  try {
    // 注入形态的包名（引号 + 代码序列）。
    writeCoupling(root, {
      packages: { "@deepseek-ai/ok'; import { x } from 'evil'": {} },
      fieldPaths: {}, discriminants: {},
    })
    const packageRejected = runVerify(root)
    assert.equal(packageRejected.status, 2, 'a package key failing the whitelist must be rejected as exit 2')
    assert.match(packageRejected.stderr, /whitelist|白名单|injection|注入/i)

    // 注入形态的 rootType（引号但不是合法的 import(...) 类型引用）。
    writeCoupling(root, {
      packages: { '@deepseek-ai/dsh-foo': {} },
      fieldPaths: { '@deepseek-ai/dsh-foo': { id: { rootType: "AgentHandle'; import 'evil", accesses: [{ site: 'src/index.ts:1', guards: [] }] } } },
      discriminants: {},
    })
    const rootTypeRejected = runVerify(root)
    assert.equal(rootTypeRejected.status, 2, 'a rootType with quotes outside the import(...) form must be rejected')
    assert.match(rootTypeRejected.stderr, /rootType/i)

    // 注入形态的属性访问链（分号 + 换行序列）。
    writeCoupling(root, {
      packages: { '@deepseek-ai/dsh-foo': {} },
      fieldPaths: { '@deepseek-ai/dsh-foo': { 'id; void x': { rootType: 'AgentHandle', accesses: [{ site: 'src/index.ts:1', guards: [] }] } } },
      discriminants: {},
    })
    const pathRejected = runVerify(root)
    assert.equal(pathRejected.status, 2, 'a property chain with semicolons must be rejected')
    assert.match(pathRejected.stderr, /id; void x|whitelist|白名单/i)

    // 注入形态的判别字面量（内嵌引号会破坏 `=== '<literal>'` 合成）。
    writeCoupling(root, {
      packages: { '@deepseek-ai/dsh-foo': {} },
      fieldPaths: {},
      discriminants: { '@deepseek-ai/dsh-foo': { type: ["ca'll"] } },
    })
    const literalRejected = runVerify(root)
    assert.equal(literalRejected.status, 2, 'a discriminant literal with an embedded quote must be rejected')

    // 合法 import(...) 类型引用形态不被误拦（封闭白名单的准入面），且作为
    // 完整契约真正跑绿（白名单放行 + 探针编译通过，exit 0）。
    writeCoupling(root, {
      packages: { '@deepseek-ai/dsh-foo': {} },
      injectedServices: [],
      srcHooks: [],
      testHooks: [],
      ctxAccesses: {},
      fieldPaths: { '@deepseek-ai/dsh-foo': { id: { rootType: "import('@deepseek-ai/dsh-foo').AgentHandle", accesses: [{ site: 'src/index.ts:1', guards: [] }] } } },
      discriminants: {},
    })
    const importFormRun = runVerify(root)
    assert.doesNotMatch(importFormRun.stderr, /whitelist|白名单|injection|注入/i,
      `the legit import(...) rootType form must not be flagged:\n${importFormRun.stderr}`)
    assert.equal(importFormRun.status, 0,
      `the legit import(...) rootType form must verify green, not just clear the whitelist:\n${importFormRun.stdout}\n${importFormRun.stderr}`)
    assert.match(importFormRun.stdout, /1\/1 probes compile clean/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 多目标聚合按 max(2 > 1 > 0)：--recursive 下输入门失败压过契约红且逐包隔离 ----

const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
if (existsSync(repoCli)) {
  test('recursive multi-target aggregation takes max(2 > 1 > 0) and isolates per-package failures', () => {
    const monorepo = mkdtempSync(join(tmpdir(), 'dsh-recursive-agg-'))
    try {
      writeFileSync(join(monorepo, 'package.json'), `${JSON.stringify({
        name: 'mono-agg', private: true, workspaces: ['packages/*'],
      }, null, 2)}\n`)
      writePackage(join(monorepo, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
        'export interface AgentHandle { id: string }\n')

      // 子包 1：坏 JSON coupling.json（输入门 exit 2）
      const pkgBroken = join(monorepo, 'packages', 'a-broken')
      mkdirSync(join(pkgBroken, 'src'), { recursive: true })
      writeFileSync(join(pkgBroken, 'package.json'), `${JSON.stringify({
        name: '@scope/a-broken', version: '0.0.0', type: 'module',
        devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
      }, null, 2)}\n`)
      writeFileSync(join(pkgBroken, 'coupling.json'), '{"packages": ')

      // 子包 2：健康扫描后上游删字段（问题空间内契约红 exit 1）
      const pkgRed = join(monorepo, 'packages', 'b-red')
      mkdirSync(join(pkgRed, 'src'), { recursive: true })
      writeFileSync(join(pkgRed, 'package.json'), `${JSON.stringify({
        name: '@scope/b-red', version: '0.0.0', type: 'module',
        devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
      }, null, 2)}\n`)
      writeFileSync(join(pkgRed, 'src', 'index.ts'),
        "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
        + 'export function render(handle: AgentHandle): string { return handle.id }\n')
      const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
        encoding: 'utf8', timeout: 60_000, cwd: pkgRed, env: { ...process.env, DSH_SEAM_ROOT: pkgRed },
      })
      assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
      writePackage(join(monorepo, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
        'export interface AgentHandle { other: string }\n')

      const redAlone = runVerify(pkgRed)
      assert.equal(redAlone.status, 1, `a broken anchored field is an in-scope contract failure (exit 1):\n${redAlone.stdout}\n${redAlone.stderr}`)

      const mixed = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo, '--recursive'], {
        encoding: 'utf8', timeout: 120_000,
      })
      assert.equal(mixed.status, 2, `the aggregate exit is the max: input-gate 2 outranks contract red 1:\n${mixed.stdout}\n${mixed.stderr}`)
      assert.match(mixed.stderr, /not valid JSON/i, 'the input-gate failure is reported')
      assert.match(mixed.stdout, /✖/, 'the contract red subpackage still runs to completion (per-target isolation)')
    } finally {
      rmSync(monorepo, { recursive: true, force: true })
    }
  })
}
