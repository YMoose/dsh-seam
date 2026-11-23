import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Regression cover for the train rewrite (`scripts/bump-upstream.mjs`).
 *
 * Single-line follow (docs/versioning.md §4) makes a train move ONE atomic
 * change: the devDependency pins AND `engines.dsh` move together, so the
 * canary's three-file artifact (package.json + lockfile + baseline.json) is a
 * complete revalidation commit. Before this cover existed, write mode rewrote
 * only the dependency fields and left `engines.dsh` behind, so
 * `probeVersionLockstep` failed on EVERY train move — a disciplinary red
 * indistinguishable from a real upstream break (review P1/P5).
 *
 * Scenarios drive the script through `DSH_SEAM_MANIFEST` /
 * `DSH_SEAM_BASELINE` / `DSH_SEAM_REGISTRY` against an offline
 * `file://` fixture registry; the real package.json and baseline.json are
 * never touched.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/bump-upstream.mjs', import.meta.url))

interface Packument {
  'dist-tags': Record<string, string>
  time: Record<string, string>
  versions: Record<string, unknown>
}

/** A train member packument: no dist-tags of its own, publish times only. */
function member(times: Record<string, string>): Packument {
  return { 'dist-tags': {}, time: times, versions: {} }
}

const RC3_PUBLISHED = '2026-11-13T08:05:45.000Z'
const BASELINE_AT = '2026-11-13T12:00:00.000Z'

/** Materialize the packuments as a `file://` registry base URL. */
function fixtureRegistry(packages: Record<string, Packument>): { base: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-registry-'))
  for (const [name, packument] of Object.entries(packages)) {
    writeFileSync(join(dir, `${name.replaceAll('/', '%2F')}.json`), JSON.stringify(packument))
  }
  return { base: pathToFileURL(`${dir}/`).href, dir }
}

interface Fixture {
  readonly manifestPath: string
  readonly baselinePath: string
  readonly dir: string
}

/** Repo-like manifest pinned at the 0.2.2-rc.3 train, plus a baseline file. */
function fixture(baselineGeneratedAt: string = BASELINE_AT): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bump-'))
  const manifest = {
    name: 'fixture-plugin',
    version: '0.0.0',
    engines: { node: '>=24.9.0', dsh: '>=0.2.2-rc.3 <0.3.0-0' },
    devDependencies: {
      // Separate train (range + non-dsh name): must never be rewritten.
      '@deepseek-ai/cordis-plugin-loader': '1.1.0',
      '@deepseek-ai/dsh-agent': '0.2.2-rc.3',
      '@deepseek-ai/dsh-llm': '0.2.2-rc.3+build.7',
      '@deepseek-ai/dsh-subagent': '0.2.2-rc.3',
    },
  }
  const manifestPath = join(dir, 'package.json')
  const baselinePath = join(dir, 'baseline.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(baselinePath, `${JSON.stringify({ generatedAt: baselineGeneratedAt, packages: {} }, null, 2)}\n`)
  return { manifestPath, baselinePath, dir }
}

function runScript(args: string[], at: Fixture, registryBase: string) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      DSH_SEAM_MANIFEST: at.manifestPath,
      DSH_SEAM_REGISTRY: registryBase,
      DSH_SEAM_BASELINE: at.baselinePath,
    },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function readManifest(at: Fixture): {
  engines: { dsh: string }
  devDependencies: Record<string, string>
} {
  return JSON.parse(readFileSync(at.manifestPath, 'utf8')) as {
    engines: { dsh: string }
    devDependencies: Record<string, string>
  }
}

