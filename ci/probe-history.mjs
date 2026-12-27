#!/usr/bin/env node
/**
 * probe-history.mjs — 历史适配回放：用真实插件仓的版本迭代提交当 ground truth，
 * 校验 verify --upstream 的检测能力（design.md 2.5 的实战检验）。
 *
 * 两种模式：
 *   --discover [--only a,b] [--max N]   在本地克隆（dsh-plugins/）上自动发现
 *                                       「适配提交」（锁文件里 DSH 系列版本变化的
 *                                       first-parent 提交），跑三点矩阵并产出
 *                                       可入库的候选 JSON（离线填表工具）。
 *   --check [--list ci/plugins.json] [--workspace <dir>] [--only a,b] [--report <file>]
 *                                       跑 plugins.json 里 curated 的 history
 *                                       断言（CI 模式，全量 clone + 按锁文件
 *                                       --ignore-scripts 安装后回放；--report
 *                                       额外写文件供 artifact 上传）。
 *
 * 三点矩阵（P = 适配前提交，C = 适配后提交，V1 = dshFrom，V2 = dshTo）：
 *   F(code, V) = 该代码对版本 V 验证时的失败表面集合（✖ 行按表面归一化）。
 *   NEW   = F(P, V2) − F(P, V1) —— 工具检测到的「新版本新增破坏」
 *   FIXED = NEW ∩ F(C, V2)     —— 其中在适配后提交上仍未修复的
 * 断言语义（curated 案例，expect 字段）：两类都锁工具行为、偏离判红——
 *   expect "detected"：verdict = validated（NEW ≠ ∅ 且 FIXED = ∅）——工具检测到了
 *                      作者当时面对的真实破坏（战果）；
 *   expect "routine"： verdict = routine（NEW = ∅）——升级未破坏锚定面，工具
 *                      正确判定兼容（误报回归同样会在这里暴露）。
 * 存量红脸（P 在 dshFrom 上本来就红的表面）不参与判定——只有「因升级而新增 /
 * 因适配而消失」的表面算数。
 *
 * 失败语义：工具崩溃、装配失败、commit/版本腐烂（哈希找不到、registry 无该版本）
 * 或 curated 断言偏离 → failure；第三方仓自身的红脸一律是观测。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installCommand, workspacePluginDirs } from './lib/probe.mjs'

const DSH_SEAM = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(DSH_SEAM, 'cli.mjs')

function argValue(flag) {
  const index = process.argv.indexOf(flag)
  return index === -1 ? undefined : process.argv[index + 1]
}
function git(repo, args, options = {}) {
  return spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 60_000, ...options })
}
function show(repo, ref, file) {
  const result = git(repo, ['show', `${ref}:${file}`])
  return result.status === 0 ? result.stdout : null
}

/** 某提交上锁文件解析出的 DSH 系列包版本集合（lockstep 校验用）。
 *  返回 null 表示无锁文件或锁类型暂不支持（yarn）。 */
function dshVersionsAt(repo, ref) {
  const pnpm = show(repo, ref, 'pnpm-lock.yaml')
  if (pnpm !== null) {
    const versions = new Set()
    for (const match of pnpm.matchAll(/^\s*'@deepseek-ai\/(dsh[a-z0-9-]*)@([^':()]+)':\s*$/gm)) versions.add(match[2])
    return versions
  }
  const npm = show(repo, ref, 'package-lock.json')
  if (npm !== null) {
    try {
      const lock = JSON.parse(npm)
      const versions = new Set()
      for (const key of Object.keys(lock.packages ?? {})) {
        if (!key.startsWith('node_modules/@deepseek-ai/dsh') && key !== 'node_modules/@deepseek-ai/dsh') continue
        const version = lock.packages[key]?.version
        if (typeof version === 'string') versions.add(version)
      }
      return versions
    } catch { return null }
  }
  return null
}

