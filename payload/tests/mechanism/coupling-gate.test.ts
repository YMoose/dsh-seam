import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Regression cover for the implicit-contract suspect gate
 * (`scripts/analyze-dsh-coupling.mjs --check`).
 *
 * Provenance: the gate shipped with `217929e` in the pilot repository
 * (dsh-log-enhance, whose design docs named it Phase B) — that plan's stated
 * trigger for turning the suspect report into a hard gate (review P4).
 * Before, an unacknowledged suspect — or an unloadable seam registry —
 * printed an advisory line and exited 0, so nothing guaranteed a human
 * ever saw the report.
 *
 * Fixtures redirect the repo root through DSH_SEAM_ROOT: the script
 * scans `src/` under the fixture, gates against the fixture's coupling.json
 * and loads the fixture's seam registry. The real repository is untouched.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/analyze-dsh-coupling.mjs', import.meta.url))

/** An unambiguous layer-2 bet: a field read off JSON.parse output. */
const SUSPECT_SOURCE = `export function probe(text: string): void {
  const data = JSON.parse(text) as Record<string, unknown>
  void data['kind']
}
`

const EMPTY_REGISTRY = 'export const IMPLICIT_SEAMS = []\n'

const ACKNOWLEDGING_REGISTRY = `export const IMPLICIT_SEAMS = [
  {
    id: 'fixture-seam',
    description: 'fixture seam covering the suspect shape',
    usedAt: 'src/suspect.ts',
    auditSection: 'fixture',
    probe: 'fixture probe',
    acknowledged: ['src/suspect.ts'],
  },
]
`

function fixtureRoot(registrySource: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-coupling-'))
  // package.json 是扫描的必备输入（D7：缺失 = 前置失守 → exit 2），夹具必须如实提供。
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'fixture-coupling', version: '0.0.0', private: true, type: 'module',
  }, null, 2)}\n`)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'tests/contracts'), { recursive: true })
  writeFileSync(join(root, 'src/suspect.ts'), SUSPECT_SOURCE)
  if (registrySource !== '') writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), registrySource)
  return root
}

function runScript(args: string[], root: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DSH_SEAM_ROOT: root },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('an unacknowledged implicit-contract suspect fails --check --implicit', () => {
  const root = fixtureRoot(EMPTY_REGISTRY)
  try {
    // Pin coupling.json to the fixture's own scan so the drift gate is green
    // and ONLY the suspect rule can produce the failure.
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    const { status, stdout, stderr } = runScript(['--check', '--implicit'], root)
    assert.equal(status, 1, `${stdout}\n${stderr}`)
    assert.match(stdout + stderr, /unacknowledged implicit-contract suspect/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Q2（design.md §3.1 边界 ①/② 解耦）：默认 --check 只守边界 ①（coupling.json
// 与源码静态耦合面同步），隐含依赖门禁守护边界 ②，收归 --check --implicit
//（或受管测试套件显式触发）。历史缺陷：隐含依赖按「登记表文件是否存在」
// 隐式路由——受管套件仓误删 implicit-seams.ts 反而降级成绿灯（自指漏洞），
// 而未接入的 Level 1 仓又会被损坏的登记表判红。新规则：默认 --check 下
// suspects / 登记表状态只披露不阻断；--implicit 下登记表缺失或损坏 = exit 2，
// 未认领嫌疑 = exit 1。
test('Q2: default --check only guards coupling.json drift; the implicit seam gate is opt-in via --check --implicit', () => {
  const root = fixtureRoot('') // no tests/contracts/implicit-seams.ts at all
  try {
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    // 原则 6-2 transparency: the suspect is still listed by name — but the
    // default --check never rules on it, whatever the registry state is.
    const { status, stdout, stderr } = runScript(['--check'], root)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /未找到 tests\/contracts\/implicit-seams\.ts/)
    assert.match(stdout, /src\/suspect\.ts:3/)
    assert.match(stdout, /implicit-contract gate not enabled/, 'the default gate names the opt-in switch')
    assert.match(stdout, /--implicit/, 'the note points at --implicit')
    assert.doesNotMatch(`${stdout}\n${stderr}`, /FAIL/, 'the default --check must not fail on implicit-contract state')

    // --implicit：登记表缺失不再是静默降级（受管套件仓误删登记表的自指漏洞）——exit 2
    const missingGate = runScript(['--check', '--implicit'], root)
    assert.equal(missingGate.status, 2,
      `a missing registry must block under --implicit:\n${missingGate.stdout}\n${missingGate.stderr}`)
    assert.match(missingGate.stderr, /missing tests\/contracts\/implicit-seams\.ts/)

    // 接入空登记表：默认 --check 仍只披露（exit 0），--implicit 判未认领（exit 1）
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    const advisory = runScript(['--check'], root)
    assert.equal(advisory.status, 0,
      `an unacknowledged suspect is advisory under the default --check:\n${advisory.stdout}\n${advisory.stderr}`)
    assert.match(advisory.stdout, /未报备|unacknowledged/)
    assert.doesNotMatch(advisory.stderr, /FAIL/)
    const unacknowledged = runScript(['--check', '--implicit'], root)
    assert.equal(unacknowledged.status, 1, `${unacknowledged.stdout}\n${unacknowledged.stderr}`)
    assert.match(unacknowledged.stdout + unacknowledged.stderr, /unacknowledged implicit-contract suspect/)

    // 登记表损坏：默认 --check 不阻断（只披露不可读），--implicit 判「无法完成验证」exit 2
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), 'export const IMPLICIT_SEAMS = [')
    const advisoryCorrupt = runScript(['--check'], root)
    assert.equal(advisoryCorrupt.status, 0,
      `a corrupt registry is disclosed, not ruled on, under the default --check:\n${advisoryCorrupt.stdout}\n${advisoryCorrupt.stderr}`)
    assert.match(advisoryCorrupt.stdout, /无法读取隐性契约清单/)
    const broken = runScript(['--check', '--implicit'], root)
    // 三态退出码（D7）：登记表损坏是「问题空间外未能完成验证」（exit 2），
    // 不是契约违约（exit 1）——exit 1 只保留给合法可读契约的判红。
    assert.equal(broken.status, 2,
      'an unloadable registry is a precondition failure (exit 2), not an in-scope verdict')
    assert.match(broken.stdout + broken.stderr, /cannot verify implicit-contract suspects/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Q2: under --check --implicit a missing or corrupt registry (exit 2) outranks coupling.json drift (exit 1)', () => {
  const root = fixtureRoot('')
  try {
    assert.equal(runScript(['--write'], root).status, 0)
    // 制造真实漂移：源码没有的包出现在 coupling.json（与决策 20 漂移门禁同形态）。
    const committed = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as { packages: Record<string, unknown> }
    committed.packages = { '@deepseek-ai/zz-sentinel-drift': {} }
    writeFileSync(join(root, 'coupling.json'), `${JSON.stringify(committed, null, 2)}\n`)

    // 默认 --check：退出码完全由漂移决定（登记表缺失不参与）→ exit 1
    const driftOnly = runScript(['--check'], root)
    assert.equal(driftOnly.status, 1, `${driftOnly.stdout}\n${driftOnly.stderr}`)
    assert.match(driftOnly.stderr, /漂移|drift/)

    // --implicit + 登记表缺失：exit 2 优先于漂移 exit 1（2 > 1 > 0）
    const missingGate = runScript(['--check', '--implicit'], root)
    assert.equal(missingGate.status, 2, `${missingGate.stdout}\n${missingGate.stderr}`)
    assert.match(missingGate.stderr, /missing tests\/contracts\/implicit-seams\.ts/)

    // --implicit + 登记表损坏：同样 exit 2 优先
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), 'export const IMPLICIT_SEAMS = {}\n')
    const corruptGate = runScript(['--check', '--implicit'], root)
    assert.equal(corruptGate.status, 2, `${corruptGate.stdout}\n${corruptGate.stderr}`)

    // --implicit + 合法但未认领：exit 1（与漂移同级，仍是问题空间内违约）
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    const unacknowledgedGate = runScript(['--check', '--implicit'], root)
    assert.equal(unacknowledgedGate.status, 1, `${unacknowledgedGate.stdout}\n${unacknowledgedGate.stderr}`)
    assert.match(unacknowledgedGate.stdout + unacknowledgedGate.stderr, /unacknowledged implicit-contract suspect/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an acknowledged suspect passes --check --implicit', () => {
  const root = fixtureRoot(ACKNOWLEDGING_REGISTRY)
  try {
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    const { status, stdout, stderr } = runScript(['--check', '--implicit'], root)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /all implicit suspects acknowledged/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// AGENTS §2.4：登记表「存在但导出结构不可读」与语法损坏同为损坏，必须判红。
// 历史缺陷：loadRegistry 把非数组导出静默转成空表——零 suspect 的仓配上
// `IMPLICIT_SEAMS = {}` 会输出 all acknowledged 并 exit 0（假绿，实测复现）。
test('a registry exporting a non-array IMPLICIT_SEAMS is corrupt and fails --check --implicit', () => {
  const root = fixtureRoot('')
  try {
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), 'export const IMPLICIT_SEAMS = {}\n')
    const broken = runScript(['--check', '--implicit'], root)
    assert.equal(broken.status, 2,
      'a structurally corrupt registry is a precondition failure (exit 2), not silently an empty one')
    assert.match(broken.stdout + broken.stderr, /cannot verify implicit-contract suspects|IMPLICIT_SEAMS/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- Q2：--check（边界 ① 漂移门禁）与 --implicit（边界 ② 隐含依赖门禁）解耦 ----

test('Q2: --implicit without --check is a usage error (exit 2), at the script and the cli level', () => {
  const root = fixtureRoot(EMPTY_REGISTRY)
  try {
    for (const args of [['--implicit'], ['--write', '--implicit'], ['--json', '--implicit']]) {
      const result = runScript(args, root)
      assert.equal(result.status, 2, `${args.join(' ')} must be rejected as a usage error:\n${result.stdout}\n${result.stderr}`)
      assert.match(result.stderr, /--implicit requires --check/)
    }
    assert.equal(existsSync(join(root, 'coupling.json')), false, 'a rejected --write --implicit must not write anything')

    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
    if (existsSync(repoCli)) {
      const runCli = (args: string[]) => {
        const result = spawnSync(process.execPath, [repoCli, 'scan', '--root', root, ...args], {
          encoding: 'utf8', timeout: 60_000,
        })
        return { status: result.status, out: `${result.stdout}\n${result.stderr}` }
      }
      for (const args of [['--implicit'], ['--implicit', '--recursive']]) {
        const rejected = runCli(args)
        assert.equal(rejected.status, 2, `cli scan ${args.join(' ')} must be a usage error:\n${rejected.out}`)
        assert.match(rejected.out, /--implicit requires --check/)
      }
      // cli 转发：默认 --check 仅漂移门禁（exit 0），--check --implicit 才判未认领（exit 1）。
      const driftOnly = runCli(['--check'])
      assert.equal(driftOnly.status, 0, `cli scan --check must stay decoupled from the implicit gate:\n${driftOnly.out}`)
      assert.match(driftOnly.out, /implicit-contract gate not enabled/)
      const gated = runCli(['--check', '--implicit'])
      assert.equal(gated.status, 1, `cli scan --check --implicit must enforce the seam registry:\n${gated.out}`)
      assert.match(gated.out, /unacknowledged implicit-contract suspect/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** 登记表模板：fixture-seam 认领 src/suspect.ts 的嫌疑，附加 extra 的 acknowledged/ignored 条目。 */
function registryWith(extraAcknowledged: string[], extraIgnored: string[] = []): string {
  return `export const IMPLICIT_SEAMS = [
  {
    id: 'fixture-seam',
    description: 'fixture seam covering the suspect shape',
    usedAt: 'src/suspect.ts',
    auditSection: 'fixture',
    probe: 'fixture probe',
    acknowledged: ${JSON.stringify(['src/suspect.ts', ...extraAcknowledged])},
    ignored: ${JSON.stringify(extraIgnored)},
  },
]
`
}

// Q2-2：已过期认领条目（stale entry）。历史缺陷：认领/排除条目一旦写进登记表
// 就永久有效——嫌疑被删除、函数被重命名、文件被移动后，登记表仍声称「已认领」，
// 登记表退化成无人核对的历史文档。--implicit 下过期条目按契约违约判红（exit 1）。
test('Q2-2: stale acknowledgements (deleted file / obsolete precise selector / unmatched ignored entry) fail --check --implicit as exit 1', () => {
  const root = fixtureRoot('')
  try {
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), registryWith([]))
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    // 对照：健康的登记表（裸文件认领且命中嫌疑）无过期条目。
    const healthy = runScript(['--check', '--implicit'], root)
    assert.equal(healthy.status, 0, `${healthy.stdout}\n${healthy.stderr}`)
    assert.doesNotMatch(healthy.stdout, /过期的隐性契约报备条目/)

    const gateWith = (acknowledged: string[], ignored: string[] = []) => {
      writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), registryWith(acknowledged, ignored))
      return runScript(['--check', '--implicit'], root)
    }

    // 1) 规则 1：认领条目指向磁盘上已不存在的 src/deleted.ts
    const deletedFile = gateWith(['src/deleted.ts'])
    assert.equal(deletedFile.status, 1, `${deletedFile.stdout}\n${deletedFile.stderr}`)
    assert.match(deletedFile.stderr, /stale implicit-contract acknowledgement/)
    assert.match(deletedFile.stdout, /发现 1 处过期的隐性契约报备条目/)
    assert.match(deletedFile.stdout, /\[fixture-seam\] src\/deleted\.ts/)

    // 1b) 不存在的目录形态 src/gone/ 同样过期
    const deletedDir = gateWith(['src/gone/'])
    assert.equal(deletedDir.status, 1, `${deletedDir.stdout}\n${deletedDir.stderr}`)
    assert.match(deletedDir.stdout, /\[fixture-seam\] src\/gone\//)

    // 2) 规则 3：精确选择器 #fn:expr 匹配不到任何嫌疑（函数被改名/表达式被重构）
    const obsoleteSelector = gateWith(['src/suspect.ts#goneFn:data.kind'])
    assert.equal(obsoleteSelector.status, 1, `${obsoleteSelector.stdout}\n${obsoleteSelector.stderr}`)
    assert.match(obsoleteSelector.stderr, /stale implicit-contract acknowledgement/)
    assert.match(obsoleteSelector.stdout, /\[fixture-seam\] src\/suspect\.ts#goneFn:data\.kind/)
    assert.match(obsoleteSelector.stderr, /remove or update obsolete entries in tests\/contracts\/implicit-seams\.ts/,
      'the failure names the remedy')

    // 2b) 行号选择器指向已无嫌疑的行同样过期
    const obsoleteLines = gateWith(['src/suspect.ts:40-50'])
    assert.equal(obsoleteLines.status, 1, `${obsoleteLines.stdout}\n${obsoleteLines.stderr}`)
    assert.match(obsoleteLines.stdout, /\[fixture-seam\] src\/suspect\.ts:40-50/)

    // 3) 规则 2：ignored 条目匹配不到任何嫌疑
    const unmatchedIgnored = gateWith([], ['src/suspect.ts#probe:neverAppears'])
    assert.equal(unmatchedIgnored.status, 1, `${unmatchedIgnored.stdout}\n${unmatchedIgnored.stderr}`)
    assert.match(unmatchedIgnored.stdout, /\[fixture-seam\] src\/suspect\.ts#probe:neverAppears/)

    // 多条过期条目逐条具名（原则 6-2 transparency）
    const several = gateWith(['src/deleted.ts', 'src/suspect.ts#goneFn:data.kind'], ['src/suspect.ts#probe:neverAppears'])
    assert.equal(several.status, 1, `${several.stdout}\n${several.stderr}`)
    assert.match(several.stdout, /发现 3 处过期的隐性契约报备条目/)
    assert.match(several.stderr, /FAIL 3 stale implicit-contract acknowledgement\(s\)/)

    // 4) 默认 --check 下过期条目仅披露不阻断（边界 ② 不在默认门禁内）
    const advisory = runScript(['--check'], root)
    assert.equal(advisory.status, 0, `${advisory.stdout}\n${advisory.stderr}`)
    assert.match(advisory.stdout, /过期的隐性契约报备条目/)

    // 5) 兼容：裸文件路径（文件真实存在、即使无 AST 嫌疑）与非 src 路径不是过期条目——
    //    它们是对「类型已覆盖文件」的整体语义标注（真实语料形态），归 typeCovered。
    writeFileSync(join(root, 'src/clean.ts'), 'export const clean = 1\n')
    assert.equal(runScript(['--write'], root).status, 0)
    const typeCovered = gateWith(['src/clean.ts', 'package.json'])
    assert.equal(typeCovered.status, 0, `bare existing files and non-src paths are type-covered, not stale:\n${typeCovered.stdout}\n${typeCovered.stderr}`)
    assert.doesNotMatch(typeCovered.stdout, /过期的隐性契约报备条目/)
    assert.match(typeCovered.stdout, /另有 1 条盖章已由类型覆盖/, 'the existing bare src file counts as type-covered; the non-src path stays out of the count')

    // 5b) ignored 的裸文件条目命中嫌疑时不是过期条目（对照）
    const ignoredHit = gateWith(['src/clean.ts', 'package.json'], ['src/suspect.ts'])
    assert.equal(ignoredHit.status, 0, `${ignoredHit.stdout}\n${ignoredHit.stderr}`)
    assert.doesNotMatch(ignoredHit.stdout, /过期的隐性契约报备条目/)

    // 6) 对象形态 { file, fn, expr } 指定了 fn/expr/kind 即精确选择器：失配即过期
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), `export const IMPLICIT_SEAMS = [
  {
    id: 'fixture-seam',
    description: 'fixture seam covering the suspect shape',
    usedAt: 'src/suspect.ts',
    auditSection: 'fixture',
    probe: 'fixture probe',
    acknowledged: ['src/suspect.ts', { file: 'src/suspect.ts', fn: 'goneFn', expr: 'data.kind' }],
  },
]
`)
    const obsoleteObject = runScript(['--check', '--implicit'], root)
    assert.equal(obsoleteObject.status, 1, `${obsoleteObject.stdout}\n${obsoleteObject.stderr}`)
    assert.match(obsoleteObject.stdout, /\[fixture-seam\] src\/suspect\.ts#goneFn:data\.kind/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

interface EngineApi {
  compareVersions(a: string, b: string): number
  loadCoupling(root: string): unknown
  probeSpecsFromCoupling(coupling: unknown): {
    fieldSpecs: Record<string, unknown>
    discriminantSpecs: Record<string, unknown>
  }
  checkContract(suite: unknown): {
    generated: {
      source: string
      segments: ReadonlyMap<string, { readonly id: string; readonly title: string }>
    }
    outcome: {
      segments: ReadonlyArray<{ id: string; title: string; problems: readonly string[]; borrowed?: readonly string[] }>
      unattributed: readonly string[]
      unprobed: readonly string[]
      stale: readonly string[]
      mismatched: readonly string[]
    }
  }
  probeVersionLockstep(
    context: unknown,
    environment: {
      root: string
      readText: (relativePath: string) => string
      unprobed: readonly string[]
      versionLockstep?: 'single-line' | 'range'
    },
  ): Promise<void>
}

async function loadEngine(): Promise<EngineApi> {
  const candidates = [
    new URL('../seam/engine.js', import.meta.url),
    new URL('./seam/engine.js', import.meta.url),
  ]
  const resolved = candidates.find(url => existsSync(fileURLToPath(url)))
  assert.ok(resolved !== undefined, 'cannot locate compiled seam engine relative to coupling-gate.test.js')
  return await import(resolved.href) as unknown as EngineApi
}

async function loadStandardSpecs(): Promise<{
  standardSpecs(coupling: unknown, implicitSeams: unknown, library?: unknown): {
    fieldSpecs: Record<string, unknown>
    discriminantSpecs: Record<string, unknown>
    unverifiable: Record<string, string>
    implicitFragments: Record<string, unknown>
    abnormal?: unknown
  }
}> {
  const candidates = [
    new URL('../seam/standard-specs.js', import.meta.url),
    new URL('./seam/standard-specs.js', import.meta.url),
  ]
  const resolved = candidates.find(url => existsSync(fileURLToPath(url)))
  assert.ok(resolved !== undefined, 'cannot locate compiled standard-specs relative to coupling-gate.test.js')
  return await import(resolved.href) as unknown as {
    standardSpecs(coupling: unknown, implicitSeams: unknown): {
      fieldSpecs: Record<string, unknown>
      discriminantSpecs: Record<string, unknown>
      unverifiable: Record<string, string>
      implicitFragments: Record<string, unknown>
      abnormal?: unknown
    }
  }
}

function writeMockUpstream(root: string, includeValueField: boolean): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '0.0.0', type: 'module' }))
  const cordisDir = join(root, 'node_modules/@deepseek-ai/cordis')
  const demoDir = join(root, 'node_modules/@deepseek-ai/dsh-demo')
  mkdirSync(cordisDir, { recursive: true })
  mkdirSync(demoDir, { recursive: true })
  writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
  writeFileSync(join(cordisDir, 'index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a'; ${includeValueField ? 'value: string' : 'renamed: string'} } | { kind: 'b'; count: number }) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  logger?: { info(msg: string): void }
}
`)
  writeFileSync(join(demoDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }))
  writeFileSync(join(demoDir, 'index.d.ts'), `
export type SessionEvent =
  | {
      type: 'call'
      data: {
        inserted: Array<{
          source: { kind: 'agent'; senderId: string } | { kind: 'user' }
        }>
      }
    }
  | { type: 'ping' }
`)
}

