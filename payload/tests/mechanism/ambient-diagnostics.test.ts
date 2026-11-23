import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * L2a ambient `.d.ts` 内诊断的 A1 处置（design.md 决策 19，诚实输出）：
 * 历史实现把落在 ambient 声明文件里的编译诊断静默丢弃（engine 侧
 * `ambientSet.has(diagFile) → continue`，连 unattributed 都不进）——上游
 * 改名致 L2a 声明断裂时 verify 输出逐字节无差异（假绿），与 L2b（源码内
 * declare module，断裂可见）不一致且无文档。
 *
 * A0 先消灭静默（列出但不阻断）；真实语料回放确认仓内 ambient `.d.ts`
 * 断裂无噪音误报后升级 A1：仓内声明文件引用上游已不存在的符号属于
 * 问题空间内的契约违约——可见且阻断（exit 1），与 L2b 断裂的裁决一致。
 * 本测试锁定：
 * 1. L2a 断裂可见——输出点名 ambient 诊断及其所在文件；
 * 2. 阻断——exit code 1（A1），探针 verdict 行本身不受 ambient 诊断影响；
 * 3. 健康仓零噪音——ambient 声明完好时不出现 ambient 诊断行且 exit 0。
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

/**
 * L2a fixture：`ambient.d.ts`（根目录，两侧收集范围均覆盖）引用上游
 * `AgentHandle`；`src/index.ts` 显式 import 完好的 `Other`（L1 锚定，
 * 探针有活干且绿）。`upstreamExtra` 控制上游是否导出 `AgentHandle`：
 * 缺失 → ambient 内引用断裂（TS2305），且断裂只落在 ambient 文件里。
 */
function writeL2aRepo(upstreamExtra: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ambient-a0-'))
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'fixture-ambient-a0',
    private: true,
    type: 'module',
    devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
  }, null, 2)}\n`)
  writePackage(join(root, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
    `export interface Other { ok: string }\n${upstreamExtra}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.ts'),
    "import type { Other } from '@deepseek-ai/dsh-foo'\n"
    + 'export function render(value: Other): string { return value.ok }\n')
  writeFileSync(join(root, 'ambient.d.ts'),
    "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
    + "declare module 'fixture-ambient' {\n"
    + '  export interface Handle extends AgentHandle { extra: string }\n'
    + '}\n')
  return root
}