/** 对 worktree 跑 verify --upstream <version>，返回 { exit, surfaces }。
 *  surfaces = 失败表面集合（`✗ [...]` 行去掉 `@ ...` 位置后缀的归一化标题）。
 *  只有 exit 0/1 才表示验证完整执行；exit 2 或其他异常直接抛错而非返回空集——
 *  空集会让差集运算退化成假 routine（dsh-image-pathify 首轮实测的坑）。
 *  workspace 判定只用 workspacePluginDirs（复用 locate.mjs，读子包 package.json
 *  的 dsh 声明，不依赖 node_modules——历史回放由 --upstream 遮蔽 DSH 系列）。 */
const VERIFY_TIMEOUT_MS = 1_200_000
const CLI_MAX_BUFFER = 32 * 1024 * 1024

function verifyAt(worktree, version, opts = {}) {
  const recursive = opts.recursive ?? (workspacePluginDirs(worktree).length > 0)
  const tsconfigArgs = Array.isArray(opts.tsconfigs) && opts.tsconfigs.length > 0
    ? opts.tsconfigs.flatMap(file => ['--tsconfig', file])
    : []
  if (recursive && tsconfigArgs.length > 0) {
    throw new Error('invalid history config: recursive=true and tsconfigs are mutually exclusive')
  }
  const args = recursive
    ? ['verify', '--repo', worktree, '--recursive', '--upstream', version]
    : ['verify', '--repo', worktree, ...tsconfigArgs, '--upstream', version]
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: VERIFY_TIMEOUT_MS,
    maxBuffer: CLI_MAX_BUFFER,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const aborted = result.error?.code ?? (result.status === null ? (result.signal ?? 'unknown') : null)
  if (aborted !== null) {
    const reason = aborted === 'ETIMEDOUT' ? `ETIMEDOUT（上限 ${VERIFY_TIMEOUT_MS / 1000} 秒）` : aborted
    throw new Error(`verify --upstream ${version} aborted: ${reason}`)
  }
  if (result.status !== 0 && result.status !== 1) {
    const cause = output.split('\n').find(line => /未能完成验证|cannot|notarget|E404|ETARGET|不存在/i.test(line))
      ?? `verify --upstream ${version} failed to complete (exit ${result.status})`
    throw new Error(`assembly failed: ${cause.slice(0, 140)}`)
  }
  const surfaces = new Set()
  for (const line of output.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('✗ [')) continue
    // 只剥离行尾的 ` @ file:line` 位置后缀（前后均有空白），绝不能误截 scoped 包名 `@deepseek-ai/...`
    surfaces.add(trimmed.replace(/\s+@\s+[^\n]+$/, '').trim())
  }
  return { exit: result.status, surfaces, output }
}

/** 给 worktree 挂 ref 并按锁文件执行 `--ignore-scripts` 独立安装依赖，
 *  避免主克隆 HEAD 的 node_modules 把新版新增包污染给历史提交。 */
function attachWorktree(repo, ref, dir) {
  const added = git(repo, ['worktree', 'add', '--detach', dir, ref])
  if (added.status !== 0) throw new Error(`worktree add ${ref} failed: ${String(added.stderr).trim().slice(0, 160)}`)
  const commands = installCommand(dir)
  if (commands.length === 0) return
  const notes = []
  for (const [bin, args] of commands) {
    // shell:true：npm/pnpm/yarn 在 Windows 均为垫片脚本，无 shell 直接 ENOENT。
    const result = spawnSync(bin, args, {
      encoding: 'utf8',
      timeout: 600_000,
      maxBuffer: CLI_MAX_BUFFER,
      cwd: dir,
      shell: true,
      env: { ...process.env, npm_config_ignore_scripts: 'true' },
    })
    if ((result.status ?? 1) === 0) return
    notes.push(`${bin} ${args.join(' ')} -> exit ${result.status ?? result.error?.code ?? result.signal}`)
  }
  throw new Error(`install at ${ref.slice(0, 8)} failed: ${notes.join('; ').slice(0, 160)} — cannot replay without local resolution for independent packages; prune or fix this history entry`)
}