test('optionalDependencies are part of the train: the bellwether move rewrites them too', () => {
  // 依赖节是四个，不是三个（todo §6.4）：optionalDependencies 里声明的列车
  // 成员被漏扫时，bump 只动 dev/peer 三节——同版本依赖组被拆开改写，
  // 行驶中的版本锁定（engines.dsh 与实际安装的 optional 成员）失去一致性。
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bump-optional-'))
  const manifest = {
    name: 'fixture-plugin',
    version: '0.0.0',
    engines: { node: '>=24.9.0', dsh: '>=0.2.2-rc.3 <0.3.0-0' },
    optionalDependencies: {
      '@deepseek-ai/dsh-agent': '0.2.2-rc.3',
      'leftpad-optional': '^1.0.0',
    },
  }
  const manifestPath = join(dir, 'package.json')
  const baselinePath = join(dir, 'baseline.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(baselinePath, `${JSON.stringify({ generatedAt: BASELINE_AT, packages: {} }, null, 2)}\n`)
  const at: Fixture = { manifestPath, baselinePath, dir }
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.4' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.4': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.4': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `an optional-only train must still be discovered and moved:\n${stdout}\n${stderr}`)
    const after = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      engines: { dsh: string }
      optionalDependencies: Record<string, string>
    }
    assert.equal(after.optionalDependencies['@deepseek-ai/dsh-agent'], '0.2.2-rc.4',
      'optional-declared train members must move with the train')
    assert.equal(after.optionalDependencies['leftpad-optional'], '^1.0.0',
      'non-train optional entries stay untouched')
    assert.equal(after.engines.dsh, '>=0.2.2-rc.4 <0.3.0-0',
      'engines.dsh moves with the optional-declared train')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('write mode moves the train AND engines.dsh together (same minor)', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.4' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.4': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.4': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /engines\.dsh: >=0\.2\.2-rc\.3 <0\.3\.0-0 -> >=0\.2\.2-rc\.4 <0\.3\.0-0/)
    const manifest = readManifest(at)
    assert.equal(manifest.engines.dsh, '>=0.2.2-rc.4 <0.3.0-0')
    // Build-metadata specs are train members too (review P10): they move
    // to the resolved target rather than being skipped as unparseable.
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-llm'], '0.2.2-rc.4')
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-subagent'], '0.2.2-rc.4')
    // The separate cordis train stays untouched.
    assert.equal(manifest.devDependencies['@deepseek-ai/cordis-plugin-loader'], '1.1.0')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('write mode recomputes the upper bound on a cross-minor move', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.3.0-rc.1' },
      time: { '0.3.0-rc.1': '2026-11-14T00:00:00.000Z' },
      versions: { '0.3.0-rc.1': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    // The `-0` prerelease wall must follow the new minor (review P5).
    assert.equal(readManifest(at).engines.dsh, '>=0.3.0-rc.1 <0.4.0-0')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('write mode touches only dsh-* versions and engines.dsh — scripts, other deps, and custom fields stay intact (AGENTS §2.5)', () => {
  // Write-scope red line: a rich manifest where everything outside the two
  // allowed mutation points (dsh-* train versions, engines.dsh) must survive
  // the rewrite untouched — top-level key order included. A tool that edits
  // more than it promised is worse than one that under-reports.
  interface RichManifest {
    readonly name: string
    readonly version: string
    readonly description: string
    readonly engines: Record<string, string>
    readonly scripts: Record<string, string>
    readonly dependencies: Record<string, string>
    readonly devDependencies: Record<string, string>
    readonly peerDependencies: Record<string, string>
    readonly dshSeam: Record<string, unknown>
  }
  const before: RichManifest = {
    name: 'fixture-plugin',
    version: '0.0.0',
    description: 'must survive the rewrite verbatim',
    engines: { node: '>=24.9.0', dsh: '>=0.2.2-rc.3 <0.3.0-0' },
    scripts: { test: 'node --test tests/', check: 'npm run typecheck && npm test' },
    dependencies: { leftpad: '^1.0.0' },
    devDependencies: {
      // Separate train (non-dsh name): must never be rewritten.
      '@deepseek-ai/cordis-plugin-loader': '1.1.0',
      '@deepseek-ai/dsh-agent': '0.2.2-rc.3',
      typescript: '6.0.3',
    },
    peerDependencies: { '@deepseek-ai/cordis': '^4.1.0' },
    dshSeam: { custom: { nested: [1, 2, { deep: true }] } },
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bump-scope-'))
  const manifestPath = join(dir, 'package.json')
  const baselinePath = join(dir, 'baseline.json')
  writeFileSync(manifestPath, `${JSON.stringify(before, null, 2)}\n`)
  writeFileSync(baselinePath, `${JSON.stringify({ generatedAt: BASELINE_AT, packages: {} }, null, 2)}\n`)
  const at: Fixture = { manifestPath, baselinePath, dir }
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.4' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.4': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.4': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    const after = JSON.parse(readFileSync(manifestPath, 'utf8')) as RichManifest

    // 1. The two allowed mutation points actually moved.
    assert.equal(after.devDependencies['@deepseek-ai/dsh-agent'], '0.2.2-rc.4')
    assert.equal(after.engines.dsh, '>=0.2.2-rc.4 <0.3.0-0')

    // 2. No key added, removed, or reordered at the top level.
    assert.deepEqual(Object.keys(after), Object.keys(before))

    // 3. Everything outside the mutation points is deep-equal.
    const strip = (manifest: RichManifest): RichManifest => {
      const clone = JSON.parse(JSON.stringify(manifest)) as RichManifest
      delete clone.devDependencies['@deepseek-ai/dsh-agent']
      delete clone.engines.dsh
      return clone
    }
    assert.deepEqual(strip(after), strip(before))

    // 4. Output stays an operation follow-up, never a config-change suggestion
    //    (the NODE_USE_ENV_PROXY lesson: bad advice beats silence in damage).
    assert.doesNotMatch(stdout, /NODE_|environment variable|环境变量/i)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('check mode reports no change when the train and publish times are unchanged', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-subagent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /^UPSTREAM_CHANGED=no$/m)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a train member republished after the baseline trips the check', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    // The bellwether is quiet: same tag, published before the baseline.
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    // ...but a member was republished under the SAME version string after
    // the baseline anchor — the 2026-11-09 incident shape (review P2).
    '@deepseek-ai/dsh-subagent': member({ '0.2.2-rc.3': '2026-11-13T18:00:00.000Z' }),
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /^UPSTREAM_CHANGED=yes$/m)
    assert.match(stdout, /dsh-subagent/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a same-version republish is detected by integrity hash even when the registry time entry is quiet', () => {
  // todo §3：发布时间不是内容同一性的证据——registry 的 time 条目在同版本
  // 重新发布后可能保持安静（或被索引重建扰动），唯一的内容证据是
  // dist.integrity 哈希。baseline 记录的哈希与 registry 当前哈希不一致
  // → 判定重新发布，即使 time 条目早于 baseline 锚点。
  const at = fixture()
  writeFileSync(at.baselinePath, `${JSON.stringify({
    generatedAt: BASELINE_AT,
    packages: {
      '@deepseek-ai/dsh-subagent': { integrity: 'sha512-baseLineFirstHalfOfHash+secondHalf==', version: '0.2.2-rc.3' },
    },
  }, null, 2)}\n`)
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    // time 条目安静（早于 baseline），但 registry 上的 tarball 哈希已换。
    '@deepseek-ai/dsh-subagent': {
      'dist-tags': {},
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': { dist: { integrity: 'sha512-registryNewContentHash/afterRepublish==' } } },
    },
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /^UPSTREAM_CHANGED=yes$/m, 'the integrity mismatch must trip the check')
    assert.match(stdout, /integrity/, 'the reason must name the evidence channel')
    assert.match(stdout, /dsh-subagent/, 'the reason must name the republished member')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('matching integrity keeps the verdict quiet even when a registry time entry drifts late', () => {
  // 反向边界：内容未变（哈希一致）时，一条晚于 baseline 的 time 条目
  // （索引重建 / 元数据扰动）不得误报重新发布——哈希在场即为唯一裁决。
  const at = fixture()
  const integrity = 'sha512-identicalContentHashOnBothSides=='
  writeFileSync(at.baselinePath, `${JSON.stringify({
    generatedAt: BASELINE_AT,
    packages: {
      '@deepseek-ai/dsh-subagent': { integrity, version: '0.2.2-rc.3' },
    },
  }, null, 2)}\n`)
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-subagent': {
      'dist-tags': {},
      time: { '0.2.2-rc.3': '2026-11-13T18:00:00.000Z' },
      versions: { '0.2.2-rc.3': { dist: { integrity } } },
    },
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /^UPSTREAM_CHANGED=no$/m,
      'identical content must stay quiet regardless of registry time drift')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('check mode fails loudly when the republish anchor is unreadable', () => {
  const at = fixture('/tmp/does-not-matter')
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
  })
  try {
    rmSync(at.baselinePath, { force: true }) // disarm the anchor
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    // An unreadable baseline is a precondition failure (D8: exit 2) — it must
    // never degrade into a silent "no change", nor pose as an in-scope verdict.
    assert.equal(status, 2, `${stdout}\n${stderr}`)
    assert.match(stderr, /cannot read .* to anchor republish detection/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('--keep-floor moves the train and leaves engines.dsh untouched (print-only honors it too)', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.4' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.4': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.4': {} },
    },
  })
  try {
    // Plan first: --print-only honors the flag — no engines move in the plan.
    const plan = runScript(['--print-only', '--keep-floor'], at, registry.base)
    assert.equal(plan.status, 0, `${plan.stdout}\n${plan.stderr}`)
    assert.doesNotMatch(plan.stdout, /engines\.dsh:.*->/)
    assert.match(plan.stdout, /engines\.dsh: >=0\.2\.2-rc\.3 <0\.3\.0-0 \(kept/)
    // Write mode: the train moves, the floor and the wall stay exactly put.
    const { status, stdout, stderr } = runScript(['--keep-floor'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    const manifest = readManifest(at)
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-agent'], '0.2.2-rc.4')
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-llm'], '0.2.2-rc.4')
    assert.equal(manifest.engines.dsh, '>=0.2.2-rc.3 <0.3.0-0', 'the floor must stay at rc.3')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('--keep-floor refuses a target the existing wall does not admit, writing nothing', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.3.0-rc.1' },
      time: { '0.3.0-rc.1': '2026-11-14T00:00:00.000Z' },
      versions: { '0.3.0-rc.1': {} },
    },
  })
  try {
    const before = readFileSync(at.manifestPath, 'utf8')
    const { status, stdout, stderr } = runScript(['--keep-floor'], at, registry.base)
    assert.equal(status, 1, `expected a refusal, got: ${stdout}\n${stderr}`)
    assert.match(stderr, /does not admit the target 0\.3\.0-rc\.1/)
    assert.match(stderr, /conscious decision/)
    // Crossing the wall writes NOTHING — the manifest is byte-identical.
    assert.equal(readFileSync(at.manifestPath, 'utf8'), before)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('--keep-floor refuses a BELOW-FLOOR target carrying build metadata, writing nothing (R2)', () => {
  // '0.2.9+build.1' sorts below the '>=0.2.10' floor by semver precedence; the
  // old comparator's localeCompare fallback admitted it silently.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bump-'))
  const manifestPath = join(dir, 'package.json')
  writeFileSync(manifestPath, `${JSON.stringify({
    name: 'fixture-plugin',
    version: '0.0.0',
    engines: { dsh: '>=0.2.10 <0.3.0-0' },
    devDependencies: { '@deepseek-ai/dsh-agent': '0.2.10' },
  }, null, 2)}\n`)
  const baselinePath = join(dir, 'baseline.json')
  writeFileSync(baselinePath, `${JSON.stringify({ generatedAt: BASELINE_AT, packages: {} }, null, 2)}\n`)
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.9+build.1' },
      time: { '0.2.10': RC3_PUBLISHED, '0.2.9+build.1': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.9+build.1': {} },
    },
  })
  const at = { manifestPath, baselinePath, dir }
  try {
    const before = readFileSync(manifestPath, 'utf8')
    const { status, stdout, stderr } = runScript(['--keep-floor'], at, registry.base)
    assert.equal(status, 1, `a below-floor target must be refused even with build metadata:\n${stdout}\n${stderr}`)
    assert.match(stderr, /does not admit the target 0\.2\.9\+build\.1/)
    assert.equal(readFileSync(manifestPath, 'utf8'), before, 'a refusal writes NOTHING')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('fallback resolution orders build-metadata versions by semver precedence (R2)', () => {
  // No dist-tags: the target falls back to the newest `versions` entry by
  // compareVersions. 0.2.10 outranks 0.2.2-rc.4+build.1; the old comparator
  // shunted the +build version into localeCompare and picked it instead.
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': {},
      time: { '0.2.2-rc.4+build.1': '2026-11-14T00:00:00.000Z', '0.2.10': '2026-11-14T01:00:00.000Z' },
      versions: { '0.2.2-rc.4+build.1': {}, '0.2.10': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.equal(readManifest(at).devDependencies['@deepseek-ai/dsh-agent'], '0.2.10')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('write mode with a +build target pins the full version and strips the floor (R1 coverage pin)', () => {
  // The exact artifact combo the lockstep probe must accept (see
  // tests/engine-contract.test.ts): devDeps carry the full target (that is
  // what installs), engines.dsh carries the stripped floor (semver ranges
  // cannot carry build metadata).
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.4+build.1' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.4+build.1': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.4+build.1': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    const manifest = readManifest(at)
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-agent'], '0.2.2-rc.4+build.1')
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-llm'], '0.2.2-rc.4+build.1')
    assert.equal(manifest.engines.dsh, '>=0.2.2-rc.4 <0.3.0-0', 'the engines floor must be stripped')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('--keep-floor admits a target equal to the floor modulo build metadata (R2 vector)', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3+build.7' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED, '0.2.2-rc.3+build.7': '2026-11-14T00:00:00.000Z' },
      versions: { '0.2.2-rc.3+build.7': {} },
    },
  })
  try {
    const { status, stdout, stderr } = runScript(['--keep-floor'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    const manifest = readManifest(at)
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-agent'], '0.2.2-rc.3+build.7')
    assert.equal(manifest.engines.dsh, '>=0.2.2-rc.3 <0.3.0-0', 'same-precedence target keeps the floor')
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('check mode fails loudly when a train member has no publish time in the registry', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-subagent': member({}),
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    // D8：registry 数据残缺（无该版本发布时间）是「未能完成验证」的查询异常，
    // exit 2——不是版本漂移/重发违约（那两类的 exit 语义保持 1/0）。
    assert.equal(status, 2, `${stdout}\n${stderr}`)
    assert.match(stderr, /no parseable publish time/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('default write mode refuses when registry next tag downgrades the current train (H2)', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.1.0-rc.1' },
      time: { '0.1.0-rc.1': '2026-11-14T00:00:00.000Z' },
      versions: { '0.1.0-rc.1': {} },
    },
  })
  try {
    const before = readFileSync(at.manifestPath, 'utf8')
    const { status, stdout, stderr } = runScript([], at, registry.base)
    assert.equal(status, 1, `${stdout}\n${stderr}`)
    assert.match(stderr, /REFUSED:.*downgrades/)
    assert.equal(readFileSync(at.manifestPath, 'utf8'), before)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('check mode reports UPSTREAM_CHANGED=yes when a train member lags behind the majority version (H3)', () => {
  const at = fixture()
  const skewedManifest = JSON.parse(readFileSync(at.manifestPath, 'utf8')) as {
    devDependencies: Record<string, string>
  }
  skewedManifest.devDependencies['@deepseek-ai/dsh-subagent'] = '0.2.2-rc.1'
  writeFileSync(at.manifestPath, `${JSON.stringify(skewedManifest, null, 2)}\n`)

  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-llm': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
    '@deepseek-ai/dsh-subagent': member({ '0.2.2-rc.1': RC3_PUBLISHED, '0.2.2-rc.3': RC3_PUBLISHED }),
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 0, `${stdout}\n${stderr}`)
    assert.match(stdout, /^UPSTREAM_CHANGED=yes$/m)
    assert.match(stdout, /dsh-subagent@0\.2\.2-rc\.1/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

// ---- D8：三态退出码收敛（bump-upstream.mjs） ----
//
// 用法错误、manifest 缺失/损坏、零列车条目、baseline 损坏、网络/registry
// 查询异常都是「问题空间外未能完成验证」：exit 2。exit 1 只保留给写模式的
// 策略性拒绝（REFUSED 系列）；--check 的版本漂移/同版本重发发现照旧以
// UPSTREAM_CHANGED 输出 + exit 0/1 表达，不与前置失守混淆。

test('usage errors exit 2: unknown arguments and --keep-floor under --check', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
  })
  try {
    const unknown = runScript(['--frobnicate'], at, registry.base)
    assert.equal(unknown.status, 2, 'an unknown argument is a usage error, not a verdict')
    assert.match(unknown.stderr, /unknown argument/)
    const floored = runScript(['--check', '--keep-floor'], at, registry.base)
    assert.equal(floored.status, 2, '--keep-floor under --check is a usage error')
    assert.match(floored.stderr, /--keep-floor/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a missing or corrupt package.json exits 2 instead of crashing on a raw SyntaxError', () => {
  const at = fixture()
  writeFileSync(at.manifestPath, '{ broken json')
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
  })
  try {
    const corrupt = runScript(['--check'], at, registry.base)
    assert.equal(corrupt.status, 2, 'a corrupt manifest is a precondition failure')
    assert.match(corrupt.stderr, /package\.json/)

    rmSync(at.manifestPath, { force: true })
    const missing = runScript(['--check'], at, registry.base)
    assert.equal(missing.status, 2, 'a missing manifest is a precondition failure')
    assert.match(missing.stderr, /package\.json/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a manifest with no @deepseek-ai/dsh-* entries exits 2 (nothing to resolve is not a verdict)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bump-notrain-'))
  const manifestPath = join(dir, 'package.json')
  writeFileSync(manifestPath, `${JSON.stringify({
    name: 'fixture-plugin', version: '0.0.0',
    dependencies: { 'leftpad': '^1.0.0' },
  }, null, 2)}\n`)
  const baselinePath = join(dir, 'baseline.json')
  writeFileSync(baselinePath, `${JSON.stringify({ generatedAt: BASELINE_AT, packages: {} }, null, 2)}\n`)
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': {
      'dist-tags': { next: '0.2.2-rc.3' },
      time: { '0.2.2-rc.3': RC3_PUBLISHED },
      versions: { '0.2.2-rc.3': {} },
    },
  })
  const at: Fixture = { manifestPath, baselinePath, dir }
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 2, `${stdout}\n${stderr}`)
    assert.match(stderr, /no exact-version @deepseek-ai\/dsh-\* entries/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a registry query failure exits 2, never a silent "no change"', () => {
  const at = fixture()
  // fixture registry 缺主包条目：等价于 registry 查询失败（网络/registry 异常）。
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh-agent': member({ '0.2.2-rc.3': RC3_PUBLISHED }),
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 2, `${stdout}\n${stderr}`)
    assert.match(stderr, /cannot read (the fixture registry entry|the npm registry)/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})

test('a registry exposing neither a next dist-tag nor any version exits 2', () => {
  const at = fixture()
  const registry = fixtureRegistry({
    '@deepseek-ai/dsh': { 'dist-tags': {}, time: {}, versions: {} },
  })
  try {
    const { status, stdout, stderr } = runScript(['--check'], at, registry.base)
    assert.equal(status, 2, `${stdout}\n${stderr}`)
    assert.match(stderr, /neither a next dist-tag nor any version/)
  } finally {
    rmSync(at.dir, { recursive: true, force: true })
    rmSync(registry.dir, { recursive: true, force: true })
  }
})
