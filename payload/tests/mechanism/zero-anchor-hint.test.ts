import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 零类型锚定面的显式提示（design.md 2.7，诚实输出）：
 * 当仓库声明了 @deepseek-ai 依赖、但源码（纯 JS / manifest 注入形态）没有
 * 任何显式 import 或类型注解时，verify 生成不了任何类型探针，verdict 行
 * 输出 `0/0 probes compile clean`——它会被读者（连插件作者本人）误读成
 * “类型契约检查通过 ✅”，而实际含义是“类型契约不适用于这个仓”。
 *
 * 该形态在语料中真实存在（dsh-media-desk：devDeps 声明 1 个 dsh 包、
 * 源码纯 JS、探测输出 0/0）。本测试锁定：verdict 行必须携带不可误读的
 * 显式提示；正常类型锚定的仓不出现该提示。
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

/** 纯 JS 仓：devDependencies 声明 dsh-foo 并安装（nodeModulesBase 命中），
 *  源码零 import、零类型注解——manifest/纯 JS 注入形态的最小复刻。 */
function writePureJsRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-zeroanchor-'))
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'fixture-zero-anchor',
    private: true,
    type: 'module',
    devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
  }, null, 2)}\n`)
  writePackage(join(root, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
    'export interface AgentHandle { id: string }\n')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.js'), 'export function render() { return 1 }\n')
  return root
}

test('verify names the empty type-anchor surface explicitly instead of a bare 0/0', () => {
  const root = writePureJsRepo()
  try {
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const verified = spawnSync(process.execPath, [VERIFY, 'coupling.json'], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(verified.status, 0, `a zero-anchor repo must stay green (advisory hint, not a failure):\n${verified.stdout}\n${verified.stderr}`)
    const output = `${verified.stdout}\n${verified.stderr}`
    assert.match(output, /0\/0 probes compile clean/, 'the verdict line keeps its familiar shape')
    assert.match(output, /no type-anchored surfaces/i, 'the hint names the empty anchor surface')
    assert.match(output, /does not apply/i, 'the hint states the type contract does not apply here')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scan report marks manifest-declared runtime coupling as outside the type contract', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-mark-'))
  try {
    // dsh-nce 形态的最小复刻：纯 JS、耦合全在 manifest（client.inject + bundle.patch）。
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-manifest-coupling',
      private: true,
      type: 'module',
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        client: {
          platform: 'web',
          inject: ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar'],
        },
      },
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.js'), 'export function render() { return 1 }\n')
    const scanned = spawnSync(process.execPath, [ANALYZE], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const report = `${scanned.stdout}\n${scanned.stderr}`
    assert.match(report, /manifest 声明面/, 'the report has a dedicated manifest section')
    assert.match(report, /@deepseek-ai\/dsh-client-ui-layout/, 'the injected modules are listed by name')
    assert.match(report, /\.\/cordis\.patch\.yml/, 'the patch file is listed')
    assert.match(report, /不覆盖|类型契约.*不/, 'the section states the type contract does not cover these')
    // 边界标注只进人读报告，绝不进 coupling.json（design 2.8：不制造两份真相）。
    const written = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(written.status, 0, written.stderr)
    const coupling = JSON.parse(readFileSync(join(root, 'coupling.json'), 'utf8')) as Record<string, unknown>
    const serialized = JSON.stringify(coupling)
    assert.doesNotMatch(serialized, /client-ui-layout/, 'manifest declarations must NOT leak into coupling.json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scan report stays silent about manifest when the repo declares none', () => {
  const root = writePureJsRepo()
  try {
    const scanned = spawnSync(process.execPath, [ANALYZE], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, scanned.stderr)
    assert.doesNotMatch(`${scanned.stdout}`, /manifest 声明面/, 'no manifest section without manifest declarations')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('repos with real type anchors never show the zero-anchor hint', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-anchored-'))
  try {
    writePackage(join(root, 'node_modules', '@deepseek-ai', 'dsh-foo'), '@deepseek-ai/dsh-foo', '2.0.0',
      'export interface AgentHandle { id: string }\n')
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-anchored',
      private: true,
      type: 'module',
      devDependencies: { '@deepseek-ai/dsh-foo': '^2.0.0' },
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.ts'),
      "import type { AgentHandle } from '@deepseek-ai/dsh-foo'\n"
      + 'export function render(handle: AgentHandle): string { return handle.id }\n')
    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, scanned.stderr)
    const verified = spawnSync(process.execPath, [VERIFY, 'coupling.json'], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(verified.status, 0, verified.stdout)
    const output = `${verified.stdout}\n${verified.stderr}`
    assert.match(output, /1\/1 probes compile clean/, 'control: the anchored fixture verifies green')
    assert.doesNotMatch(output, /no type-anchored surfaces/i, 'the hint must not appear on anchored repos')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- Q1：统一插件包准入（docs/target-discovery-exit2.md 场景 4） ----------------------
//
// dsh-nce 形态：耦合全在 package.json#dsh（client.inject / bundle.patch），
// 无任何 @deepseek-ai/* npm 依赖、无 node_modules/@deepseek-ai、源码纯 JS。
// 统一准入（依赖段 / dsh 清单字段 / engines.dsh 三者之一）之后，它是合法
// 的验证目标：scan --write 照常落盘空契约，verify 给出带显式边界提示的
// 0/0 判定并保持 exit 0——静态类型契约不适用，需要的是运行时测试。

test('dsh-nce manifest-only plugin: scan --write and local verify stay exit 0 with the explicit zero-probe hint', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-nce-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'fixture-nce',
      private: true,
      type: 'module',
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        client: {
          platform: 'web',
          inject: ['@deepseek-ai/dsh-client-ui-layout'],
        },
      },
    }, null, 2)}\n`)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.js'), 'export function boot() { return 1 }\n')

    const scanned = spawnSync(process.execPath, [ANALYZE, '--write'], {
      encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(scanned.status, 0, `a manifest-only plugin is a legal scan target:\n${scanned.stdout}\n${scanned.stderr}`)
    assert.equal(existsSync(join(root, 'coupling.json')), true, 'scan --write still materializes the (empty) contract')

    const verified = spawnSync(process.execPath, [VERIFY, 'coupling.json'], {
      encoding: 'utf8', timeout: 120_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
    })
    assert.equal(verified.status, 0, `a manifest-only plugin with 0/0 probes is a legal green target:\n${verified.stdout}\n${verified.stderr}`)
    const output = `${verified.stdout}\n${verified.stderr}`
    assert.match(output, /0\/0 probes compile clean/, 'the verdict line keeps its familiar shape')
    assert.match(output, /no type-anchored surfaces/i, 'the hint names the empty anchor surface')
    assert.match(output, /manifest\/runtime-only coupling/, 'the hint names the manifest/runtime-only admission basis')
    assert.match(output, /does not apply/i, 'the hint states the type contract does not apply here')
    assert.match(output, /runtime test/i, 'the hint points at runtime compatibility requiring a runtime test')
    assert.doesNotMatch(output, /skipped/, 'this is an explicit zero-probe verdict, not a skip')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--recursive discovers pure package.json#dsh subpackages and guides a bare virtual root to exit 2', () => {
  const repoCli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url))
  if (!existsSync(repoCli)) return
  const monorepo = mkdtempSync(join(tmpdir(), 'dsh-recursive-manifest-'))
  try {
    writeFileSync(join(monorepo, 'package.json'), `${JSON.stringify({
      name: 'fixture-mono-manifest', private: true, workspaces: ['packages/*'],
    }, null, 2)}\n`)
    const nce = join(monorepo, 'packages', 'nce')
    mkdirSync(join(nce, 'src'), { recursive: true })
    writeFileSync(join(nce, 'package.json'), `${JSON.stringify({
      name: 'fixture-nce-sub', version: '0.0.0', type: 'module',
      dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-sidebar'] } },
    }, null, 2)}\n`)
    writeFileSync(join(nce, 'src', 'index.js'), 'export const x = 1\n')
    const plain = join(monorepo, 'packages', 'plain')
    mkdirSync(join(plain, 'src'), { recursive: true })
    writeFileSync(join(plain, 'package.json'), `${JSON.stringify({
      name: 'fixture-plain-sub', version: '0.0.0', type: 'module', dependencies: { react: '18.3.1' },
    }, null, 2)}\n`)

    // 单包模式忘加 --recursive（Q1-2）：根自身不满足统一准入、子包里有插件
    // 候选 → 透明引导 + exit 2，绝不冒充绿色（引导不依赖子脚本 status===0）。
    const guided = spawnSync(process.execPath, [repoCli, 'verify', '--repo', monorepo], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(guided.status, 2,
      `a bare virtual root must not read as verified:\n${guided.stdout}\n${guided.stderr}`)
    const guidedOutput = `${guided.stdout}\n${guided.stderr}`
    assert.match(guidedOutput, /NOTE: this root declares no @deepseek-ai\/\* dependency/)
    assert.match(guidedOutput, /--recursive/, 'the note points at the --recursive rerun')

    // --recursive（Q1-1）：纯 package.json#dsh 子包按统一准入入列并执行，
    // 非插件子包在发现表里显式 skip（具名判定依据）。
    const recursive = spawnSync(process.execPath, [repoCli, 'scan', '--root', monorepo, '--recursive'], {
      encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(recursive.status, 0,
      `a manifest-only subpackage scans green under --recursive:\n${recursive.stdout}\n${recursive.stderr}`)
    assert.match(recursive.stdout, /packages[\\/]nce\s+0 @deepseek-ai dep\(s\) \(dsh manifest\) -> scan\/verify/,
      'the discovery table names the manifest-field admission basis')
    assert.match(recursive.stdout, /packages[\\/]plain\s+skip \(no @deepseek-ai\/\* dependency or dsh manifest field/,
      'the non-plugin subpackage is skipped with the unified reason')
    assert.match(recursive.stdout, /==> scan packages[\\/]nce/)
    assert.doesNotMatch(recursive.stdout, /==> scan packages[\\/]plain/)
    assert.match(recursive.stdout, /recursive scan: 1 plugin package\(s\), green/)
  } finally {
    rmSync(monorepo, { recursive: true, force: true })
  }
})