/** 跑一个案例的三点矩阵。返回 { verdict, newSurfaces, fixed, details }。 */
function runCase(repo, from, to, dshFrom, dshTo, opts = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-hist-'))
  try {
    const pDir = join(workspace, 'P')
    const cDir = join(workspace, 'C')
    attachWorktree(repo, from, pDir)
    attachWorktree(repo, to, cDir)
    const verifyOpts = { recursive: opts.recursive, tsconfigs: opts.tsconfigs }
    const pAtFrom = verifyAt(pDir, dshFrom, verifyOpts)
    const pAtTo = verifyAt(pDir, dshTo, verifyOpts)
    const cAtTo = verifyAt(cDir, dshTo, verifyOpts)
    const newSurfaces = [...pAtTo.surfaces].filter(surface => !pAtFrom.surfaces.has(surface))
    const fixed = newSurfaces.filter(surface => cAtTo.surfaces.has(surface))
    const verdict = newSurfaces.length > 0 && fixed.length === 0 ? 'validated'
      : newSurfaces.length === 0 ? 'routine'
        : 'incomplete'
    return { verdict, newSurfaces, fixed, details: { pAtFrom: pAtFrom.exit, pAtTo: pAtTo.exit, cAtTo: cAtTo.exit } }
  } finally {
    // 先移除 worktree 内的 node_modules（独立安装目录或软链/junction），避免 Windows 下 git worktree remove 异常
    rmSync(join(workspace, 'P', 'node_modules'), { recursive: true, force: true })
    rmSync(join(workspace, 'C', 'node_modules'), { recursive: true, force: true })
    git(repo, ['worktree', 'remove', '--force', join(workspace, 'P')], { timeout: 30_000 })
    git(repo, ['worktree', 'remove', '--force', join(workspace, 'C')], { timeout: 30_000 })
    rmSync(workspace, { recursive: true, force: true })
  }
}

