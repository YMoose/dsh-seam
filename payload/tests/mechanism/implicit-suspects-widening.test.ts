import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * L0 宽化判别面与 `$` 标识符（todo §6.5 #1–#3、取舍② + B6）。
 *
 * B6：`$` 是正则元字符（行尾锚）且不属于 `\w`——`\b$name\b` 形的注解
 * 匹配对 `$` 前缀导入名永不命中（`\b$` 要求词边界邻接行尾锚），`$KV`
 * 注解的字段读取整体丢失归属（fieldPaths 无记录）；反向 `\bKV\b` 还会
 * 误中 `$KV`（不同标识符）。修复 = 显式字符类边界 + 正则转义。
 *
 * 取舍②：三种真实语料的 L0 宽化判别形态曾完全不可见（0 suspect、
 * 0 discriminant、0 fieldPath）——`--check` 静默通过，判别契约断裂只能
 * 靠线上事故发现。处置：进 implicitSuspects（隐含依赖登记面），不生成
 * 强类型判别探针（宽化面上的强类型探针会伪造通过）：
 *   1. 括号化 as 断言判别读：`(event as any).type === 'call'`（if 与
 *      switch case 两处——case 字面量此前同样零记录）；
 *   2. `const kind: any = event.type` 局部显式宽化后再判别；
 *   3. 带注解解构：`const { type }: { type: string } = event`。
 */

function locate(candidates: string[]): string {
  for (const candidate of candidates) {
    const path = fileURLToPath(new URL(candidate, import.meta.url))
    if (existsSync(path)) return path
  }
  assert.fail(`cannot locate payload file (tried ${candidates.join(', ')})`)
}

const ANALYZE = locate(['../../scripts/analyze-dsh-coupling.mjs'])

function writeUpstream(root: string): void {
  const dir = join(root, 'node_modules', '@deepseek-ai', 'dsh-demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh-demo', version: '0.1.0', types: 'index.d.ts' }, null, 2)}\n`)
  writeFileSync(join(dir, 'index.d.ts'), `
export interface $KV { label: string; weight: number }
export interface Other { ok: string }
export type SessionEvent = { type: 'call' | 'msg'; data: { id: string } }
export class Context {
  on(event: 'demo/event', callback: (payload: SessionEvent) => void): void
}
`)
}

function writeRepo(name: string, source: string): string {
  const root = mkdtempSync(join(tmpdir(), name))
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: `fx-${name}`, private: true, type: 'module',
    devDependencies: { '@deepseek-ai/dsh-demo': '0.1.0' },
  }, null, 2)}\n`)
  writeUpstream(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/plugin.ts'), source)
  return root
}

function runAnalyze(args: string[], root: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [ANALYZE, ...args], {
    encoding: 'utf8', timeout: 60_000, cwd: root, env: { ...process.env, DSH_SEAM_ROOT: root },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('B6: annotations naming $-prefixed imports keep their package attribution', () => {
  const root = writeRepo('dsh-b6-ident', `
import type { $KV, Other } from '@deepseek-ai/dsh-demo'

export function read(store: Record<string, $KV>): string {
  return store.key.label
}

export function render(value: Other): string {
  return value.ok
}
`)
  try {
    const scanned = runAnalyze(['--json'], root)
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(scanned.stdout) as {
      packages: Record<string, unknown>
      fieldPaths: Record<string, Record<string, { rootType: string }>>
    }
    assert.ok(coupling.packages['@deepseek-ai/dsh-demo'] !== undefined, 'the import itself is recorded')
    const demoPaths = coupling.fieldPaths['@deepseek-ai/dsh-demo'] ?? {}
    assert.ok(demoPaths['key.label'] !== undefined,
      'a read under a $-named annotation must keep its package attribution (B6):\n'
      + JSON.stringify(coupling.fieldPaths))
    assert.match(demoPaths['key.label']!.rootType, /\$KV/,
      'the rootType keeps the $-named imported type')
    assert.ok(demoPaths['ok'] !== undefined, 'plain-name annotations keep working (control)')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('three L0 widened discriminant forms land in the implicit-suspect list, never as typed discriminant probes', () => {
  const root = writeRepo('dsh-widened-disc', `
import type { Context } from '@deepseek-ai/dsh-demo'

interface SessionEventLike { type: string }

export function apply(ctx: Context): void {
  ctx.on('demo/event', (event) => {
    if ((event as any).type === 'call') { void 1 }
    switch ((event as unknown as SessionEventLike).type) {
      case 'msg': void 2
    }
    const kind: any = event.type
    if (kind === 'call') { void 3 }
    const { type }: { type: string } = event
    if (type === 'msg') { void 4 }
  })
}
`)
  try {
    // 强类型判别探针禁入：宽化形态只进登记面，不进 discriminants/fieldPaths。
    const scanned = runAnalyze(['--json'], root)
    assert.equal(scanned.status, 0, `scanner failed:\n${scanned.stdout}\n${scanned.stderr}`)
    const coupling = JSON.parse(scanned.stdout) as {
      discriminants: Record<string, unknown>
      fieldPaths: Record<string, Record<string, unknown>>
    }
    assert.deepEqual(coupling.discriminants, {},
      'widened discriminant reads must not synthesize typed discriminant probes')
    assert.ok(coupling.fieldPaths['@deepseek-ai/dsh-demo']?.['type'] === undefined,
      'widened discriminant reads must not synthesize typed field probes')

    // 登记面（Level 2，空清单）：三条形态全部具名列出并判红。
    mkdirSync(join(root, 'tests/contracts'), { recursive: true })
    writeFileSync(join(root, 'tests/contracts/implicit-seams.ts'), 'export const IMPLICIT_SEAMS = []\n')
    const written = runAnalyze(['--write'], root)
    assert.equal(written.status, 0, `fixture must scan cleanly first:\n${written.stdout}\n${written.stderr}`)
    const checked = runAnalyze(['--check', '--implicit'], root)
    const output = `${checked.stdout}\n${checked.stderr}`
    assert.equal(checked.status, 1, `unacknowledged suspects must fail --check --implicit:\n${output}`)
    assert.match(output, /unacknowledged implicit-contract suspect/)
    assert.match(output, /\(event as any\)\.type === 'call'/,
      'form 1 (if): the parenthesized as-cast discriminant equality is named')
    assert.match(output, /\.type === 'msg'/,
      'form 1 (switch): the case literal under a cast switch expression is named')
    assert.match(output, /SessionEventLike/,
      'the switch suspect locates the cast shape it depends on')
    assert.match(output, /kind === 'call'/,
      'form 2: the explicitly any-annotated local discriminant is named')
    assert.match(output, /type === 'msg'/,
      'form 3: the annotated-destructuring discriminant is named')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