test('custom parameter names (: Context, evt: SessionEvent, destructured, and unannotated hook payload) replay guards cleanly', async () => {
  const engine = await loadEngine()
  const root = mkdtempSync(join(tmpdir(), 'dsh-custom-params-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeMockUpstream(root, true)
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(root, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-demo'

export function apply(app: Context): void {
  app.logger?.info('boot')
  app.on('demo/event', (ev) => {
    if (ev.kind === 'a') {
      void ev.value
    }
  })
}

export function handleEvent(evt: SessionEvent): void {
  if (evt.type !== 'call') return
  for (const item of evt.data.inserted) {
    if (item.source.kind === 'agent') {
      void item.source.senderId
    }
  }
}

export function handleDestructured({ type, data }: SessionEvent): void {
  if (type === 'call') {
    void data.inserted
  }
}
`)

    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)

    const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as {
      srcHooks: Array<{ event: string; params: string[] }>
      ctxAccesses: Record<string, string[]>
      fieldPaths: Record<string, Record<string, {
        rootType: string
        accesses: Array<{ site: string; guards: Array<{ expr: string; kind: string; literal?: string }>; elementOf?: string; binding?: string }>
      }>>
    }

    assert.equal(coupling.srcHooks.length, 1)
    assert.equal(coupling.srcHooks[0]?.event, 'demo/event')
    assert.deepEqual(coupling.srcHooks[0]?.params, ['ev'])
    assert.ok('logger' in coupling.ctxAccesses)

    const senderAccess = coupling.fieldPaths['@deepseek-ai/dsh-demo']?.['data.inserted[].source.senderId']?.accesses[0]
    assert.ok(senderAccess !== undefined, 'expected senderId access')
    assert.equal(senderAccess.elementOf, 'event.data.inserted')
    assert.equal(senderAccess.binding, 'item')
    assert.ok(senderAccess.guards.some(g => g.expr === 'event.type' && g.kind === 'eq' && g.literal === 'call'))
    assert.ok(senderAccess.guards.some(g => g.expr === 'item.source.kind' && g.kind === 'eq' && g.literal === 'agent'))

    const payloadAccess = coupling.fieldPaths['event:demo/event']?.['value']?.accesses[0]
    assert.ok(payloadAccess !== undefined, 'expected event:demo/event value access')
    assert.ok(payloadAccess.guards.some(g => g.expr === 'payload.kind' && g.kind === 'eq' && g.literal === 'a'))

    const destructuredAccess = coupling.fieldPaths['@deepseek-ai/dsh-demo']?.['data.inserted']?.accesses
      .find(access => access.site.endsWith(':25'))
    assert.ok(destructuredAccess !== undefined, 'expected destructured data.inserted access')
    assert.ok(destructuredAccess.guards.some(g => g.expr === 'event.type' && g.kind === 'eq' && g.literal === 'call'))

    const specs = engine.probeSpecsFromCoupling(coupling)
    const run = engine.checkContract({
      root,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })

    assert.deepEqual(run.outcome.unattributed, [])
    assert.deepEqual(run.outcome.unprobed, [])
    assert.deepEqual(run.outcome.mismatched, [])
    for (const seg of run.outcome.segments) {
      assert.deepEqual(seg.problems, [], `segment ${seg.title} failed: ${seg.problems.join('; ')}`)
    }

    // Breaking the event payload field in upstream must fail the exact event:demo/event::value seam.
    writeMockUpstream(root, false)
    const broken = engine.checkContract({
      root,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    assert.deepEqual(broken.outcome.unattributed, [])
    const valueSeg = broken.outcome.segments.find(seg => seg.id.startsWith('field:event:demo/event::value@'))
    assert.ok(valueSeg !== undefined && valueSeg.problems.length > 0, 'broken payload field must fail its probe')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * Provenance: docs/design.md principle 6-2
 * promises that upstream widening a field from non-null to nullable
 * (`string` -> `string | undefined`) MUST fail the probe — the flagship
 * example of the whole toolchain. A minimal fixture proved the miss: the
 * field probe only replayed `const _probe = spec.access; void _probe`,
 * which compiles under any nullability, so the exact promised break
 * passed silently. Per principle 6-3 the fix starts here: these cases
 * must be red before the fix and green after, INCLUDING the tolerance
 * cases (principle 6's other half: no false positives on legal code).
 */
const NONNULL_SOURCE = `
import type { Context } from '@deepseek-ai/cordis'

declare function report(value: unknown): void

export function apply(app: Context): void {
  report(app.session.id)
  app.logger?.info('boot')
  if (app.session.label === undefined) return
  report(app.session.label)
  report(app.session.id!)
  const tag = app.session.note
  if (tag === undefined) return
  report(tag)
  report(app.session.note as string)
}
`

/** `session.id/label/note: string` | all `| undefined` | `id` deleted. */
function writeNonNullUpstream(root: string, variant: 'strict' | 'nullable' | 'deleted-id' | 'opaque-id'): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '0.0.0', type: 'module' }))
  const cordisDir = join(root, 'node_modules/@deepseek-ai/cordis')
  mkdirSync(cordisDir, { recursive: true })
  writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
  const idType = variant === 'opaque-id' ? 'unknown' : variant === 'nullable' ? 'string | undefined' : 'string'
  const fieldType = (name: string): string => `    ${name}: ${name === 'id' ? idType : variant === 'nullable' ? 'string | undefined' : 'string'}\n`
  writeFileSync(join(cordisDir, 'index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a' }) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  session: {
${variant === 'deleted-id' ? '' : fieldType('id')}${fieldType('label')}${fieldType('note')}  }
  logger?: { info(msg: string): void }
}
`)
}

test('non-null pin: bare reads catch nullable widening; tolerant reads stay clean (principle 6-2)', async () => {
  const engine = await loadEngine()
  const root = mkdtempSync(join(tmpdir(), 'dsh-nonnull-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeNonNullUpstream(root, 'strict')
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(root, 'src/plugin.ts'), NONNULL_SOURCE)

    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)

    // --- scan-level facts: the pin marker lands on exactly the bare value reads.
    const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as {
      fieldPaths: Record<string, Record<string, { accesses: Array<{ site: string; pin?: boolean }> }>>
    }
    const bySite = (path: string): Record<string, boolean | undefined> => {
      const entries = coupling.fieldPaths['@deepseek-ai/cordis']?.[path]?.accesses ?? []
      return Object.fromEntries(entries.map(access => [access.site, access.pin === true]))
    }
    const idSites = bySite('session.id')
    assert.equal(idSites['src/plugin.ts:7'], true, 'bare value read must carry the non-null pin')
    assert.equal(idSites['src/plugin.ts:11'], false, 'a non-null asserted read (!) takes responsibility itself — no pin')
    const labelSites = bySite('session.label')
    assert.equal(labelSites['src/plugin.ts:10'], true, 'the guarded read keeps its pin (the prelude narrows before it)')
    assert.equal(labelSites['src/plugin.ts:9'], false, 'the guard condition read is a test, not a value use')
    assert.equal(bySite('session.note')['src/plugin.ts:12'], false,
      'an alias captured then guarded through the alias is null-aware — no pin on the capture site')
    assert.equal(bySite('logger')['src/plugin.ts:8'], false, 'optional-chained prefix is null-aware — no pin')
    assert.equal(bySite('logger.info')['src/plugin.ts:8'], false, 'optional-chained chain is null-aware — no pin')
    assert.equal(bySite('session.note')['src/plugin.ts:15'], false,
      'a cast read (as) takes responsibility itself — no pin (r8: dsh-ops context.scope as Agent was mispinned)')

    const runOn = () => engine.checkContract({
      root, coupling,
      fieldSpecs: engine.probeSpecsFromCoupling(coupling).fieldSpecs,
      discriminantSpecs: engine.probeSpecsFromCoupling(coupling).discriminantSpecs,
      unverifiable: {}, implicitFragments: {}, implicitSeams: [], implicitRuns: {},
    })
    const segOf = (run: ReturnType<typeof runOn>, id: string) =>
      run.outcome.segments.find(seg => seg.id === id)

    // --- strict upstream: everything compiles clean.
    const strict = runOn()
    assert.deepEqual(strict.outcome.unattributed, [])
    for (const seg of strict.outcome.segments) {
      assert.deepEqual(seg.problems, [], `segment ${seg.title} failed: ${seg.problems.join('; ')}`)
    }

    // --- nullable upstream: exactly the pinned bare read goes red (TS2322
    // from the NonNullable assignment); every tolerant shape stays clean.
    writeNonNullUpstream(root, 'nullable')
    const nullable = runOn()
    assert.deepEqual(nullable.outcome.unattributed, [])
    const pinned = segOf(nullable, 'field:@deepseek-ai/cordis::session.id@src/plugin.ts:7')
    assert.ok(pinned !== undefined && pinned.problems.length > 0
      && pinned.problems.some(problem => problem.startsWith('TS2322')),
      `the pinned bare read must fail under widening: ${pinned?.problems.join(' | ') ?? '(segment missing)'}`)
    for (const seg of nullable.outcome.segments) {
      if (seg.id === 'field:@deepseek-ai/cordis::session.id@src/plugin.ts:7') continue
      assert.deepEqual(seg.problems, [], `tolerant segment must stay clean under widening: ${seg.id}: ${seg.problems.join('; ')}`)
    }

    // --- opaque upstream (`unknown`): the pin is a vacuous pass. `NonNullable`
    // would collapse to `{}` and make every unknown-typed bare read unconditionally
    // red (r8: dsh-ops tools/post-execute :: arguments); Exclude keeps it clean.
    writeNonNullUpstream(root, 'opaque-id')
    const opaque = runOn()
    assert.deepEqual(opaque.outcome.unattributed, [])
    const opaquePinned = segOf(opaque, 'field:@deepseek-ai/cordis::session.id@src/plugin.ts:7')
    assert.ok(opaquePinned !== undefined && opaquePinned.problems.length === 0,
      `the pin on an unknown-typed read must be vacuous, not red: ${opaquePinned?.problems.join(' | ') ?? '(segment missing)'}`)

    // --- deleted field: both read sites report TS2339 (pre-existing behavior).
    writeNonNullUpstream(root, 'deleted-id')
    const deleted = runOn()
    for (const site of ['src/plugin.ts:7', 'src/plugin.ts:11']) {
      const seg = segOf(deleted, `field:@deepseek-ai/cordis::session.id@${site}`)
      assert.ok(seg !== undefined && seg.problems.some(problem => problem.startsWith('TS2339')),
        `deleted field must fail at ${site}: ${seg?.problems.join(' | ') ?? '(segment missing)'}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('engine handles unnormalized legacy coupling.json aliases in elementOf and event hooks', async () => {
  const engine = await loadEngine()
  const root = mkdtempSync(join(tmpdir(), 'dsh-legacy-alias-'))
  try {
    writeMockUpstream(root, true)
    const coupling = {
      packages: {
        '@deepseek-ai/cordis': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/plugin.ts'], value: [] } } },
        '@deepseek-ai/dsh-demo': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/plugin.ts'], value: [] } } },
      },
      injectedServices: [],
      srcHooks: [{ event: 'demo/event', via: 'on', params: ['ev'], sites: ['src/plugin.ts:5'] }],
      testHooks: [],
      ctxAccesses: {},
      fieldPaths: {
        '@deepseek-ai/dsh-demo': {
          'data.inserted[].source.senderId': {
            rootType: 'SessionEvent',
            accesses: [{
              site: 'src/plugin.ts:12',
              guards: [
                { expr: 'evt.type', kind: 'eq', literal: 'call' },
                { expr: 'item.source.kind', kind: 'eq', literal: 'agent' },
              ],
              elementOf: 'evt.data.inserted',
              binding: 'item',
            }],
          },
        },
        'event:demo/event': {
          value: {
            rootType: 'unknown',
            accesses: [{
              site: 'src/plugin.ts:7',
              guards: [{ expr: 'ev.kind', kind: 'eq', literal: 'a' }],
            }],
          },
        },
      },
      discriminants: {},
    }
    const specs = engine.probeSpecsFromCoupling(coupling)
    const run = engine.checkContract({
      root,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
      typeImports: { '@deepseek-ai/cordis': ['Context'] },
    })
    assert.deepEqual(run.outcome.unattributed, [])
    assert.deepEqual(run.outcome.unprobed, [])
    for (const seg of run.outcome.segments) {
      assert.deepEqual(seg.problems, [], `segment ${seg.title} failed: ${seg.problems.join('; ')}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scanner records re-exports and type-position import() expressions', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reexport-importtype-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'fixture-plugin',
      version: '0.0.0',
      type: 'module',
      devDependencies: {
        '@deepseek-ai/dsh-demo': '0.1.0',
        '@deepseek-ai/cordis': '4.1.0',
      },
    }))
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(root, 'src/plugin.ts'), `
export type { SessionEvent } from '@deepseek-ai/dsh-demo'
export { Context } from '@deepseek-ai/cordis'

export function inspect(ev: import('@deepseek-ai/dsh-session').SessionEvent): void {
  void ev.seq
}
`)
    const conflicting = runScript(['--write', '--check'], root)
    assert.equal(conflicting.status, 2, 'passing --write and --check together is a usage error (exit 2)')
    assert.match(conflicting.stderr, /mutually exclusive/)

    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)

    const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as {
      packages: Record<string, { declaredIn: string[]; roots: Record<string, { type: string[]; value: string[] }> }>
      fieldPaths: Record<string, Record<string, { rootType: string; accesses: Array<{ site: string }> }>>
    }

    assert.deepEqual(coupling.packages['@deepseek-ai/dsh-demo']?.declaredIn, ['devDependencies'])
    assert.deepEqual(coupling.packages['@deepseek-ai/dsh-demo']?.roots.src?.type, ['src/plugin.ts'])
    assert.deepEqual(coupling.packages['@deepseek-ai/cordis']?.roots.src?.value, ['src/plugin.ts'])
    assert.deepEqual(coupling.packages['@deepseek-ai/dsh-session']?.roots.src?.type, ['src/plugin.ts'])

    const seqRecord = coupling.fieldPaths['@deepseek-ai/dsh-session']?.['seq']
    assert.ok(seqRecord !== undefined, 'expected seq field path for inline import() annotation')
    assert.equal(seqRecord.rootType, "import('@deepseek-ai/dsh-session').SessionEvent")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('engine handles duplicate hook events (different params/via) without seam ID collision', async () => {
  const engine = await loadEngine()
  const root = mkdtempSync(join(tmpdir(), 'dsh-dup-hooks-'))
  try {
    writeMockUpstream(root, true)
    const coupling = {
      packages: {
        '@deepseek-ai/cordis': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/a.ts'], value: [] } } },
      },
      injectedServices: [],
      srcHooks: [
        { event: 'demo/event', via: 'on', params: [], sites: ['src/a.ts:1'] },
        { event: 'demo/event', via: 'on', params: ['ev'], sites: ['src/b.ts:2'] },
      ],
      testHooks: [
        { event: 'demo/event', via: 'emit', params: [], sites: ['tests/a.test.ts:1'] },
      ],
      ctxAccesses: {},
      fieldPaths: {
        'event:demo/event': {
          value: {
            rootType: 'unknown',
            accesses: [{
              site: 'src/b.ts:4',
              guards: [{ expr: 'payload.kind', kind: 'eq', literal: 'a' }],
            }],
          },
        },
      },
      discriminants: {},
    }
    const specs = engine.probeSpecsFromCoupling(coupling)
    const run = engine.checkContract({
      root,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
      typeImports: { '@deepseek-ai/cordis': ['Context'] },
    })
    assert.deepEqual(run.outcome.unattributed, [])
    assert.deepEqual(run.outcome.unprobed, [])
    const segmentIds = run.outcome.segments.map(seg => seg.id)
    assert.equal(new Set(segmentIds).size, segmentIds.length, 'segment IDs must be distinct')
    for (const seg of run.outcome.segments) {
      assert.deepEqual(seg.problems, [], `segment ${seg.title} failed: ${seg.problems.join('; ')}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('probeVersionLockstep catches @deepseek-ai/dsh bellwether version mismatch', async (context) => {
  const engine = await loadEngine()

  const envWithFiles = (files: Record<string, string>) => ({
    root: '/fixture',
    readText: (relativePath: string): string => {
      const content = files[relativePath]
      if (content === undefined) throw new Error(`missing fixture file: ${relativePath}`)
      return content
    },
    unprobed: [] as const,
  })

  await assert.rejects(
    () => engine.probeVersionLockstep(
      context,
      envWithFiles({
        'package.json': JSON.stringify({
          engines: { dsh: '>=0.2.2-rc.3 <0.3.0-0' },
          devDependencies: {
            '@deepseek-ai/dsh': '0.2.2-rc.1',
            '@deepseek-ai/dsh-agent': '0.2.2-rc.3',
          },
        }),
        '.github/workflows/ci.yml': 'name: ci\n',
        'baseline.json': JSON.stringify({
          packages: {
            dsh: { version: '0.2.2-rc.3' },
            'dsh-agent': { version: '0.2.2-rc.3' },
          },
        }),
      }),
    ),
    /manifest must pin exactly one dsh train/,
  )

  await assert.rejects(
    () => engine.probeVersionLockstep(
      context,
      envWithFiles({
        'package.json': JSON.stringify({
          engines: { dsh: '>=0.2.2-rc.3 <0.3.0-0' },
          devDependencies: {
            '@deepseek-ai/dsh': '0.2.2-rc.3',
            '@deepseek-ai/dsh-agent': '0.2.2-rc.3',
          },
        }),
        '.github/workflows/ci.yml': 'name: ci\n',
        'baseline.json': JSON.stringify({
          packages: {
            dsh: { version: '0.2.2-rc.1' },
            'dsh-agent': { version: '0.2.2-rc.3' },
          },
        }),
      }),
    ),
    /baseline\.json must fingerprint one dsh train/,
  )
})

test('cli.mjs enforces path containment, pre-deletion hash verification, and atomic preflight sync', () => {
  const CLI = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(CLI)) return

  const runCli = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  })

  // Case A: Atomic preflight on update conflict (1st file missing, 2nd file locally modified).
  const dirA = mkdtempSync(join(tmpdir(), 'dsh-cli-preflight-'))
  try {
    const initial = runCli(['sync', '--into', dirA])
    assert.equal(initial.status, 0, `${initial.stdout}\n${initial.stderr}`)

    const firstFile = join(dirA, 'scripts/analyze-dsh-coupling.mjs')
    const secondFile = join(dirA, 'scripts/bump-upstream.mjs')
    rmSync(firstFile)
    writeFileSync(secondFile, `${readFileSync(secondFile, 'utf8')}\n// local edit\n`)

    const conflicted = runCli(['sync', '--into', dirA])
    // 三态退出码：本地修改冲突是「消费仓现场与清单不符」的输入失守（exit 2），
    // 不是受管文件内容的判红（exit 1）。
    assert.equal(conflicted.status, 2, `${conflicted.stdout}\n${conflicted.stderr}`)
    assert.match(conflicted.stderr, /REFUSED:.*bump-upstream\.mjs/)
    assert.equal(existsSync(firstFile), false, 'preflight must reject before writing earlier files')
  } finally {
    rmSync(dirA, { recursive: true, force: true })
  }

  // Case B: Pre-deletion hash check for de-managed file.
  const dirB = mkdtempSync(join(tmpdir(), 'dsh-cli-delete-'))
  try {
    const initial = runCli(['sync', '--into', dirB])
    assert.equal(initial.status, 0, `${initial.stdout}\n${initial.stderr}`)

    const manifestPath = join(dirB, '.dsh-seam.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      source: unknown
      files: Record<string, string>
    }
    manifest.files['scripts/obsolete.mjs'] = '0'.repeat(64)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const obsoletePath = join(dirB, 'scripts/obsolete.mjs')
    writeFileSync(obsoletePath, 'locally modified content\n')

    const refused = runCli(['sync', '--into', dirB])
    assert.equal(refused.status, 2, 'a locally modified de-managed file is an input precondition failure (exit 2)')
    assert.match(refused.stderr, /REFUSED:.*obsolete\.mjs.*no longer managed/)
    assert.equal(readFileSync(obsoletePath, 'utf8'), 'locally modified content\n')
  } finally {
    rmSync(dirB, { recursive: true, force: true })
  }

  // Case C: Path traversal rejection in both check and sync.
  const dirC = mkdtempSync(join(tmpdir(), 'dsh-cli-escape-'))
  try {
    const initial = runCli(['sync', '--into', dirC])
    assert.equal(initial.status, 0, `${initial.stdout}\n${initial.stderr}`)

    const manifestPath = join(dirC, '.dsh-seam.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      source: unknown
      files: Record<string, string>
    }
    manifest.files['../escape.txt'] = '0'.repeat(64)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const checked = runCli(['check', '--into', dirC])
    assert.equal(checked.status, 2, 'an out-of-bounds managed path is corrupt input (exit 2)')
    assert.match(checked.stderr, /REFUSED: managed path escapes consumer root/)

    const synced = runCli(['sync', '--into', dirC])
    assert.equal(synced.status, 2, 'an out-of-bounds managed path is corrupt input (exit 2)')
    assert.match(synced.stderr, /REFUSED: managed path escapes consumer root/)
  } finally {
    rmSync(dirC, { recursive: true, force: true })
  }

  // Case D: Corrupt .dsh-seam.json fails closed instead of triggering fresh install (H4).
  const dirD = mkdtempSync(join(tmpdir(), 'dsh-cli-corrupt-'))
  try {
    writeFileSync(join(dirD, '.dsh-seam.json'), '{corrupt')

    const checked = runCli(['check', '--into', dirD])
    assert.equal(checked.status, 2, 'a corrupt manifest is unreadable input (exit 2)')
    assert.match(checked.stderr, /REFUSED: corrupt \.dsh-seam\.json/)

    const synced = runCli(['sync', '--into', dirD])
    assert.equal(synced.status, 2, 'a corrupt manifest is unreadable input (exit 2)')
    assert.match(synced.stderr, /REFUSED: corrupt \.dsh-seam\.json/)
  } finally {
    rmSync(dirD, { recursive: true, force: true })
  }

  // Case E: Empty files map fails check; offline matching is green, drift is red,
  // and staleness is resolved by sync (decision 7: check = offline gate only).
  const dirE = mkdtempSync(join(tmpdir(), 'dsh-cli-stale-'))
  try {
    writeFileSync(join(dirE, '.dsh-seam.json'), JSON.stringify({ source: {}, files: {} }))
    const emptyChecked = runCli(['check', '--into', dirE])
    assert.equal(emptyChecked.status, 2, 'an empty manifest is an incomplete input (exit 2)')
    assert.match(emptyChecked.stderr, /empty \.dsh-seam\.json/)

    rmSync(join(dirE, '.dsh-seam.json'))
    const initial = runCli(['sync', '--into', dirE])
    assert.equal(initial.status, 0, `${initial.stdout}\n${initial.stderr}`)

    const staleTarget = join(dirE, 'scripts/check-compat.mjs')
    const oldContent = '// old synced version\n'
    writeFileSync(staleTarget, oldContent)
    const oldHash = createHash('sha256').update(oldContent).digest('hex')
    const manifestPath = join(dirE, '.dsh-seam.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      source: unknown
      files: Record<string, string>
    }
    manifest.files['scripts/check-compat.mjs'] = oldHash
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    // A file matching its recorded hash is green — even if the payload has moved on;
    // check deliberately knows nothing about the source checkout anymore.
    const matchChecked = runCli(['check', '--into', dirE])
    assert.equal(matchChecked.status, 0, `${matchChecked.stdout}\n${matchChecked.stderr}`)
    // Content diverging from the recorded hash is still a hard offline failure...
    writeFileSync(staleTarget, '// tampered\n')
    const driftChecked = runCli(['check', '--into', dirE])
    assert.equal(driftChecked.status, 1, `${driftChecked.stdout}\n${driftChecked.stderr}`)
    assert.match(driftChecked.stderr, /drift/)
    // ...and sync is where staleness gets resolved: restore the recorded bytes
    // (tampered state must be refused by sync's own guard), then refresh and re-stamp.
    writeFileSync(staleTarget, oldContent)
    const resynced = runCli(['sync', '--into', dirE])
    assert.equal(resynced.status, 0, `${resynced.stdout}\n${resynced.stderr}`)
    const after = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string> }
    assert.notEqual(after.files['scripts/check-compat.mjs'], oldHash)
  } finally {
    rmSync(dirE, { recursive: true, force: true })
  }
})

test('engine compareVersions vectors and standardSpecs intersection maintain contract parity (H5)', async () => {
  const engine = await loadEngine()
  const { standardSpecs } = await loadStandardSpecs()

  assert.equal(engine.compareVersions('0.2.2-rc.4+build.1', '0.2.2-rc.4'), 0)
  assert.ok(engine.compareVersions('0.2.9+build.1', '0.2.10') < 0)
  assert.ok(engine.compareVersions('0.2.2-rc.1', '0.2.2') < 0)
  assert.ok(engine.compareVersions('0.2.2-1', '0.2.2-alpha') < 0)
  assert.ok(engine.compareVersions('0.2.2-rc.2', '0.2.2-rc.10') < 0)

  const coupling = {
    srcHooks: [],
    testHooks: [],
    ctxAccesses: {},
    injectedServices: [],
    fieldPaths: {
      '@deepseek-ai/dsh-fixture-tools': {
        'opaque.reading': {
          rootType: 'JsonValue',
          accesses: [{ site: 'src/a.ts:1', guards: [] }],
        },
      },
      '@deepseek-ai/dsh-fixture-session': {
        'data.inserted[].source.senderId': {
          rootType: 'SessionEvent',
          accesses: [{ site: 'src/a.ts:2', guards: [] }],
        },
      },
    },
    discriminants: {},
  }
  const specs = standardSpecs(coupling, [
    {
      id: 'fixture-settled-surface',
      description: 'test',
      usedAt: 'src/a.ts:1',
      auditSection: 'test',
      probe: 'test',
      acknowledged: [],
    },
  ], {
    unverifiable: {
      '@deepseek-ai/dsh-fixture-tools::opaque.reading': 'opaque JsonValue indexed read; runtime-evidenced by implicit/fixture-receipt.',
    },
    implicitFragments: {
      'fixture-settled-surface': [
        {
          parameter: "source: Extract<MessageSource, { kind: 'fixture-settled' }>",
          body: [
            'const _summary: string = source.summary',
            'void _summary',
          ],
        },
      ],
    },
    abnormal: {
      title: '[abnormal] dropping senderId from a mock checkout breaks the generated probe',
      specKey: '@deepseek-ai/dsh-fixture-session::data.inserted[].source.senderId',
      packageName: '@deepseek-ai/dsh-fixture-session',
      typesImportLine: "import type { SessionEvent } from '@deepseek-ai/dsh-fixture-session'",
      mockTypes: `
export interface SettledSource {
    kind: 'fixture-settled'
    senderId: string
}
export type MessageSource = SettledSource
export interface UserMessage {
    id: string
    content: readonly unknown[]
    source: MessageSource
}
export type SessionEvent = {
    type: 'agent/inbox/spliced'
    seq: number
    data: { inserted: UserMessage[] }
}
`,
      droppedLine: '    senderId: string',
      expectedField: 'senderId',
    },
  })
  assert.ok('@deepseek-ai/dsh-fixture-tools::opaque.reading' in specs.unverifiable)
  assert.ok('fixture-settled-surface' in specs.implicitFragments)
  assert.ok(specs.abnormal !== undefined)
  // Intersection is a filter, not a union: library keys the coupling does not
  // record, and fragment ids the registry does not carry, stay out.
  assert.ok(!('@deepseek-ai/dsh-fixture-tools::opaque.unrelated' in specs.unverifiable))
})

test('payload neutrality: standardSpecs injects no library content of its own', async () => {
  const { standardSpecs } = await loadStandardSpecs()
  // The exact surfaces and seam id the pilot-era built-in library shipped
  // (standard-specs.ts before 2026-11-14). A coupling/registry that would
  // have matched them ALL must still receive an empty injection — the shared
  // payload carries consumer facts through the library parameter only.
  const coupling = {
    srcHooks: [],
    testHooks: [],
    ctxAccesses: {},
    injectedServices: [],
    fieldPaths: {
      '@deepseek-ai/cordis': {
        mcpManager: { rootType: 'Context', accesses: [{ site: 'src/a.ts:1', guards: [] }] },
        'mcpManager.register': { rootType: 'Context', accesses: [{ site: 'src/a.ts:2', guards: [] }] },
      },
      '@deepseek-ai/dsh-tools': {
        'value.messageId': { rootType: 'JsonValue', accesses: [{ site: 'src/a.ts:3', guards: [] }] },
        'value.messageId.length': { rootType: 'JsonValue', accesses: [{ site: 'src/a.ts:4', guards: [] }] },
      },
      '@deepseek-ai/dsh-session': {
        'data.inserted[].source.senderSessionId': { rootType: 'SessionEvent', accesses: [{ site: 'src/a.ts:5', guards: [] }] },
      },
    },
    discriminants: {},
  }
  const specs = standardSpecs(coupling, [
    {
      id: 'subagent-settled-surface',
      description: 'test',
      usedAt: 'src/a.ts:1',
      auditSection: 'test',
      probe: 'test',
      acknowledged: [],
    },
  ])
  assert.deepEqual(specs.unverifiable, {}, 'no unverifiable exemption may ship from the payload itself')
  assert.deepEqual(specs.implicitFragments, {}, 'no implicit fragment may ship from the payload itself')
  assert.equal(specs.abnormal, undefined, 'no abnormal scenario may ship from the payload itself')
})

test('verify-coupling.mjs verifies a plugin root coupling.json, reports missing exports, and rejects detached positional files (M6/M8)', () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'dsh-verify-root-'))
  const externalDir = mkdtempSync(join(tmpdir(), 'dsh-verify-ext-'))
  try {
    writeMockUpstream(root, true)
    const contract = JSON.stringify({
      packages: {
        '@deepseek-ai/cordis': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/a.ts'], value: [] } } },
        '@deepseek-ai/dsh-demo': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/a.ts'], value: [] } } },
      },
      injectedServices: [],
      srcHooks: [],
      testHooks: [],
      ctxAccesses: {},
      fieldPaths: {
        '@deepseek-ai/dsh-demo': {
          'data.inserted': {
            rootType: 'SessionEvent',
            accesses: [{
              site: 'src/a.ts:10',
              guards: [{ expr: 'event.type', kind: 'eq', literal: 'call' }],
            }],
          },
        },
      },
      discriminants: {},
    })
    writeFileSync(join(root, 'coupling.json'), contract)
    const detachedPath = join(externalDir, 'external-coupling.json')
    writeFileSync(detachedPath, contract)

    const detached = spawnSync(process.execPath, [VERIFY_SCRIPT, detachedPath], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(detached.status, 2, `detached coupling.json positional arg must be rejected:\n${detached.stdout}\n${detached.stderr}`)
    assert.match(detached.stderr, /unexpected argument/)

    const pass = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(pass.status, 0, `${pass.stdout}\n${pass.stderr}`)
    assert.match(pass.stdout, /probes compile clean/)

    writeFileSync(join(root, 'node_modules/@deepseek-ai/dsh-demo/index.d.ts'), 'export interface Other {}\n')
    const fail = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(fail.status, 1, `${fail.stdout}\n${fail.stderr}`)
    assert.match(fail.stdout, /broken root type: @deepseek-ai\/dsh-demo::data\.inserted/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(externalDir, { recursive: true, force: true })
  }
})

test('check-compat.mjs enforces lower bound and -0 prerelease upper wall (M8)', () => {
  const CHECK_COMPAT_SCRIPT = fileURLToPath(new URL('../../scripts/check-compat.mjs', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'dsh-compat-'))
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    const scriptCopy = join(root, 'scripts/check-compat.mjs')
    copyFileSync(CHECK_COMPAT_SCRIPT, scriptCopy)

    const bootDir = join(root, 'node_modules/@deepseek-ai/dsh-app-boot')
    mkdirSync(bootDir, { recursive: true })
    writeFileSync(join(bootDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-app-boot',
      version: '0.2.2-rc.3',
      type: 'module',
      exports: './index.js',
    }))
    writeFileSync(join(bootDir, 'index.js'), `
export function getDshRuntimeVersion() { return '0.2.2-rc.3' }
export function pluginCompatibilityWarning(issue) { return String(issue?.message ?? 'incompatible') }
export function evaluatePluginCompatibility(manifest, _peers = {}, version = getDshRuntimeVersion()) {
  const range = manifest?.engines?.dsh
  if (typeof range !== 'string') return { message: 'missing engines.dsh' }
  const hasUpperZero = /<\\s*0\\.3\\.0-0\\s*$/.test(range)
  if (version === '0.3.0-alpha.1') {
    return hasUpperZero ? { message: version + ' is outside ' + range } : null
  }
  return null
}
`)

    const validManifest = join(root, 'valid.json')
    writeFileSync(validManifest, JSON.stringify({
      name: 'fixture-plugin',
      version: '0.1.0',
      engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' },
    }))
    const valid = spawnSync(process.execPath, [scriptCopy], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_MANIFEST: validManifest },
    })
    assert.equal(valid.status, 0, `${valid.stdout}\n${valid.stderr}`)

    const invalidManifest = join(root, 'invalid.json')
    writeFileSync(invalidManifest, JSON.stringify({
      name: 'fixture-plugin',
      version: '0.1.0',
      engines: { dsh: '>=0.2.2-rc.1 <0.3.0' },
    }))
    const invalid = spawnSync(process.execPath, [scriptCopy], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_MANIFEST: invalidManifest },
    })
    assert.equal(invalid.status, 1, `${invalid.stdout}\n${invalid.stderr}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli.mjs supports bare npx-style self-bootstrapping, default --into, and Level 0 zero-write verify', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  const repoPayload = fileURLToPath(new URL('../../../payload', import.meta.url))
  if (!existsSync(repoCli) || !existsSync(repoPayload)) return

  const bareNpxDir = mkdtempSync(join(tmpdir(), 'dsh-bare-npx-'))
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-level0-plugin-'))
  const syncedConsumerDir = mkdtempSync(join(tmpdir(), 'dsh-default-into-'))
  try {
    // 1. Simulate a bare npx tarball checkout: cli.mjs + payload/ + package.json with _resolved, no .git, no node_modules, no dist-test.
    const bareCli = join(bareNpxDir, 'cli.mjs')
    copyFileSync(repoCli, bareCli)
    cpSync(repoPayload, join(bareNpxDir, 'payload'), { recursive: true })
    writeFileSync(join(bareNpxDir, 'package.json'), JSON.stringify({
      name: 'dsh-seam',
      version: '0.0.0',
      type: 'module',
      _resolved: 'https://codeload.github.com/YMoose/dsh-seam/tar.gz/deadbeef1234567890abcdef1234567890abcdef',
    }))

    // 2. Test default --into (cwd): the manifest is portable (repo + ref, no absolute path).
    const syncDefault = spawnSync(process.execPath, [bareCli, 'sync'], {
      cwd: syncedConsumerDir,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(syncDefault.status, 0, `${syncDefault.stdout}\n${syncDefault.stderr}`)
    const manifestPath = join(syncedConsumerDir, '.dsh-seam.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      source: { repo: string; ref: string; path?: unknown }
      files: Record<string, string>
    }
    assert.equal(manifest.source.ref, 'deadbeef1234567890abcdef1234567890abcdef')
    assert.equal(manifest.source.repo, 'https://github.com/YMoose/dsh-seam')
    assert.equal(manifest.source.path, undefined)

    // check is a pure offline gate: it never locates a dsh-seam source checkout.
    const checkDefault = spawnSync(process.execPath, [bareCli, 'check'], {
      cwd: syncedConsumerDir,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(checkDefault.status, 0, `${checkDefault.stdout}\n${checkDefault.stderr}`)
    assert.match(checkDefault.stdout, /pinned to YMoose\/dsh-seam@deadbee/)

    // 3. Level 0 zero-write verification on a fresh plugin repo (no coupling.json, no implicit-seams.ts).
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    writeFileSync(join(pluginDir, 'src/index.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-demo'

export function apply(ctx: Context): void {
  ctx.on('demo/event', (payload) => {
    if (payload.kind === 'a') void payload.value
  })
}

export function onSession(event: SessionEvent): void {
  if (event.type === 'call') {
    for (const item of event.data.inserted) {
      if (item.source.kind === 'agent') void item.source.senderId
    }
  }
}
`)
    const beforeEntries = readdirSync(pluginDir).sort()
    const level0Pass = spawnSync(process.execPath, [bareCli, 'verify', '--repo', pluginDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(level0Pass.status, 0, `${level0Pass.stdout}\n${level0Pass.stderr}`)
    assert.match(level0Pass.stdout, /scanned .* \(ephemeral, 0 files written\)/)
    assert.match(level0Pass.stdout, /probes compile clean/)
    assert.deepEqual(readdirSync(pluginDir).sort(), beforeEntries, 'Level 0 verify must leave 0 new files or directories in plugin repo')

    // Breaking upstream types must fail Level 0 verify without writing files.
    writeMockUpstream(pluginDir, false)
    const level0Fail = spawnSync(process.execPath, [bareCli, 'verify', '--repo', pluginDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(level0Fail.status, 1, `${level0Fail.stdout}\n${level0Fail.stderr}`)
    assert.deepEqual(readdirSync(pluginDir).sort(), beforeEntries, 'Level 0 failed verify must still leave 0 new files in plugin repo')

    // 4. Level 1 scan --write materializes coupling.json and subsequent verify uses it.
    writeMockUpstream(pluginDir, true)
    const scanWrite = spawnSync(process.execPath, [bareCli, 'scan', '--root', pluginDir, '--write'], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(scanWrite.status, 0, `${scanWrite.stdout}\n${scanWrite.stderr}`)
    assert.equal(existsSync(join(pluginDir, 'coupling.json')), true)

    const level1Pass = spawnSync(process.execPath, [bareCli, 'verify', '--repo', pluginDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(level1Pass.status, 0, `${level1Pass.stdout}\n${level1Pass.stderr}`)
    assert.doesNotMatch(level1Pass.stdout, /ephemeral/)
    assert.match(level1Pass.stdout, /probes compile clean/)
  } finally {
    rmSync(bareNpxDir, { recursive: true, force: true })
    rmSync(pluginDir, { recursive: true, force: true })
    rmSync(syncedConsumerDir, { recursive: true, force: true })
  }
})

test('real-world plugin patterns (G1 multi-param hook, G2 cast/widening, G3 zero-dep repo, G4 ambient d.ts, G5 explicit any callback, P3-2 exempt dedup)', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const engine = await loadEngine()

  // Part 1: G1 + G2 + G4 + P3-2 in a realistic plugin fixture.
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-real-patterns-'))
  try {
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    mkdirSync(join(pluginDir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    // Extend mock @deepseek-ai/cordis Events with a multi-parameter hook.
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/cordis/index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a'; value: string } | { kind: 'b'; count: number }) => void
  'session/event': (session: { id: string }, event: import('@deepseek-ai/dsh-demo').SessionEvent) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  logger?: { info(msg: string): void }
}
`)
    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    // G4: ambient module declaration for a host-provided virtual package.
    writeFileSync(join(pluginDir, 'src/ambient.d.ts'), `
declare module '@deepseek-ai/dsh-virtual-ui' {
  export interface WidgetProps {
    title: string
  }
}
`)
    writeFileSync(join(pluginDir, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-demo'
import type { WidgetProps } from '@deepseek-ai/dsh-virtual-ui'

export function apply(app: Context): void {
  // G1: second callback parameter is the SessionEvent payload.
  app.on('session/event', (session, event) => {
    void session.id
    if (event.type === 'call') {
      void event.data.inserted
    }
  })

  // P3-2: two accesses to the same unmerged injected ctx service.
  ;(app as unknown as { customSvc: { ping(): void } }).customSvc.ping()
  ;(app as unknown as { customSvc: { ping(): void } }).customSvc.ping()
}

export function onSession(event: SessionEvent): void {
  // G2: deliberate widening to string + cast escape hatch for private events.
  const eventType: string = event.type
  if (eventType === 'private/untyped-event') {
    void (event as unknown as { data: { toolName: string } }).data.toolName
    return
  }
  if ((event as unknown as { type: string }).type === 'another/private-event') return
  if (event.type === 'call') {
    const extraData = event.data as unknown as { custom?: string }
    void extraData.custom
    void event.data.inserted
  }
}

export function renderWidget(widget: WidgetProps): string {
  return widget.title
}
`)

    const scanned = runScript(['--write'], pluginDir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)

    const coupling = JSON.parse(readFileSync(join(pluginDir, 'coupling.json'), 'utf8')) as {
      fieldPaths: Record<string, Record<string, unknown>>
      discriminants: Record<string, Record<string, string[]>>
    }
    assert.ok(
      coupling.fieldPaths['event:session/event#1']?.['data.inserted'] !== undefined,
      'G1: 2nd hook parameter access must be stored under event:session/event#1',
    )
    const demoDiscriminants = coupling.discriminants['@deepseek-ai/dsh-demo']?.['type'] ?? []
    assert.ok(!demoDiscriminants.includes('private/untyped-event'), 'G2: widened string comparison must not enter discriminants')
    assert.ok(!demoDiscriminants.includes('another/private-event'), 'G2: cast comparison must not enter discriminants')

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stdout, /2 borrowed surface\(s\)/)
    const borrowedLines = verified.stdout.split(/\r?\n/).filter(line => line.includes('~ borrowed (unsigned') && line.includes('@deepseek-ai/cordis::customSvc.ping'))
    assert.equal(borrowedLines.length, 1, `P3-2: duplicate surface should only print once:\n${verified.stdout}`)
    assert.match(verified.stdout, /~ borrowed \(unsigned[^)]*\): @deepseek-ai\/cordis::customSvc\.ping — TS2339 \(2 sites\)/)

    // H4': L0 casts and widened `: string` discriminant must route to Port C (implicit suspects) on scan --check --implicit.
    const checkWithCasts = runScript(['--check', '--implicit'], pluginDir)
    assert.equal(checkWithCasts.status, 1, `${checkWithCasts.stdout}\n${checkWithCasts.stderr}`)
    assert.match(checkWithCasts.stdout + checkWithCasts.stderr, /unacknowledged implicit-contract suspect/)
    assert.match(checkWithCasts.stdout, /private\/untyped-event/)
    assert.match(checkWithCasts.stdout, /extraData\.custom/)
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
  }

  // Part 2: G5 explicit `: any` callback on an unknown hook suppresses cascading TS7006 noise.
  const g5Dir = mkdtempSync(join(tmpdir(), 'dsh-g5-any-hook-'))
  try {
    mkdirSync(join(g5Dir, 'src'), { recursive: true })
    mkdirSync(join(g5Dir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(g5Dir, true)
    writeFileSync(join(g5Dir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(g5Dir, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'

export function apply(ctx: Context): void {
  ctx.on('agent/unknown-error', (payload: any) => {
    void payload.foo
  })
}
`)
    const scanned = runScript(['--write'], g5Dir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(g5Dir, 'coupling.json'), 'utf8')) as {
      fieldPaths: Record<string, unknown>
    }
    assert.equal(coupling.fieldPaths['event:agent/unknown-error'], undefined, 'G5: explicit any callback must not generate event field probes')

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: g5Dir },
    })
    assert.equal(verified.status, 1, `${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stdout, /TS2345:/)
    assert.doesNotMatch(verified.stdout, /TS7006:/)
  } finally {
    rmSync(g5Dir, { recursive: true, force: true })
  }

  // Part 3: G3 — a completely unrelated non-plugin directory is refused like git
  // (Q1-2 unified admission: no @deepseek-ai/* dependency, no dsh/engines.dsh
  // manifest field, zero scanned coupling surfaces → exit 2 with a named error),
  // never a green 0/0 skip; --write must never materialize an empty coupling.json.
  // The standalone engine check on an in-memory empty contract stays clean (no
  // TS2307 noise) — the engine itself has no admission opinion.
  const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-g3-empty-'))
  try {
    mkdirSync(join(emptyDir, 'src'), { recursive: true })
    writeFileSync(join(emptyDir, 'package.json'), JSON.stringify({ name: 'mcp-only-plugin', version: '0.0.0' }))
    writeFileSync(join(emptyDir, 'src/index.ts'), 'export function run(): string { return "ok" }\n')

    const scanned = runScript(['--json'], emptyDir)
    assert.equal(scanned.status, 2, `a non-plugin directory must be refused, not scanned:\n${scanned.stdout}\n${scanned.stderr}`)
    assert.match(scanned.stderr, /not a DSH plugin package/)
    assert.equal(existsSync(join(emptyDir, 'coupling.json')), false, 'a refused scan never writes an empty coupling.json')
    const emptyCoupling = {
      packages: {},
      injectedServices: [] as unknown[],
      srcHooks: [] as unknown[],
      testHooks: [] as unknown[],
      ctxAccesses: {} as Record<string, unknown>,
      fieldPaths: {} as Record<string, unknown>,
      discriminants: {} as Record<string, unknown>,
    }

    // Both standalone engine contract check (no @deepseek-ai/cordis installed) and the refusal above must hold.
    const directRun = engine.checkContract({
      root: emptyDir,
      coupling: emptyCoupling,
      fieldSpecs: {},
      discriminantSpecs: {},
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    assert.deepEqual(directRun.outcome.unattributed, [])
    assert.equal(directRun.outcome.segments.length, 0)
    assert.doesNotMatch(directRun.generated.source, /@deepseek-ai\/cordis/)

    const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
    if (existsSync(repoCli)) {
      const cliVerified = spawnSync(process.execPath, [repoCli, 'verify', '--repo', emptyDir], {
        encoding: 'utf8',
        timeout: 60_000,
      })
      assert.equal(cliVerified.status, 2,
        `cli verify on a non-plugin directory must refuse (not a DSH plugin package):\n${cliVerified.stdout}\n${cliVerified.stderr}`)
      assert.match(`${cliVerified.stdout}\n${cliVerified.stderr}`, /not a DSH plugin package/)
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('H2: bare parameter discriminant on multi-param hook compiles clean without TS1003', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const engine = await loadEngine()
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-h2-bare-param-'))
  try {
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    mkdirSync(join(pluginDir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/cordis/index.d.ts'), `
export interface Events {
  'internal/get': (session: { id: string }, kind: 'tools' | 'prompts') => unknown
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  logger?: { info(msg: string): void }
}
`)
    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(pluginDir, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'

export function apply(ctx: Context): void {
  ctx.on('internal/get', (session, kind) => {
    void session.id
    if (kind === 'tools') return ['a']
    switch (kind) {
      case 'prompts':
        return ['b']
      default:
        return []
    }
  })
}
`)

    const scanned = runScript(['--write'], pluginDir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)

    const coupling = JSON.parse(readFileSync(join(pluginDir, 'coupling.json'), 'utf8')) as {
      srcHooks: unknown[]
      testHooks: unknown[]
      fieldPaths: Record<string, Record<string, { accesses: Array<{ site: string }> }>>
      discriminants: Record<string, Record<string, string[]>>
    }

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.doesNotMatch(verified.stdout, /TS1003/)
    assert.doesNotMatch(verified.stdout, /\(at unknown\)/)
    assert.match(verified.stdout, /probes compile clean/)

    const bareAccesses = coupling.fieldPaths['event:internal/get#1']?.['']?.accesses ?? []
    assert.ok(bareAccesses.length >= 2, 'H2: bare parameter discriminant must record source sites')
    assert.ok(bareAccesses.every(access => /^src\/plugin\.ts:\d+$/.test(access.site)))

    const specs = engine.probeSpecsFromCoupling(coupling)
    const run = engine.checkContract({
      root: pluginDir,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    assert.deepEqual(run.outcome.unprobed, [])
    assert.deepEqual(run.outcome.unattributed, [])
    const discSeg = run.outcome.segments.find(segment => segment.id === 'discriminant:event:internal/get#1::')
    assert.ok(discSeg !== undefined, 'discriminant seam segment must exist')
    assert.match(discSeg.title, /^\[auto\/discriminant\] event:internal\/get#1 :: kind ∈ \{prompts, tools\} \(at src\/plugin\.ts:\d+\)$/)
    assert.deepEqual(discSeg.problems, [])
    assert.ok(run.generated.source.includes('if (kind === "tools") { void kind }'))
    assert.ok(run.generated.source.includes('if (kind === "prompts") { void kind }'))
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
  }
})

test('H1-prime / H3-prime / H4-prime: L2b in-source declare module augmentation, signed vs unsigned borrows, anchored-to-borrowed regression, and L0 cast/widening routing to implicit suspects', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const engine = await loadEngine()
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-h134-arch-'))
  try {
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    mkdirSync(join(pluginDir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/dsh-demo/index.d.ts'), `
export interface Session {
  id: string
}
export type SessionEvent =
  | {
      type: 'call'
      data: {
        inserted: Array<{
          source: { kind: 'agent'; senderId: string } | { kind: 'user' }
        }>
      }
    }
  | { type: 'ping' }
`)
    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    writeFileSync(join(pluginDir, 'src/stepIdentity.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-demo'

interface LocalStepInfo {
  name: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent/pre-step'(session: Session, localStep: LocalStepInfo): void
  }
}

export const inject = ['signedSvc']

interface BorrowedSvc {
  run(): void
}

export function apply(ctx: Context): void {
  ctx.logger?.info('ok')
  ;(ctx as unknown as { signedSvc: BorrowedSvc }).signedSvc.run()
  ;(ctx as unknown as { unsignedSvc: BorrowedSvc }).unsignedSvc.run()
  ctx.on('agent/pre-step', (session, step) => {
    void session.id
    void step.name
  })
}

export function onSession(event: SessionEvent): void {
  const extra = (event as unknown as { privateField: string }).privateField
  void extra
  const eventType: string = event.type
  if (eventType === 'tool/ptc-dispatch') return
}
`)
    writeFileSync(join(pluginDir, 'tests/stepIdentity.spec.ts'), `
import type { Context } from '@deepseek-ai/cordis'

export function registerTestHook(ctx: Context): void {
  ctx.on('agent/pre-step', (_session, _step) => {})
}
`)

    // 1. Scan --write: verify H1' augmentations & H3' borrowed list in coupling.json.
    const scanned = runScript(['--write'], pluginDir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(pluginDir, 'coupling.json'), 'utf8')) as {
      srcHooks: unknown[]
      testHooks: unknown[]
      fieldPaths: Record<string, Record<string, unknown>>
      discriminants: Record<string, Record<string, string[]>>
      injectedServices: string[]
      borrowed?: string[]
      augmentations?: Record<string, Record<string, Record<string, { kind: string; params?: Array<{ name: string; type: string }> }>>>
    }
    const preStepAug = coupling.augmentations?.['@deepseek-ai/cordis']?.['Events']?.['agent/pre-step']
    assert.ok(preStepAug !== undefined, 'H1-prime: L2b in-source declare module augmentation must be serialized')
    assert.equal(preStepAug.kind, 'method')
    assert.match(preStepAug.params?.[0]?.type ?? '', /@deepseek-ai\/dsh-demo.*Session/)
    assert.equal(preStepAug.params?.[1]?.type, 'any', 'H1-prime: file-local type must sanitize to any')

    assert.deepEqual(coupling.borrowed, ['signedSvc', 'unsignedSvc'], 'H3-prime: unanchored ctx accesses (excluding anchored logger) must enter borrowed')

    // 2. Verify-coupling standalone against coupling.json: L2b compiles clean, signed vs unsigned borrows both reported, exit 0.
    const specs = engine.probeSpecsFromCoupling(coupling)
    const directRun = engine.checkContract({
      root: pluginDir,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    assert.match(directRun.generated.source, /declare module "@deepseek-ai\/cordis"/)
    const preStepHookSeg = directRun.outcome.segments.find(segment => segment.id === 'hook:src:agent/pre-step')
    assert.ok(preStepHookSeg !== undefined)
    assert.deepEqual(preStepHookSeg.problems, [], 'H1-prime: augmented hook must not fail TS2345')
    const preStepFieldSeg = directRun.outcome.segments.find(segment => segment.id.startsWith('field:event:agent/pre-step::id@'))
    assert.ok(preStepFieldSeg !== undefined)
    assert.deepEqual(preStepFieldSeg.problems, [], 'H1-prime: imported Session parameter field must still compile clean')

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stdout, /~ borrowed \(signed via inject\): @deepseek-ai\/cordis::signedSvc\.run/)
    assert.match(verified.stdout, /~ borrowed \(unsigned — add to inject, import provider, or exempt\): @deepseek-ai\/cordis::unsignedSvc\.run/)

    // 3. Verify H1-prime still type-checks upstream Session inside augmented event callback (removing Session.id breaks verify).
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/dsh-demo/index.d.ts'), `
export interface Session {
  renamedId: string
}
export type SessionEvent = { type: 'ping' }
`)
    const sessionBroken = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(sessionBroken.status, 1, `${sessionBroken.stdout}\n${sessionBroken.stderr}`)
    assert.match(sessionBroken.stdout, /TS2339:/)

    // 4. H3-prime anchored -> borrowed regression: restore dsh-demo, remove `logger` from Context without re-scanning coupling.json -> exit 1!
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/dsh-demo/index.d.ts'), `
export interface Session {
  id: string
}
export type SessionEvent =
  | { type: 'call'; data: { inserted: Array<{ source: { kind: 'agent'; senderId: string } | { kind: 'user' } }> } }
  | { type: 'ping' }
`)
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/cordis/index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a'; value: string } | { kind: 'b'; count: number }) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
}
`)
    const anchoredRegression = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(anchoredRegression.status, 1, `${anchoredRegression.stdout}\n${anchoredRegression.stderr}`)
    assert.match(anchoredRegression.stdout, /✖ \[anchored -> borrowed\] @deepseek-ai\/cordis::logger\.info/)

    // 5. H4-prime: cast & widened `: string` discriminant must fail scan --check --implicit when unacknowledged, and pass once acknowledged.
    writeMockUpstream(pluginDir, true)
    writeFileSync(join(pluginDir, 'node_modules/@deepseek-ai/dsh-demo/index.d.ts'), `
export interface Session {
  id: string
}
export type SessionEvent =
  | { type: 'call'; data: { inserted: Array<{ source: { kind: 'agent'; senderId: string } | { kind: 'user' } }> } }
  | { type: 'ping' }
`)
    // Re-write coupling.json cleanly first so only Port C implicit suspects are under test.
    assert.equal(runScript(['--write'], pluginDir).status, 0)
    const unackCheck = runScript(['--check', '--implicit'], pluginDir)
    assert.equal(unackCheck.status, 1, `${unackCheck.stdout}\n${unackCheck.stderr}`)
    assert.match(unackCheck.stdout + unackCheck.stderr, /unacknowledged implicit-contract suspect/)
    assert.match(unackCheck.stdout, /privateField/)
    assert.match(unackCheck.stdout, /tool\/ptc-dispatch/)

    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), `export const IMPLICIT_SEAMS = [
  {
    id: 'step-identity-casts',
    description: 'acknowledged L0 cast and widened discriminant',
    usedAt: 'src/stepIdentity.ts',
    auditSection: 'test',
    probe: 'covered by test',
    acknowledged: ['src/stepIdentity.ts'],
  },
]\n`)
    const ackCheck = runScript(['--check', '--implicit'], pluginDir)
    assert.equal(ackCheck.status, 0, `${ackCheck.stdout}\n${ackCheck.stderr}`)
    assert.match(ackCheck.stdout, /all implicit suspects acknowledged/)
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
  }
})

test('J2: multiline object type literals in in-source augmentations keep member separators and compile clean', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const engine = await loadEngine()
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-j2-literals-'))
  try {
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    mkdirSync(join(pluginDir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    // A second upstream package exporting a named type, so the fixture's object
    // literal also exercises the identifier rewrite inside structural members.
    const eventsDir = join(pluginDir, 'node_modules/@deepseek-ai/dsh-events')
    mkdirSync(eventsDir, { recursive: true })
    writeFileSync(join(eventsDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-events', version: '0.1.0', types: 'index.d.ts' }))
    writeFileSync(join(eventsDir, 'index.d.ts'), `
export type EffortLevel = 'low' | 'high'
export interface SelectionEventMap {
  'demo/ping': unknown
}
`)
    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    // Mirrors DSH-better-sidebar src/sidechat-routes.ts:104-108 and
    // dsh-ops src/prompt-injection/types.ts:47-53 — members separated only by
    // newlines, one member typed by an imported identifier, readonly modifiers.
    writeFileSync(join(pluginDir, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { EffortLevel } from '@deepseek-ai/dsh-events'

declare module '@deepseek-ai/dsh-events' {
  interface SelectionEventMap {
    'model/selection': {
      provider: string
      model: string
      reasoningEffort?: EffortLevel
    }
    'step-tail': {
      readonly kind: 'step-tail'
      readonly contributor: string
    }
  }
}

export function apply(ctx: Context): void {
  ctx.on('demo/event', payload => {
    const selection: { provider: string; model: string; reasoningEffort?: EffortLevel } = {
      provider: 'p',
      model: 'm',
      reasoningEffort: 'low',
    }
    void payload
    void selection
  })
}
`)

    // 1. Scan --write: the augmentation type must carry explicit '; ' member
    //    separators (the whitespace collapse used to erase them — J2).
    const scanned = runScript(['--write'], pluginDir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(pluginDir, 'coupling.json'), 'utf8')) as {
      augmentations?: Record<string, Record<string, Record<string, { kind: string; type?: string }>>>
    }
    const selectionType = coupling.augmentations?.['@deepseek-ai/dsh-events']?.['SelectionEventMap']?.['model/selection']?.type ?? ''
    assert.match(selectionType, /provider: string; model: string/, 'J2: members must be separated by "; "')
    assert.match(selectionType, /import\('@deepseek-ai\/dsh-events'\)\.EffortLevel/, 'J2: identifier rewrite must survive structural serialization')

    // 2. Direct engine run: no unattributed diagnostics (the TS1005 family lived here).
    const specs = engine.probeSpecsFromCoupling(coupling)
    const directRun = engine.checkContract({
      root: pluginDir,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    assert.deepEqual(directRun.outcome.unattributed, [], 'J2: probe with re-emitted literals must parse')
    assert.match(directRun.generated.source, /provider: string; model: string/)

    // 3. Standalone verify: exit 0 (both field-test repos regressed 0 -> 1 here).
    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
  }
})

test('borrowed guard expressions on anchored accesses classify as borrowed, not anchored->borrowed regressions', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const pluginDir = mkdtempSync(join(tmpdir(), 'dsh-borrowed-guard-'))
  try {
    mkdirSync(join(pluginDir, 'src'), { recursive: true })
    mkdirSync(join(pluginDir, 'tests/contracts'), { recursive: true })
    writeMockUpstream(pluginDir, true)
    writeFileSync(join(pluginDir, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    // Mirrors dsh-log-enhance src/index.ts:84-98 — a runtime-injected service
    // reached through a cast, a throw-guard on it, then an ANCHORED access
    // that flow analysis proves conditional on the guard. The probe replays
    // the guard verbatim, so its TS2339 names the borrowed property while
    // the failing segment belongs to the anchored surface.
    writeFileSync(join(pluginDir, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'

export function apply(ctx: Context): void {
  const manager = (ctx as Context & {
    mcpLike?: { register(name: string): () => void }
  }).mcpLike
  if (manager === undefined) throw new Error('mcpLike service is not available in this host')
  const dispose = manager.register('x')
  ctx.on('demo/event', payload => {
    void payload
    void dispose
  })
  ctx.logger?.info('mounted')
}
`)

    const scanned = runScript(['--write'], pluginDir)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(pluginDir, 'coupling.json'), 'utf8')) as {
      borrowed?: string[]
      fieldPaths: Record<string, Record<string, { accesses: Array<{ site: string; guards: Array<{ expr: string; kind: string }> }> }>>
    }
    assert.ok(coupling.borrowed?.includes('mcpLike'), 'cast-reached runtime service must enter borrowed')
    const loggerInfo = coupling.fieldPaths['@deepseek-ai/cordis']?.['logger.info']
    assert.ok(loggerInfo !== undefined, 'guarded anchored access must stay a field path')
    assert.ok(loggerInfo.accesses.some(access => access.guards.some(guard => guard.expr === 'ctx.mcpLike' && guard.kind === 'definedUndefined')),
      'flow guard over the borrowed service must be recorded on the anchored access')

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginDir },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.doesNotMatch(verified.stdout, /anchored -> borrowed/, 'a borrowed guard must not read as an anchored surface regression')
    assert.match(verified.stdout, /~ borrowed \(unsigned — add to inject, import provider, or exempt\): @deepseek-ai\/cordis::logger\.info/)

    // Engine suite path: the guarded segment must carry the borrowed marker so
    // runContractSuite's per-segment tests and the mount precondition tolerate
    // it (L3 registered borrows are never adjudicated anywhere).
    const engine = await loadEngine()
    const specs = engine.probeSpecsFromCoupling(coupling)
    const directRun = engine.checkContract({
      root: pluginDir,
      coupling,
      fieldSpecs: specs.fieldSpecs,
      discriminantSpecs: specs.discriminantSpecs,
      unverifiable: {},
      implicitFragments: {},
      implicitSeams: [],
      implicitRuns: {},
    })
    const guardedSegment = directRun.outcome.segments.find(segment => segment.id.startsWith('field:@deepseek-ai/cordis::logger.info'))
    assert.ok(guardedSegment !== undefined)
    assert.deepEqual(guardedSegment.borrowed, ['mcpLike'], 'engine must mark guard-borrowed segments, not fail them')
    const anchoredRed = directRun.outcome.segments.find(segment => segment.id.startsWith('field:@deepseek-ai/cordis::mcpLike'))
    assert.ok(anchoredRed !== undefined)
    assert.deepEqual(anchoredRed.borrowed, ['mcpLike'], 'the cast-reached surface itself must also be borrowed-marked')
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
  }
})

test('workspace hoisting: node_modules at the monorepo root still anchors services and verifies (repo root = packages/<pkg>)', () => {
  const SCAN_SCRIPT = fileURLToPath(new URL('../../scripts/analyze-dsh-coupling.mjs', import.meta.url))
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-hoist-'))
  try {
    // npm-workspaces shape: the train is hoisted to the monorepo root; the
    // plugin package has NO node_modules of its own (repro: dsh-editor-socket
    // packages/socket after the monorepo refactor — verify skipped with
    // "no @deepseek-ai/* packages installed" although the root had them all).
    writeFileSync(join(monorepo, 'package.json'), JSON.stringify({
      name: 'fixture-monorepo', version: '0.0.0', private: true, workspaces: ['packages/*'],
    }))
    const cordisDir = join(monorepo, 'node_modules/@deepseek-ai/cordis')
    const demoDir = join(monorepo, 'node_modules/@deepseek-ai/dsh-demo')
    mkdirSync(cordisDir, { recursive: true })
    mkdirSync(demoDir, { recursive: true })
    writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
    writeFileSync(join(cordisDir, 'index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a' }) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  logger: { info(msg: string): void }
}
`)
    writeFileSync(join(demoDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }))
    writeFileSync(join(demoDir, 'index.d.ts'), 'export type SessionEvent = { data: { id: string } }\n')

    const pluginRoot = join(monorepo, 'packages/plugin')
    mkdirSync(join(pluginRoot, 'src'), { recursive: true })
    writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '0.0.0', type: 'module' }))
    writeFileSync(join(pluginRoot, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-demo'

export function apply(app: Context): void {
  app.logger.info('boot')
  app.on('demo/event', (ev) => { void ev.kind })
}

export function handleEvent(evt: SessionEvent): void {
  void evt.data.id
}
`)
    assert.ok(!existsSync(join(pluginRoot, 'node_modules')), 'fixture premise: the package has no local node_modules')

    const scanned = spawnSync(process.execPath, [SCAN_SCRIPT, '--write'], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginRoot },
    })
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(pluginRoot, 'coupling.json'), 'utf8')) as {
      fieldPaths: Record<string, unknown>
      borrowed?: string[]
    }
    assert.ok(coupling.fieldPaths['@deepseek-ai/dsh-demo'] !== undefined,
      'field paths against the hoisted train must be recorded')
    assert.deepEqual(coupling.borrowed ?? [], [],
      'the anchored Context service (declared by the hoisted cordis) must not read as borrowed')

    const verified = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, DSH_SEAM_ROOT: pluginRoot },
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.doesNotMatch(verified.stdout, /skipped: no @deepseek-ai/,
      'a hoisted train must not trip the skip gate')
    assert.match(verified.stdout, /[1-9][0-9]*\/[1-9][0-9]* probes compile clean/,
      'probes must actually compile against the hoisted train')
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})

test('cli --recursive: transparent workspace discovery, per-package gates, aggregated exit code (decision 15)', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(repoCli)) return

  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-recursive-'))
  try {
    // monorepo root: workspaces declaration + hoisted train (npm workspaces layout)
    writeFileSync(join(monorepo, 'package.json'), JSON.stringify({
      name: 'fixture-monorepo', version: '0.0.0', private: true, workspaces: ['packages/*'],
    }))
    const cordisDir = join(monorepo, 'node_modules/@deepseek-ai/cordis')
    const demoDir = join(monorepo, 'node_modules/@deepseek-ai/dsh-demo')
    mkdirSync(cordisDir, { recursive: true })
    mkdirSync(demoDir, { recursive: true })
    writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
    writeFileSync(join(cordisDir, 'index.d.ts'), `
export interface Events {
  'demo/event': (payload: { kind: 'a' }) => void
}
export class Context {
  on<K extends keyof Events>(event: K, callback: Events[K]): void
  logger: { info(msg: string): void }
}
`)
    writeFileSync(join(demoDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }))
    writeFileSync(join(demoDir, 'index.d.ts'), 'export type SessionEvent = { data: { id: string } }\n')

    const writePackage = (name: string, dshDeps: number, source?: string): string => {
      const dir = join(monorepo, 'packages', name)
      mkdirSync(join(dir, 'src'), { recursive: true })
      const dependencies = dshDeps > 0
        ? { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-demo': '0.1.0' }
        : { react: '18.3.1' }
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `fixture-${name}`, version: '0.0.0', type: 'module', dependencies }))
      if (source !== undefined) writeFileSync(join(dir, 'src/plugin.ts'), source)
      return dir
    }
    const alpha = writePackage('alpha', 2, `
import type { Context } from '@deepseek-ai/cordis'
export function apply(app: Context): void {
  app.logger.info('boot')
}
`)
    const beta = writePackage('beta', 2, `
import type { SessionEvent } from '@deepseek-ai/dsh-demo'
export function handleEvent(evt: SessionEvent): void {
  void evt.data.id
}
`)
    writePackage('gamma', 0) // 非 DSH 插件包：出现在发现表里但永不执行

    // 1) 默认（无 --recursive）：根零耦合 → 透明引导（0 目标空跑 = 未能完成
    //    验证，exit 2，绝不冒充绿色），不代替执行
    const guided = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo], {
      encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(guided.status, 2, `${guided.stdout}\n${guided.stderr}`)
    assert.match(guided.stdout, /NOTE: this root declares no @deepseek-ai\/\* dependency, but 2 workspace package\(s\) do:/)
    assert.match(guided.stdout, /- packages[\\/]alpha \(2 @deepseek-ai dep\(s\)\)/)
    assert.ok(!existsSync(join(alpha, 'coupling.json')), 'guidance must not execute or write anything')

    // 2) --recursive verify（免落盘路径）：发现表 + 逐包绿 + gamma 跳过 + 聚合行
    const verified = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo, '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.match(verified.stdout, /packages[\\/]alpha\s+2 @deepseek-ai dep\(s\) -> scan\/verify/)
    assert.match(verified.stdout, /packages[\\/]gamma\s+skip \(no @deepseek-ai\/\* dependency/)
    assert.match(verified.stdout, /==> verify packages[\\/]alpha/)
    assert.match(verified.stdout, /==> verify packages[\\/]beta/)
    assert.doesNotMatch(verified.stdout, /==> verify packages[\\/]gamma/)
    assert.match(verified.stdout, /recursive verify: 2 plugin package\(s\), green/)

    // 3) --recursive scan --write：coupling.json 只落进插件包，根目录不落盘
    const written = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--write', '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    assert.ok(existsSync(join(alpha, 'coupling.json')), 'alpha gets a committed contract')
    assert.ok(existsSync(join(beta, 'coupling.json')), 'beta gets a committed contract')
    assert.ok(!existsSync(join(monorepo, 'packages/gamma/coupling.json')), 'non-plugin packages stay untouched')
    assert.ok(!existsSync(join(monorepo, 'coupling.json')), 'the workspace root stays untouched')

    // 4) beta 契约漂移 → --recursive --check 聚合判红（alpha 仍绿，退出码 1）
    const betaCouplingPath = join(beta, 'coupling.json')
    const betaCoupling = JSON.parse(readFileSync(betaCouplingPath, 'utf8')) as {
      fieldPaths: Record<string, unknown>
    }
    delete betaCoupling.fieldPaths['@deepseek-ai/dsh-demo']
    writeFileSync(betaCouplingPath, JSON.stringify(betaCoupling))
    const drifted = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--check', '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(drifted.status, 1, 'one drifted package must fail the aggregated gate')
    assert.match(drifted.stdout, /recursive scan: 2 plugin package\(s\), RED/)

    // 5) 重新 --write 复原 → 聚合绿
    const healed = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--write', '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(healed.status, 0, `${healed.stdout}\n${healed.stderr}`)
    const rechecked = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--check', '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(rechecked.status, 0, `${rechecked.stdout}\n${rechecked.stderr}`)

    // 6) 已提交契约的 --recursive verify：逐包读包内 coupling.json（标签为包相对路径）
    const committed = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo, '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(committed.status, 0, `${committed.stdout}\n${committed.stderr}`)
    assert.match(committed.stdout, /packages[\\/]alpha: [1-9][0-9]*\/[1-9][0-9]* probes compile clean/)
    assert.match(committed.stdout, /packages[\\/]beta: [1-9][0-9]*\/[1-9][0-9]* probes compile clean/)
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})

// --- coupling.json 溯源元数据（design.md 决策 8） -----------------------------------

/** Minimal contract that verifies green against writeMockUpstream(root, true). */
function minimalContract(): Record<string, unknown> {
  return {
    packages: {
      '@deepseek-ai/cordis': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/a.ts'], value: [] } } },
      '@deepseek-ai/dsh-demo': { declaredIn: ['devDependencies'], roots: { src: { type: ['src/a.ts'], value: [] } } },
    },
    injectedServices: [],
    srcHooks: [],
    testHooks: [],
    ctxAccesses: {},
    fieldPaths: {
      '@deepseek-ai/dsh-demo': {
        'data.inserted': {
          rootType: 'SessionEvent',
          accesses: [{
            site: 'src/a.ts:10',
            guards: [{ expr: 'event.type', kind: 'eq', literal: 'call' }],
          }],
        },
      },
    },
    discriminants: {},
  }
}

test('--write stamps schemaVersion, generator, and generatedAt; the --check drift gate ignores metadata keys (decision 8)', () => {
  const root = fixtureRoot('')
  try {
    const written = runScript(['--write'], root)
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    const stamped = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as {
      schemaVersion?: number
      generator?: { dshSeam?: string; typescript?: string }
      generatedAt?: string
    }
    assert.equal(stamped.schemaVersion, 1)
    assert.equal(typeof stamped.generator?.dshSeam, 'string')
    assert.ok((stamped.generator?.dshSeam ?? '').length > 0, 'dshSeam provenance must be a non-empty string')
    assert.equal(typeof stamped.generator?.typescript, 'string')
    assert.match(stamped.generatedAt ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)

    // A fresh generatedAt on every scan must never read as contract drift.
    const check = runScript(['--check'], root)
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)
    assert.match(check.stdout, /coupling inventory matches coupling\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--write is idempotent: a second run over an unchanged inventory rewrites nothing', () => {
  const root = fixtureRoot('')
  try {
    assert.equal(runScript(['--write'], root).status, 0)
    const first = readFileSync(join(root, 'coupling.json'), 'utf8')
    const second = runScript(['--write'], root)
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
    assert.equal(readFileSync(join(root, 'coupling.json'), 'utf8'), first)
    assert.match(second.stdout, /unchanged/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 决策 20：漂移门禁语义比较（只排对象键，数组保序） --------------------

/** 深度翻转对象键序（模拟手工格式化 / Prettier 重排）；数组保持原序——
 *  数组语义有序，翻它就是改变内容。 */
function flipObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(flipObjectKeys)
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).reverse()) out[key] = flipObjectKeys(source[key])
    return out
  }
  return value
}

/** 带真实类型锚定的 fixture：mock 上游 + L1 显式 import，保证 coupling.json
 *  的内容 section（packages / hooks / fieldPaths 等）非空，键序重排才有面。 */
function writeSemanticDriftFixture(root: string): void {
  writeMockUpstream(root, true)
  writeFileSync(join(root, 'src/index.ts'),
    "import type { Context } from '@deepseek-ai/cordis'\n"
    + 'export function setup(ctx: Context): void {\n'
    + '  ctx.on("demo/event", (payload) => {\n'
    + '    if (payload.kind === "a") { const value: string = payload.value; void value }\n'
    + '  })\n'
    + '}\n')
}

test('the --check drift gate is semantic: reordered object keys are not drift (decision 20)', () => {
  const root = fixtureRoot('')
  try {
    writeSemanticDriftFixture(root)
    assert.equal(runScript(['--write'], root).status, 0)
    const reformatted = `${JSON.stringify(flipObjectKeys(JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8'))), null, 2)}\n`
    writeFileSync(join(root, 'coupling.json'), reformatted)
    const check = runScript(['--check'], root)
    assert.equal(check.status, 0,
      `key order carries no source information — a reformatted coupling.json must not read as drift (decision 20):\n${check.stdout}\n${check.stderr}`)
    assert.match(check.stdout, /coupling inventory matches coupling\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the semantic drift gate still catches real content changes under reordered keys (decision 20)', () => {
  const root = fixtureRoot('')
  try {
    writeSemanticDriftFixture(root)
    assert.equal(runScript(['--write'], root).status, 0)
    const mutated = flipObjectKeys(JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8'))) as Record<string, unknown>
    assert.ok(mutated.packages !== null && typeof mutated.packages === 'object'
      && Object.keys(mutated.packages as Record<string, unknown>).length > 0,
      'fixture must produce a non-empty packages section for the mutation to land in a content section')
    ;(mutated.packages as Record<string, unknown>)['@deepseek-ai/zz-sentinel-drift'] = {}
    writeFileSync(join(root, 'coupling.json'), `${JSON.stringify(mutated, null, 2)}\n`)
    const check = runScript(['--check'], root)
    assert.equal(check.status, 1, 'real content drift must stay red under semantic comparison')
    assert.match(check.stderr, /漂移|drift/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--write re-normalizes a semantically equal but reformatted coupling.json (decision 20)', () => {
  const root = fixtureRoot('')
  try {
    writeSemanticDriftFixture(root)
    assert.equal(runScript(['--write'], root).status, 0)
    const canonical = readFileSync(join(root, 'coupling.json'), 'utf8')
    const reformatted = `${JSON.stringify(flipObjectKeys(JSON.parse(canonical)), null, 2)}\n`
    writeFileSync(join(root, 'coupling.json'), reformatted)
    const rewrote = runScript(['--write'], root)
    assert.equal(rewrote.status, 0, `${rewrote.stdout}\n${rewrote.stderr}`)
    assert.notEqual(readFileSync(join(root, 'coupling.json'), 'utf8'), reformatted,
      'the idempotent-write comparison stays byte-level, so a reformatted file is rewritten to the tool-standard shape')
    const again = runScript(['--write'], root)
    assert.match(again.stdout, /unchanged/i, 'after re-normalization the write is idempotent again')
    assert.equal(runScript(['--check'], root).status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify refuses a coupling.json stamped with an unknown schema version', async () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'dsh-schema-unknown-'))
  try {
    writeMockUpstream(root, true)
    const couplingPath = join(root, 'coupling.json')
    writeFileSync(couplingPath, JSON.stringify({ schemaVersion: 99, ...minimalContract() }))
    const fail = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(fail.status, 2, 'an unknown schema version is an unsupported input (precondition failure, exit 2), not a red verdict')
    assert.match(fail.stdout + fail.stderr, /schema version/i)

    // The Level 2 suite path (engine.loadCoupling) enforces the same gate.
    const engine = await loadEngine()
    assert.throws(() => engine.loadCoupling(root), /schema version/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a legacy coupling.json without schemaVersion still verifies (back-compat, notice only)', () => {
  const VERIFY_SCRIPT = fileURLToPath(new URL('../../scripts/verify-coupling.mjs', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'dsh-schema-legacy-'))
  try {
    writeMockUpstream(root, true)
    const couplingPath = join(root, 'coupling.json')
    writeFileSync(couplingPath, JSON.stringify(minimalContract()))
    const pass = spawnSync(process.execPath, [VERIFY_SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(pass.status, 0, `${pass.stdout}\n${pass.stderr}`)
    assert.match(pass.stdout, /probes compile clean/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pnpm-workspace.yaml is a first-class discovery source for --recursive (decision 15)', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(repoCli)) return

  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-pnpm-rec-'))
  try {
    // pnpm-only monorepo：package.json 无 workspaces 声明，全靠 pnpm-workspace.yaml
    writeFileSync(join(monorepo, 'package.json'), JSON.stringify({
      name: 'fixture-pnpm-monorepo', version: '0.0.0', private: true,
    }))
    writeFileSync(join(monorepo, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    const cordisDir = join(monorepo, 'node_modules/@deepseek-ai/cordis')
    mkdirSync(cordisDir, { recursive: true })
    writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
    writeFileSync(join(cordisDir, 'index.d.ts'), `
export class Context {
  logger: { info(msg: string): void }
}
`)
    const alpha = join(monorepo, 'packages/alpha')
    mkdirSync(join(alpha, 'src'), { recursive: true })
    writeFileSync(join(alpha, 'package.json'), JSON.stringify({
      name: 'fixture-alpha', version: '0.0.0', type: 'module',
      dependencies: { '@deepseek-ai/cordis': '4.1.0' },
    }))
    writeFileSync(join(alpha, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
export function apply(app: Context): void {
  app.logger.info('boot')
}
`)

    // 1) --write --recursive：yaml 里的 packages/* 必须被发现并真正写入子包契约
    const written = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--write', '--recursive'], {
      encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    assert.match(written.stdout, /packages[\\/]alpha\s+1 @deepseek-ai dep\(s\) -> scan\/verify/,
      'the yaml-declared package must appear in the discovery table')
    assert.match(written.stdout, /recursive scan: 1 plugin package\(s\), green/)
    assert.ok(existsSync(join(alpha, 'coupling.json')), 'the sub-package contract must actually be written')

    // 2) verify --recursive：子包探针真实编译，而不是空洞的 no workspace packages found
    const verified = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo, '--recursive'], {
      encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
    assert.ok(!/no workspace packages found/.test(verified.stdout),
      'a pnpm-only monorepo must not read as an empty workspace')
    assert.match(verified.stdout, /packages[\\/]alpha.*[1-9][0-9]*\/[1-9][0-9]* probes compile clean/)

    // 3) 无 --recursive 时同样给出透明引导（0 目标空跑 → exit 2）
    const guided = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo], {
      encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(guided.status, 2, `${guided.stdout}\n${guided.stderr}`)
    assert.match(guided.stdout, /NOTE: this root declares no @deepseek-ai\/\* dependency, but 1 workspace package\(s\) do:/)
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})

test('a root-only pnpm workspace (packages: [.]) probes the root as its single plugin package', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(repoCli)) return

  const single = mkdtempSync(join(tmpdir(), 'dsh-pnpm-root-'))
  try {
    writeFileSync(join(single, 'package.json'), JSON.stringify({
      name: 'fixture-pnpm-single', version: '0.0.0', type: 'module',
      dependencies: { '@deepseek-ai/cordis': '4.1.0' },
    }))
    // pnpm 常见的反爬升写法：把根自身声明为唯一 workspace 成员
    writeFileSync(join(single, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    const cordisDir = join(single, 'node_modules/@deepseek-ai/cordis')
    mkdirSync(cordisDir, { recursive: true })
    writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
    writeFileSync(join(cordisDir, 'index.d.ts'), 'export class Context { logger: { info(msg: string): void } }\n')
    mkdirSync(join(single, 'src'), { recursive: true })
    writeFileSync(join(single, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
export function apply(app: Context): void {
  app.logger.info('boot')
}
`)

    const written = spawnSync(process.execPath, [repoCli, 'scan', '--root', single, '--write', '--recursive'], {
      encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(written.status, 0, `${written.stdout}\n${written.stderr}`)
    assert.match(written.stdout, /recursive scan: 1 plugin package\(s\), green/,
      'the root itself must be probed via its `.` membership')
    assert.ok(existsSync(join(single, 'coupling.json')))
  } finally {
    rmSync(single, { recursive: true, force: true })
  }
})

test('verify --recursive --upstream: the discovery table precedes any network step; an empty discovery is an explicit exit-2 halt', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(repoCli)) return

  // 场景 1（todo §6.3）：--upstream 的装配耗时在网络（npm pack）。发现表是
  // 用户判断「到底发现了哪些包」的唯一依据，迟于网络步骤打印等于没有——
  // 唯一候选包只声明 cordis（isPlugin 判定成立），闭包却无任何 DSH 系列包，
  // 装配必在触网前的闭包步显式失败；此时表必须已经在 stdout 上。
  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-upstream-disc-'))
  try {
    writeFileSync(join(monorepo, 'package.json'), JSON.stringify({
      name: 'fixture-mono', version: '0.0.0', private: true, workspaces: ['packages/*'],
    }))
    const cordisDir = join(monorepo, 'node_modules/@deepseek-ai/cordis')
    mkdirSync(cordisDir, { recursive: true })
    writeFileSync(join(cordisDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', types: 'index.d.ts' }))
    writeFileSync(join(cordisDir, 'index.d.ts'), 'export class Context { logger: { info(msg: string): void } }\n')
    const alpha = join(monorepo, 'packages/alpha')
    mkdirSync(join(alpha, 'src'), { recursive: true })
    writeFileSync(join(alpha, 'package.json'), JSON.stringify({
      name: 'fixture-alpha', version: '0.0.0', type: 'module', dependencies: { '@deepseek-ai/cordis': '4.1.0' },
    }))
    writeFileSync(join(alpha, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/cordis'
export function apply(app: Context): void {
  app.logger.info('boot')
}
`)
    const verified = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo, '--recursive', '--upstream', '1.0.0'], {
      encoding: 'utf8', timeout: 60_000,
    })
    const out = `${verified.stdout}\n${verified.stderr}`
    assert.match(verified.stdout, /packages[\\/]alpha\s+1 @deepseek-ai dep\(s\) -> scan\/verify/,
      'the discovery table must print before any upstream (network) step can fail')
    assert.match(out, /no @deepseek-ai\/dsh/, 'the closure failure still names the empty package set')
    assert.equal(verified.status, 2, 'an assembly halt outside the problem scope is exit 2, not a red verdict')

    // 场景 2：workspaces 声明存在但零候选包——空跑绝不冒充绿色
    // （三态退出码：0 目标 = 未能完成验证 → 2）。
    const empty = mkdtempSync(join(tmpdir(), 'dsh-upstream-empty-'))
    try {
      writeFileSync(join(empty, 'package.json'), JSON.stringify({
        name: 'fixture-empty', version: '0.0.0', private: true, workspaces: ['packages/*'],
      }))
      const emptyRun = spawnSync(process.execPath, [repoCli, 'verify', '--repo', empty, '--recursive', '--upstream', '1.0.0'], {
        encoding: 'utf8', timeout: 60_000,
      })
      const emptyOut = `${emptyRun.stdout}\n${emptyRun.stderr}`
      assert.match(emptyRun.stdout, /no workspace packages found/,
        'the transparent empty-discovery table still prints before halting')
      assert.equal(emptyRun.status, 2, `0 plugin packages under --recursive is an explicit empty-run halt, got exit ${emptyRun.status}:\n${emptyOut}`)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})

test('a package declared only in optionalDependencies is recorded as declared there (manifest dependency fields are four)', () => {
  // todo §6.4：analyze 的 MANIFEST_FIELDS 漏 optionalDependencies——optional
  // 声明的包在 coupling.json 里 declaredIn 为空数组，读起来像「源码引用了
  // 未声明的包」，与依赖节真相（四个）不符。
  const root = mkdtempSync(join(tmpdir(), 'dsh-optional-decl-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fx-optional-decl', private: true, type: 'module',
      optionalDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
    }, null, 2)}\n`)
    const fooDir = join(root, 'node_modules/@deepseek-ai/dsh-foo')
    mkdirSync(fooDir, { recursive: true })
    writeFileSync(join(fooDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-foo', version: '2.0.0', types: 'index.d.ts' }))
    writeFileSync(join(fooDir, 'index.d.ts'), 'export interface AgentHandle { id: string }\n')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/index.ts'),
      "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
      + 'export function render(handle: AgentHandle): string { return handle.id }\n')
    const scanned = runScript(['--write'], root)
    assert.equal(scanned.status, 0, `${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as {
      packages: Record<string, { declaredIn: string[] }>
    }
    assert.deepEqual(coupling.packages['@deepseek-ai/dsh-foo']?.declaredIn, ['optionalDependencies'],
      'optional-only declarations must be recorded in declaredIn, not read as undeclared')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- D6 取舍②形态 1：原生类型断言判别（`(event.type as string) === 'private/a'`） ----
//
// 判别字段读经括号化 as 断言降到原生类型（string 等）后，此前既不进
// discriminants（宽化面上无强类型探针——那会伪造通过）也不进 implicitSuspects
// （isWidenedCastRead 排除了原始形态断言）——0 suspect、0 discriminant、
// 0 fieldPath，--check 静默通过，判别契约断裂只能靠线上事故发现。

test('native-type assertion discriminants land in the suspect list, never as typed probes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-native-cast-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fx-native-cast', private: true, type: 'module',
      devDependencies: { '@deepseek-ai/dsh-demo': '0.1.0' },
    }, null, 2)}\n`)
    const demoDir = join(root, 'node_modules/@deepseek-ai/dsh-demo')
    mkdirSync(demoDir, { recursive: true })
    writeFileSync(join(demoDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }))
    writeFileSync(join(demoDir, 'index.d.ts'), `
export class Context {
  on(event: 'demo/event', callback: (payload: unknown) => void): void
}
`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/dsh-demo'

export function apply(ctx: Context): void {
  ctx.on('demo/event', (event) => {
    if ((event.type as string) === 'private/a') { void 1 }
    if ((event.type as string) !== 'private/b') { void 2 }
    if ((event.type as string) == 'private/c') { void 3 }
    if ((event.type as string) != 'private/e') { void 5 }
    switch (event.type as string) {
      case 'private/d': void 4
    }
  })
}
`)
    // 强类型判别/字段探针禁入：宽化读不合成 typed probes。
    const scanned = runScript(['--json'], root)
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(scanned.stdout) as {
      discriminants: Record<string, Record<string, unknown>>
      fieldPaths: Record<string, Record<string, unknown>>
    }
    assert.deepEqual(coupling.discriminants, {},
      'native-cast discriminant reads must not synthesize typed discriminant probes')
    assert.ok(coupling.fieldPaths['@deepseek-ai/dsh-demo']?.['type'] === undefined,
      'native-cast discriminant reads must not synthesize typed field probes')

    // 登记面（Level 2，空清单）：四种相等运算符与 switch case 全部具名列出并判红。
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    assert.equal(runScript(['--write'], root).status, 0, 'fixture must scan cleanly first')
    const checked = runScript(['--check', '--implicit'], root)
    const output = `${checked.stdout}\n${checked.stderr}`
    assert.equal(checked.status, 1, `unacknowledged native-cast suspects must fail --check --implicit:\n${output}`)
    assert.match(output, /unacknowledged implicit-contract suspect/)
    for (const literal of ['private/a', 'private/b', 'private/c', 'private/d', 'private/e']) {
      assert.match(output, new RegExp(`as string.*===.*'${literal}'|'${literal}'`),
        `the native-cast comparison against '${literal}' must be named`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- D7：三态退出码收敛（analyze-dsh-coupling.mjs） ----
//
// 问题空间外的 halt（用法错误 / 契约文件缺失·损坏·schema 不支持 / 清单
// 损坏 / 编译器环境失守）一律 exit 2；exit 1 只保留给「契约合法可读、
// 与当前源码比对判红」的问题空间内裁决。

test('usage errors exit 2: unknown arguments and mutually exclusive modes', () => {
  const root = fixtureRoot(EMPTY_REGISTRY)
  try {
    const unknown = runScript(['--frobnicate'], root)
    assert.equal(unknown.status, 2, 'an unknown argument is a usage error, not a verdict')
    assert.match(unknown.stderr, /unknown argument/)
    const modes = runScript(['--write', '--json'], root)
    assert.equal(modes.status, 2, 'mutually exclusive modes are a usage error')
    assert.match(modes.stderr, /mutually exclusive/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--check exits 2 when coupling.json is missing, corrupt, not a contract object, or an unsupported schema', () => {
  const root = fixtureRoot('')
  try {
    const missing = runScript(['--check'], root)
    assert.equal(missing.status, 2, 'a missing contract is a precondition failure, not a red verdict')
    assert.match(missing.stderr, /coupling\.json/)

    writeFileSync(join(root, 'coupling.json'), '{ not json')
    const corrupt = runScript(['--check'], root)
    assert.equal(corrupt.status, 2, 'a corrupt contract must not be parsed into a verdict')
    assert.match(corrupt.stderr, /coupling\.json/)

    for (const [label, content] of [
      ['null', 'null'],
      ['an array', '[]'],
      ['a scalar', '"nope"'],
      ['missing fieldPaths', '{"schemaVersion": 1}'],
    ] as const) {
      writeFileSync(join(root, 'coupling.json'), content)
      const invalid = runScript(['--check'], root)
      assert.equal(invalid.status, 2, `coupling.json being ${label} is a precondition failure (exit 2)`)
      assert.match(invalid.stderr, /coupling\.json/)
    }

    writeFileSync(join(root, 'coupling.json'), JSON.stringify({
      schemaVersion: 99,
      packages: {}, fieldPaths: {}, discriminants: {},
      srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
    }))
    const unsupported = runScript(['--check'], root)
    assert.equal(unsupported.status, 2, 'an unsupported schema version halts before any comparison')
    assert.match(unsupported.stderr, /schema/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--write refuses to overwrite corrupt, non-contract, or schema-mismatched coupling.json (exit 2, nothing written)', () => {
  const root = fixtureRoot('')
  try {
    const refusals = [
      ['corrupt JSON', '{ not json'],
      ['an array', '[]'],
      ['null', 'null'],
      ['a number', '42'],
    ] as const
    for (const [label, content] of refusals) {
      writeFileSync(join(root, 'coupling.json'), content)
      const refused = runScript(['--write'], root)
      assert.equal(refused.status, 2, `--write over an existing coupling.json that is ${label} must refuse (exit 2)`)
      assert.match(refused.stderr, /refus|coupling\.json/i)
      assert.equal(readFileSync(join(root, 'coupling.json'), 'utf8'), content,
        `the refusal must leave the ${label} file byte-identical`)
    }

    // P1-2 / B10 对称拒绝：磁盘上的高版本 schemaVersion: 99 可能是更新工具
    //（或未来 dsh-seam）的产物——本工具不能读懂它，更不能覆写它。
    writeFileSync(join(root, 'coupling.json'), JSON.stringify({
      schemaVersion: 99,
      packages: {}, fieldPaths: {}, discriminants: {},
      srcHooks: [], testHooks: [], ctxAccesses: {}, injectedServices: [],
    }))
    const mismatched = runScript(['--write'], root)
    assert.equal(mismatched.status, 2, 'a numeric foreign schemaVersion must not be silently restamped')
    assert.match(mismatched.stderr, /schema/)
    assert.match(readFileSync(join(root, 'coupling.json'), 'utf8'), /"schemaVersion":\s*99/,
      'the refused overwrite must leave the foreign-version file byte-identical')

    // 对照组：无 schemaVersion 的 legacy 文件照旧补戳（既有语义不回退）。
    rmSync(join(root, 'coupling.json'))
    const first = runScript(['--write'], root)
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
    const stamped = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as { schemaVersion?: number }
    assert.equal(stamped.schemaVersion, 1, 'a fresh write records the supported schema version')
    writeFileSync(join(root, 'coupling.json'), JSON.stringify({ ...stamped, schemaVersion: undefined }))
    const legacy = runScript(['--write'], root)
    assert.equal(legacy.status, 0, `a legacy (unstamped) contract must be restamped, not refused:\n${legacy.stdout}\n${legacy.stderr}`)
    const restamped = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as { schemaVersion?: number }
    assert.equal(restamped.schemaVersion, 1, 'the restamp records the supported schema version')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing or corrupt package.json exits 2 instead of silently degrading to {}', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-guard-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/index.ts'), 'export const x = 1\n')
    const missing = runScript(['--json'], root)
    assert.equal(missing.status, 2, 'a missing manifest is a precondition failure, not an empty scan')
    assert.match(missing.stderr, /package\.json/)

    writeFileSync(join(root, 'package.json'), '{ broken')
    const corrupt = runScript(['--json'], root)
    assert.equal(corrupt.status, 2, 'a corrupt manifest must not surface as a raw SyntaxError crash')
    assert.match(corrupt.stderr, /package\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an unresolvable typescript exits 2 naming the resolution failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-no-typescript-'))
  let isolated: string | undefined
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx-no-ts', private: true, type: 'module' }))
    writeFileSync(join(root, 'src/index.ts'), 'export const x = 1\n')
    // 复制脚本到与任何 node_modules 完全隔离的目录：三个解析锚点
    //（脚本位置 / 仓库根 / cwd）全部落空 → 显式 exit 2 而非裸栈崩溃。
    isolated = mkdtempSync(join(tmpdir(), 'dsh-no-typescript-script-'))
    copyFileSync(SCRIPT, join(isolated, 'analyze-dsh-coupling.mjs'))
    const env = { ...process.env, DSH_SEAM_ROOT: root }
    delete (env as Record<string, string | undefined>).NODE_PATH
    const result = spawnSync(process.execPath, [join(isolated, 'analyze-dsh-coupling.mjs'), '--json'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env,
    })
    assert.equal(result.status, 2, 'an unresolvable compiler is an environment failure (exit 2):\n'
      + `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /typescript/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    if (isolated !== undefined) rmSync(isolated, { recursive: true, force: true })
  }
})

test('scan --json stamps the same provenance header as --write (B4)', () => {
  const root = fixtureRoot('')
  try {
    const out = runScript(['--json'], root)
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`)
    const doc = JSON.parse(out.stdout) as {
      schemaVersion?: number
      generator?: { dshSeam?: string; typescript?: string }
      generatedAt?: string
      packages?: unknown
    }
    assert.equal(doc.schemaVersion, 1, '--json must carry the schema version header')
    assert.equal(typeof doc.generator?.dshSeam, 'string', 'generator.dshSeam is stamped')
    assert.ok((doc.generator?.dshSeam ?? '').length > 0, 'generator.dshSeam is non-empty')
    assert.match(doc.generator?.typescript ?? '', /^\d/, 'generator.typescript names the compiler version')
    assert.ok(typeof doc.generatedAt === 'string' && !Number.isNaN(Date.parse(doc.generatedAt)),
      'generatedAt is an ISO timestamp')
    assert.ok(doc.packages !== undefined, 'the contract body still follows the header')

    // 头部与 --write 落盘同构：剔除元数据键后两者必须是同一份契约体。
    const writtenRun = runScript(['--write'], root)
    assert.equal(writtenRun.status, 0, `${writtenRun.stdout}\n${writtenRun.stderr}`)
    const written = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as Record<string, unknown>
    const strip = (doc: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(doc).filter(([key]) => !['schemaVersion', 'generator', 'generatedAt'].includes(key)))
    assert.deepEqual(strip(doc), strip(written),
      '--json and the written coupling.json must project the same contract body')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- D6 B6：`$` 前缀标识符的注解归属 -----------------------------------------
//
// `$` 是正则元字符（行尾锚）且不属于 `\w`：`\b$Event\b` 对 `$Event` 注解永不
// 命中（字段读取与判别探针整体丢归属）；反向 `\bEvent\b` 又会误中 `$Event`
//（不同标识符，归属到错误的包）。修复 = 元字符转义 + 显式 JS 标识符字符类
// 边界 `(?<![A-Za-z0-9_$])name(?![A-Za-z0-9_$])`。

test('B6: $-prefixed import names keep — and do not steal — annotation attribution', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-b6-dollar-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fx-b6-dollar', private: true, type: 'module',
      devDependencies: { '@deepseek-ai/dsh-demo': '0.1.0', '@deepseek-ai/dsh-other': '0.1.0' },
    }, null, 2)}\n`)
    for (const [specifier, dts] of [
      ['@deepseek-ai/dsh-demo', 'export interface $Event { type: string }\n'
        + 'export class Context {\n'
        + "  on(event: 'demo/event', callback: (payload: $Event) => void): void\n"
        + '}\n'],
      ['@deepseek-ai/dsh-other', 'export interface Event { kind: string }\n'],
    ] as const) {
      const dir = join(root, 'node_modules', specifier)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: specifier, version: '0.1.0', types: 'index.d.ts' }))
      writeFileSync(join(dir, 'index.d.ts'), dts)
    }
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/plugin.ts'), `
import type { Context, $Event } from '@deepseek-ai/dsh-demo'
import type { Event } from '@deepseek-ai/dsh-other'

export function apply(ctx: Context): void {
  ctx.on('demo/event', (payload: $Event) => {
    if (payload.type === 'demo/call') { void payload.type }
  })
}

export function control(value: Event): string {
  return value.kind
}
`)
    const scanned = runScript(['--json'], root)
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(scanned.stdout) as {
      fieldPaths: Record<string, Record<string, { rootType: string }>>
      discriminants: Record<string, Record<string, string[]>>
    }
    const demoType = coupling.fieldPaths['@deepseek-ai/dsh-demo']?.['type']
    assert.ok(demoType !== undefined,
      'a read under a $-named annotation must keep its package attribution (B6):\n'
      + JSON.stringify(coupling.fieldPaths))
    assert.equal(demoType.rootType, '$Event', 'the rootType keeps the $-named imported type itself')
    assert.deepEqual(coupling.discriminants['@deepseek-ai/dsh-demo']?.['type'], ['demo/call'],
      'the typed discriminant probe is attributed to the package that declared $Event')
    assert.ok(coupling.fieldPaths['@deepseek-ai/dsh-other']?.['kind'] !== undefined,
      'plain-name annotations keep working (control)')
    assert.equal(coupling.fieldPaths['@deepseek-ai/dsh-other']?.['type'], undefined,
      'a plain name must not cross-hit a $-prefixed annotation (the old \\bEvent\\b would match "$Event")')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- D6 取舍②形态 2/3：`: any` 局部宽化与带注解解构的 L0 判别读 ---------------
//
// `const kind: any = event.type; kind === 'private/a'` 与 `const { type }:
// { type: string } = event; type === 'private/b'` 此前既不进 discriminants
//（宽化面上合成强类型探针会伪造通过）也不进 implicitSuspects——判别契约
// 断裂零记录，--check 静默通过。处置：进登记面（suspects 判红），不生成
// 强类型探针。

test('any-annotated local and annotated-destructuring discriminants are suspects, never typed probes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-widened-local-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fx-widened-local', private: true, type: 'module',
      devDependencies: { '@deepseek-ai/dsh-demo': '0.1.0' },
    }, null, 2)}\n`)
    const demoDir = join(root, 'node_modules/@deepseek-ai/dsh-demo')
    mkdirSync(demoDir, { recursive: true })
    writeFileSync(join(demoDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }))
    writeFileSync(join(demoDir, 'index.d.ts'), `
export class Context {
  on(event: 'demo/event', callback: (payload: unknown) => void): void
}
`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/plugin.ts'), `
import type { Context } from '@deepseek-ai/dsh-demo'

export function apply(ctx: Context): void {
  ctx.on('demo/event', (event) => {
    const kind: any = event.type
    if (kind === 'private/a') { void 1 }
    const { type }: { type: string } = event
    if (type === 'private/b') { void 2 }
  })
}
`)
    // 强类型判别/字段探针禁入：宽化局部不合成 typed probes。
    const scanned = runScript(['--json'], root)
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(scanned.stdout) as {
      discriminants: Record<string, Record<string, unknown>>
      fieldPaths: Record<string, Record<string, unknown>>
    }
    assert.deepEqual(coupling.discriminants, {},
      'widened local/destructured discriminants must not synthesize typed discriminant probes')
    for (const key of ['@deepseek-ai/dsh-demo', 'event:demo/event']) {
      assert.ok(coupling.fieldPaths[key]?.['type'] === undefined,
        `widened local/destructured discriminants must not synthesize typed field probes (${key})`)
    }

    // 登记面（Level 2，空清单）：两条形态具名列出并判红。
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), EMPTY_REGISTRY)
    assert.equal(runScript(['--write'], root).status, 0, 'fixture must scan cleanly first')
    const checked = runScript(['--check', '--implicit'], root)
    const output = `${checked.stdout}\n${checked.stderr}`
    assert.equal(checked.status, 1, `unacknowledged widened-local suspects must fail --check --implicit:\n${output}`)
    assert.match(output, /unacknowledged implicit-contract suspect/)
    assert.match(output, /kind === 'private\/a'/, 'form 2: the any-annotated local discriminant is named')
    assert.match(output, /type === 'private\/b'/, 'form 3: the annotated-destructuring discriminant is named')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('implicit-seams.ts matches suspects by function name and AST expression feature without binding line numbers (design.md §2.3.2)', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-fn-expr-ack-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fx-fn-expr-ack', private: true, type: 'module',
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    const body = `
import type { Context } from '@deepseek-ai/cordis'

export function apply(ctx: Context): void {
  const raw = JSON.parse('{}')
  void raw.secretField
}

export function helper(ctx: Context): void {
  const payload = JSON.parse('{}')
  void (payload as { token?: string }).token
}
`
    writeFileSync(join(root, 'src/plugin.ts'), body)
    // 使用「文件#函数名:表达式特征」与结构化对象 { file, fn, expr } 两种非行号认领语法
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), `
export const IMPLICIT_SEAMS = [
  {
    id: 'apply-raw-secret',
    description: 'acknowledge raw.secretField inside apply by function + expression feature',
    usedAt: 'src/plugin.ts#apply',
    auditSection: '§1',
    probe: 'runtime test',
    acknowledged: ['src/plugin.ts#apply:raw.secretField'],
  },
  {
    id: 'helper-cast-token',
    description: 'acknowledge cast inside helper by structured function + expression feature',
    usedAt: 'src/plugin.ts#helper',
    auditSection: '§2',
    probe: 'runtime test',
    acknowledged: [{ file: 'src/plugin.ts', fn: 'helper', expr: 'token' }],
  },
]
`)
    assert.equal(runScript(['--write'], root).status, 0)
    const checked1 = runScript(['--check', '--implicit'], root)
    assert.equal(checked1.status, 0, `function+expression acknowledgement must pass --check --implicit:\n${checked1.stdout}\n${checked1.stderr}`)

    // 在文件顶部插入 20 行空行/注释导致行号大幅偏移后，无需修改 implicit-seams.ts 仍应稳定匹配通过
    const shifted = `${'// padding line\n'.repeat(20)}${body}`
    writeFileSync(join(root, 'src/plugin.ts'), shifted)
    assert.equal(runScript(['--write'], root).status, 0)
    const checkedShifted = runScript(['--check', '--implicit'], root)
    assert.equal(checkedShifted.status, 0,
      `line-shift must not break function+expression acknowledgement:\n${checkedShifted.stdout}\n${checkedShifted.stderr}`)

    // 反例：若将认领的函数名改为另一个函数 wrongFn，则嫌疑必须失配并报错 exit 1
    //（Q2-2：该精确选择器同时是一条过期认领条目——未认领与过期双双命中）
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), `
export const IMPLICIT_SEAMS = [
  {
    id: 'apply-raw-secret',
    description: 'wrong function name must not match',
    usedAt: 'src/plugin.ts#wrongFn',
    auditSection: '§1',
    probe: 'runtime test',
    acknowledged: ['src/plugin.ts#wrongFn:raw.secretField'],
  },
]
`)
    const checkedWrongFn = runScript(['--check', '--implicit'], root)
    assert.equal(checkedWrongFn.status, 1, 'mismatched function name must not acknowledge the suspect')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