/* ---------------- discover：本地填表 ---------------- */
function discover() {
  const pluginsRoot = resolve(DSH_SEAM, '..', 'dsh-plugins')
  if (!existsSync(pluginsRoot)) {
    console.error(`discover mode expects local clones at ${pluginsRoot} (dsh-plugins/ next to dsh-seam/)`)
    process.exit(2)
  }
  const listPath = resolve(argValue('--list') ?? join(DSH_SEAM, 'ci', 'plugins.json'))
  const entryOptsByName = new Map()
  if (existsSync(listPath)) {
    try {
      const { plugins } = JSON.parse(readFileSync(listPath, 'utf8'))
      for (const entry of plugins ?? []) {
        if (typeof entry === 'string') continue
        const name = basename(entry.repo.replace(/\.git$/, ''))
        entryOptsByName.set(name, { recursive: entry.recursive, tsconfigs: entry.tsconfigs })
      }
    } catch { /* ignore */ }
  }
  const only = argValue('--only')?.split(',').map(s => s.trim()).filter(Boolean)
  const maxCommits = Number(argValue('--max') ?? 400)
  const candidates = []
  for (const name of readdirSync(pluginsRoot).sort()) {
    const repo = join(pluginsRoot, name)
    if (!existsSync(join(repo, '.git')) || (only !== undefined && !only.includes(name))) continue
    const entryOpts = entryOptsByName.get(name) ?? {}
    const chain = git(repo, ['rev-list', '--first-parent', '--max-count', String(maxCommits), 'HEAD'])
    if (chain.status !== 0) continue
    const commits = chain.stdout.trim().split('\n').filter(Boolean)
    const versionSets = new Map()
    const versionAt = ref => {
      if (!versionSets.has(ref)) versionSets.set(ref, dshVersionsAt(repo, ref))
      return versionSets.get(ref)
    }
    const pairs = []
    for (let index = 0; index + 1 < commits.length; index += 1) {
      const current = versionAt(commits[index])
      const parent = versionAt(commits[index + 1])
      if (current === null || parent === null || parent.size === 0) continue
      // 两端都必须 lockstep 单版本：过渡态（并存多个 dsh 版本）的取值不确定，
      // dshFrom/dshTo 会退化成 Set 的任意元素——跳过而非猜。
      if (current.size > 1 || parent.size > 1) continue
      if (![...current].every(version => parent.has(version))) {
        pairs.push({ to: commits[index], from: commits[index + 1], dshTo: [...current][0], dshFrom: [...parent][0] })
      }
    }
    if (pairs.length === 0) { console.log(`${name.padEnd(20)} (无适配提交对)`); continue }
    console.log(`${name.padEnd(20)} ${pairs.length} 个适配提交对，逐个回放…`)
    for (const pair of pairs) {
      const subject = git(repo, ['log', '-1', '--format=%s', pair.to]).stdout.trim().slice(0, 52)
      try {
        const outcome = runCase(repo, pair.from, pair.to, pair.dshFrom, pair.dshTo, entryOpts)
        const mark = outcome.verdict === 'validated' ? '★' : outcome.verdict === 'routine' ? '·' : '?'
        console.log(`  ${mark} ${pair.to.slice(0, 8)} ${pair.dshFrom} -> ${pair.dshTo}  ${subject}`)
        console.log(`     P@from=${outcome.details.pAtFrom} P@to=${outcome.details.pAtTo} C@to=${outcome.details.cAtTo}`
          + ` | NEW=${outcome.newSurfaces.length} FIXED=${outcome.fixed.length}`)
        for (const surface of outcome.newSurfaces.slice(0, 3)) console.log(`       + ${surface.slice(0, 100)}`)
        if (outcome.verdict === 'validated' || outcome.verdict === 'routine') {
          // 两类都可入库：detected（战果）/ routine（正确判兼容，误报回归的锚）
          candidates.push({
            repo: name, from: pair.from, to: pair.to, dshFrom: pair.dshFrom, dshTo: pair.dshTo,
            expect: outcome.verdict === 'validated' ? 'detected' : 'routine',
            note: subject,
          })
        }
      } catch (error) {
        console.log(`  ✖ ${pair.to.slice(0, 8)} ${pair.dshFrom} -> ${pair.dshTo}  回放失败: ${error.message.slice(0, 120)}`)
      }
    }
  }
  if (candidates.length > 0) {
    console.log(`\n=== 可入库候选（validated→expect detected / routine→expect routine）===`)
    console.log(JSON.stringify(candidates, null, 2))
  }
}