test('verify gates on a broken ambient .d.ts reference instead of silently dropping it (A1)', () => {
  const root = writeL2aRepo('') // 上游不导出 AgentHandle → ambient 内断裂
  try {
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const verified = spawnSync(process.execPath, [VERIFY, 'coupling.json'], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    // A1 阻断：仓内 ambient 声明断裂是问题空间内的契约违约（exit 1）。
    assert.equal(verified.status, 1, `ambient diagnostics are visible and gating (decision 19 A1):\n${verified.stdout}\n${verified.stderr}`)
    const output = `${verified.stdout}\n${verified.stderr}`
    // 消灭静默：断裂必须可见——点名 ambient 诊断、可定位到声明文件与断裂符号。
    assert.match(output, /ambient/i, 'the output must name the ambient surface explicitly')
    assert.match(output, /diagnostic/i, 'the output must call them diagnostics')
    assert.match(output, /ambient\.d\.ts/, 'the listing must locate the ambient file')
    assert.match(output, /AgentHandle/, 'the listing must show the broken symbol')
    // 探针本身不受影响：L1 锚定面照常全绿。
    assert.match(output, /1\/1 probes compile clean/, 'probe verdict stays green regardless of ambient diagnostics')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('healthy ambient declarations stay silent (zero noise, control)', () => {
  const root = writeL2aRepo('export interface AgentHandle { id: string }\n')
  try {
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const verified = spawnSync(process.execPath, [VERIFY, 'coupling.json'], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(verified.status, 0, verified.stderr)
    const output = `${verified.stdout}\n${verified.stderr}`
    assert.match(output, /1\/1 probes compile clean/, 'control: the healthy fixture verifies green')
    assert.doesNotMatch(output, /ambient.*diagnostic|diagnostic.*ambient/i,
      'no ambient diagnostic lines without actual ambient breakage')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runContractSuite gates on broken ambient .d.ts references too (A1, Level 2 suite path)', () => {
  const root = writeL2aRepo('') // 上游不导出 AgentHandle → ambient 内断裂
  try {
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)

    // 编译后的引擎与机制测试同目录布局（dist-test/tests/{mechanism,seam}）。
    const engineCandidates = [
      fileURLToPath(new URL('../seam/engine.js', import.meta.url)),
      fileURLToPath(new URL('./seam/engine.js', import.meta.url)),
    ]
    const enginePath = engineCandidates.find(path => existsSync(path))
    assert.ok(enginePath !== undefined, 'cannot locate compiled seam engine relative to ambient-diagnostics.test.js')

    // 驱动脚本以消费仓 seam-verify.test.ts 的方式注册契约层测试，经
    // node --test 子进程运行以观察套件级红绿；env 必须剔除
    // NODE_TEST_CONTEXT，防父子测试运行器协议串扰。
    const driver = join(root, 'suite-driver.mjs')
    writeFileSync(driver, [
      "import { readFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      `const engine = await import(${JSON.stringify(pathToFileURL(enginePath).href)})`,
      `const root = ${JSON.stringify(root)}`,
      "const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8'))",
      'const specs = engine.probeSpecsFromCoupling(coupling)',
      'engine.runContractSuite({',
      '  root,',
      '  coupling,',
      '  fieldSpecs: specs.fieldSpecs,',
      '  discriminantSpecs: specs.discriminantSpecs,',
      '  unverifiable: {},',
      '  implicitFragments: {},',
      '  implicitSeams: [],',
      '  implicitRuns: {},',
      '})',
      '',
    ].join('\n'))
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const suite = spawnSync(process.execPath, ['--test', driver], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env,
    })
    const output = `${suite.stdout}\n${suite.stderr}`
    assert.notEqual(suite.status, 0, 'the suite must go red on a broken ambient .d.ts (A1)')
    assert.match(output, /ambient/, 'the failing assertion must name the ambient surface')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 外部契约白名单校验（design.md §2.2.2）与 B8② 临时目录清理 ----

interface EngineApi {
  validateCouplingWhitelist(coupling: unknown): void
  loadCoupling(root: string): unknown
  checkContract(suite: unknown): unknown
}

async function loadEngine(): Promise<EngineApi> {
  const candidates = [
    fileURLToPath(new URL('../seam/engine.js', import.meta.url)),
    fileURLToPath(new URL('./seam/engine.js', import.meta.url)),
  ]
  const enginePath = candidates.find(path => existsSync(path))
  assert.ok(enginePath !== undefined, 'cannot locate compiled seam engine relative to ambient-diagnostics.test.js')
  return await import(pathToFileURL(enginePath).href) as unknown as EngineApi
}

test('validateCouplingWhitelist rejects injection-shaped coupling content before any probe is synthesized', async () => {
  const engine = await loadEngine()
  // 合法控制组：真实契约形态（@deepseek-ai 包名、event: 载荷键、[] 元素段、
  // import(...) rootType、augmentation）必须全部放行。
  const legal = {
    srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
    packages: { '@deepseek-ai/dsh-demo': {}, '@deepseek-ai/cordis': {} },
    fieldPaths: {
      '@deepseek-ai/dsh-demo': {
        'data.inserted[].source.senderId': { rootType: 'SessionEvent', accesses: [] },
        id: { rootType: "import('@deepseek-ai/dsh-demo').AgentHandle", accesses: [] },
      },
      'event:demo/event': { value: { rootType: 'Record<string, unknown>', accesses: [] } },
    },
    discriminants: { '@deepseek-ai/dsh-demo': { type: ['call', 'ping'] } },
    augmentations: { '@deepseek-ai/cordis': { Events: { 'demo/event': { kind: 'method', site: 'src/plugin.ts:8' } } } },
  }
  engine.validateCouplingWhitelist(legal) // must not throw

  // 注入形态：包名 / 路径 / rootType / 判别字面量逐一拦截，且错误带明确标识。
  const injected = [
    ['package key with quotes and code', { ...legal, packages: { "@deepseek-ai/ok'; import { x } from 'evil'": {} } }],
    ['path with a semicolon sequence', {
      ...legal,
      fieldPaths: { '@deepseek-ai/dsh-demo': { 'id; void x': { rootType: 'AgentHandle', accesses: [] } } },
    }],
    ['rootType breaking out of the annotation', {
      ...legal,
      fieldPaths: { '@deepseek-ai/dsh-demo': { id: { rootType: "AgentHandle'; import 'evil", accesses: [] } } },
    }],
    ['discriminant literal with an embedded quote', {
      ...legal,
      discriminants: { '@deepseek-ai/dsh-demo': { type: ["ca'll"] } },
    }],
    ['augmentation package key with code', {
      ...legal,
      augmentations: { "'; void z; '": { Events: {} } },
    }],
  ] as const
  for (const [label, coupling] of injected) {
    assert.throws(() => engine.validateCouplingWhitelist(coupling),
      /whitelist|coupling/i,
      `${label} must be rejected with an identifiable error`)
  }
})

test('loadCoupling and checkContract both enforce the coupling whitelist', async () => {
  const engine = await loadEngine()
  const root = writeL2aRepo('')
  try {
    writeFileSync(join(root, 'coupling.json'), JSON.stringify({
      srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
      packages: { "@deepseek-ai/x'; import('evil')": {} },
      fieldPaths: {}, discriminants: {},
    }))
    assert.throws(() => engine.loadCoupling(root), /whitelist|coupling/i,
      'loadCoupling must refuse an injection-shaped contract before returning it')

    const malicious = {
      srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
      packages: { '@deepseek-ai/dsh-foo': {} },
      fieldPaths: { '@deepseek-ai/dsh-foo': { 'id; void x': { rootType: 'AgentHandle', accesses: [] } } },
      discriminants: {},
    }
    assert.throws(() => engine.checkContract({
      root, coupling: malicious, fieldSpecs: {}, discriminantSpecs: {},
      unverifiable: {}, implicitFragments: {}, implicitSeams: [], implicitRuns: {},
    }), /whitelist|coupling/i, 'checkContract must refuse before synthesizing any probe source')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkContract cleans up the mixed symlink tree when the build throws mid-way (B8②)', async () => {
  const engine = await loadEngine()
  const root = writeL2aRepo('')
  try {
    // typesRoot 缺 @deepseek-ai 子目录：符号链接树建到一半（probeDir 已创建）
    // 即抛错——try/finally 必须保证临时目录被清理，工作区零残留。
    const brokenTypesRoot = join(root, 'broken-types-root')
    mkdirSync(brokenTypesRoot, { recursive: true })
    const coupling = {
      srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
      packages: { '@deepseek-ai/dsh-foo': {} },
      fieldPaths: { '@deepseek-ai/dsh-foo': { ok: { rootType: 'Other', accesses: [] } } },
      discriminants: {},
    }
    assert.throws(() => engine.checkContract({
      root, typesRoot: brokenTypesRoot, coupling, fieldSpecs: {}, discriminantSpecs: {},
      unverifiable: {}, implicitFragments: {}, implicitSeams: [], implicitRuns: {},
    }), /ENOENT|@deepseek-ai/i, 'the mid-build failure must still propagate loudly')
    const distTest = join(root, 'dist-test')
    if (existsSync(distTest)) {
      const residue = readdirSync(distTest).filter(entry => entry.startsWith('dsh-types-'))
      assert.deepEqual(residue, [], 'a mid-build throw must not leak the mixed symlink tree temp dir')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