/* ---------------- check：CI 断言 ---------------- */
function check() {
  // C1 本仓依赖自愈（与 probe-corpus.mjs 顶部同构）：check 模式同样直接跑在
  // CI 检出上，typescript 缺位时 verify 的探针编译会静默回退到语料仓 pin 的
  // 版本（^7.0.2 无经典 Compiler API 或干脆不含）而崩；装不上就大声失败。
  if (!existsSync(join(DSH_SEAM, 'node_modules', 'typescript'))) {
    console.log('dsh-seam dependencies missing — running npm ci (pins the verified typescript toolchain)')
    const installed = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { encoding: 'utf8', timeout: 300_000, cwd: DSH_SEAM, shell: true })
    if ((installed.status ?? 1) !== 0) {
      console.error(`cannot install dsh-seam dependencies:\n${installed.stdout}\n${installed.stderr}`)
      process.exit(2)
    }
  }
  const listPath = resolve(argValue('--list') ?? join(DSH_SEAM, 'ci', 'plugins.json'))
  const reportPath = argValue('--report') === undefined ? null : resolve(argValue('--report'))
  const only = argValue('--only')?.split(',').map(s => s.trim()).filter(Boolean)
  const workspaceParent = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()
  const workspace = resolve(argValue('--workspace') ?? mkdtempSync(join(workspaceParent, 'dsh-histci-')))
  const { plugins } = JSON.parse(readFileSync(listPath, 'utf8'))
  const failures = []
  const rows = []
  for (const entry of plugins) {
    if (typeof entry === 'string' || entry.history === undefined) continue
    const name = basename(entry.repo.replace(/\.git$/, ''))
    if (only !== undefined && !only.includes(name)) continue
    const recursive = entry.recursive
    if (recursive !== undefined && typeof recursive !== 'boolean') {
      failures.push(`${name}: invalid recursive ${JSON.stringify(recursive)}`)
      continue
    }
    const tsconfigs = entry.tsconfigs
    if (tsconfigs !== undefined && (!Array.isArray(tsconfigs) || tsconfigs.length === 0 || tsconfigs.some(t => typeof t !== 'string' || !t.trim()))) {
      failures.push(`${name}: invalid tsconfigs ${JSON.stringify(tsconfigs)}`)
      continue
    }
    if (recursive === true && tsconfigs !== undefined) {
      failures.push(`${name}: recursive=true and tsconfigs are mutually exclusive`)
      continue
    }
    const repo = join(workspace, name)
    if (!existsSync(repo)) {
      mkdirSync(workspace, { recursive: true })
      // 历史回放需要完整历史（corpus 探测的 --depth 1 不够）
      const cloned = spawnSync('git', ['clone', entry.repo, repo], { encoding: 'utf8', timeout: 300_000 })
      if ((cloned.status ?? 1) !== 0) {
        const reason = String(cloned.stderr ?? cloned.error?.code ?? cloned.signal ?? '').trim().slice(0, 140)
        failures.push(`${name} [clone]: ${reason}`)
        rows.push([name, 'CLONE-FAILED', 'repo unreachable', '✖'])
        continue
      }
    }
    for (const [index, testCase] of entry.history.entries()) {
      const expect = testCase.expect ?? 'detected'
      if (expect !== 'detected' && expect !== 'routine') {
        failures.push(`${name}#${index}: unknown expect "${expect}" (use "detected" or "routine")`)
        continue
      }
      const expectErrors = testCase.expectErrors
      if (expectErrors !== undefined) {
        if (expect === 'routine') {
          failures.push(`${name}#${index}: routine case cannot set expectErrors`)
          continue
        }
        const validArray = Array.isArray(expectErrors)
          && expectErrors.length > 0
          && expectErrors.every(rule => rule !== null
            && typeof rule === 'object'
            && !Array.isArray(rule)
            && typeof rule.match === 'string'
            && rule.match.trim() !== ''
            && Number.isInteger(rule.count)
            && rule.count > 0)
        if (!validArray) {
          failures.push(`${name}#${index}: invalid expectErrors ${JSON.stringify(expectErrors)} (must be a non-empty array of { match: non-empty string, count: positive integer })`)
          continue
        }
        const seenMatches = new Set()
        let duplicateMatch = null
        for (const rule of expectErrors) {
          if (seenMatches.has(rule.match)) { duplicateMatch = rule.match; break }
          seenMatches.add(rule.match)
        }
        if (duplicateMatch !== null) {
          failures.push(`${name}#${index}: duplicate match "${duplicateMatch}" in expectErrors`)
          continue
        }
      }
      const label = `${name}#${index} ${testCase.dshFrom} -> ${testCase.dshTo} [${expect}]`
      for (const ref of [testCase.from, testCase.to]) {
        if (git(repo, ['cat-file', '-e', `${ref}^{commit}`]).status !== 0) {
          failures.push(`${label}: commit ${ref} not found — fixture rot (history rebase?)`)
        }
      }
      if (failures.some(f => f.startsWith(`${label}:`))) { rows.push([label, 'ROT', 'commit missing', '✖']); continue }
      try {
        const outcome = runCase(repo, testCase.from, testCase.to, testCase.dshFrom, testCase.dshTo, { recursive, tsconfigs })
        const baseOk = expect === 'detected' ? outcome.verdict === 'validated' : outcome.verdict === 'routine'
        const errorMismatches = []
        if (expectErrors !== undefined) {
          const counts = new Map(expectErrors.map(rule => [rule.match, 0]))
          const unmatched = []
          const ambiguous = []
          for (const surface of outcome.newSurfaces) {
            const matched = expectErrors.filter(rule => surface.includes(rule.match)).map(rule => rule.match)
            if (matched.length === 0) unmatched.push(surface)
            else if (matched.length > 1) ambiguous.push({ surface, matched })
            else counts.set(matched[0], (counts.get(matched[0]) ?? 0) + 1)
          }
          for (const rule of expectErrors) {
            const actual = counts.get(rule.match) ?? 0
            if (actual !== rule.count) {
              errorMismatches.push(`expected "${rule.match}" x${rule.count}, got x${actual}`)
            }
          }
          for (const surface of unmatched) {
            errorMismatches.push(`unmatched NEW surface: ${surface.slice(0, 140)}`)
          }
          for (const { surface, matched } of ambiguous) {
            errorMismatches.push(`ambiguous NEW surface (matched ${matched.join(', ')}): ${surface.slice(0, 140)}`)
          }
        }
        const ok = baseOk && errorMismatches.length === 0
        rows.push([label, ok ? 'PASS' : outcome.verdict.toUpperCase(),
          `NEW=${outcome.newSurfaces.length} FIXED=${outcome.fixed.length}`, ok ? '✓' : '✖'])
        if (!baseOk) {
          failures.push(`${label}: assertion deviated — expected ${expect}, got ${outcome.verdict}`
            + ` (NEW=${outcome.newSurfaces.length}, FIXED=${outcome.fixed.length})`)
          for (const surface of outcome.fixed) failures.push(`${label}: still broken after the fix: ${surface.slice(0, 120)}`)
        }
        if (errorMismatches.length > 0) {
          for (const mismatch of errorMismatches) failures.push(`${label}: ${mismatch}`)
          for (const surface of outcome.newSurfaces) failures.push(`${label}: actual NEW: ${surface.slice(0, 140)}`)
        }
      } catch (error) {
        rows.push([label, 'FAILED', error.message.slice(0, 60), '✖'])
        failures.push(`${label}: ${error.message.slice(0, 160)}`)
      }
    }
  }
  // C7：0 条案例命中 = 空回放——curated 断言一条都没执行，「全绿」会是空洞
  // 真值；与语料 runner 的 0 选择同语义，报错并 exit 2（问题空间外）。
  if (rows.length === 0 && failures.length === 0) {
    console.error(`no curated history cases matched (list: ${listPath}${only !== undefined ? `, --only: ${only.join(',')}` : ''}) — empty replay, nothing was asserted`)
    process.exit(2)
  }
  const lines = []
  lines.push('=== dsh-seam 历史适配回放（curated 断言） ===')
  for (const [label, verdict, detail, mark] of rows) lines.push(`${mark} ${label.padEnd(46)} ${verdict.padEnd(12)} ${detail}`)
  if (failures.length > 0) {
    lines.push(`\n${failures.length} failure(s):`)
    for (const failure of failures) lines.push(`  ✖ ${failure}`)
  }
  lines.push(failures.length === 0 ? '\nall curated history assertions hold' : '')
  const text = lines.filter(line => line !== '').join('\n')
  console.log(text)
  if (reportPath !== null) {
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, `${text}\n`)
  }
  if (failures.length > 0) process.exit(1)
}

if (process.argv.includes('--discover')) discover()
else check()
