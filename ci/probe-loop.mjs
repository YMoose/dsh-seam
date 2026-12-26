#!/usr/bin/env node
/**
 * probe-loop.mjs — 按接入级别探测单个插件仓（真实 DSH 插件仓回归 dsh-seam 工具链）。
 *
 * 两个入口共用同一实现（单一事实源，断言语义不漂移）：
 *   - 本地：dsh-plugins/probe-dsh-seam.mjs（薄包装，readdir 发现本地克隆，永不进 Git）
 *   - CI：  ci/probe-corpus.mjs + .github/workflows/corpus-probe.yml
 *          （按 ci/plugins.json 的 { repo, level } clone → --ignore-scripts 安装 → 逐仓探测）
 *
 * Level 0（零接入第三方仓）执行六步闭环：
 *   1. 零写入 verify——记录基线结果（绿/红都是有效观测，不判失败）
 *   2. scan --write 补戳元数据——schemaVersion/generator/generatedAt 齐全
 *   3. 幂等——第二次 --write 输出 unchanged 且文件字节不变
 *   4. scan --check 漂移门禁绿
 *   5. verify 读戳记后的文件——结果与第 1 步基线完全一致
 *   6. 恢复原状——删掉测试期间新建的所有 coupling.json，git 脏文件数回到探测前
 *
 * Level 1/2（接入者仓）只读断言：契约在案+戳记齐全+scan --check 门禁，verify 为观测；
 * Level 2 另校验已同步的 scripts/dsh-seam.mjs 与 tests/seam/index.mjs 在案。
 *
 * 失败语义：第三方仓红脸 = 观测；只有上述我方断言、复原失败或「声明级别与实际
 * 状态不符」才计为 failure。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, dirname } from 'node:path'
import { expandWorkspaces, workspacePatterns } from '../payload/scripts/lib/locate.mjs'
import { isPluginManifest, readManifest, upstreamDependencies } from '../payload/scripts/lib/package-json.mjs'

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/
const PROVENANCE = /^(?:\d+\.\d+\.\d+(?:[-+].+)?|ref:[0-9a-f]{7,40}|unknown)$/

/** 校验一份 coupling.json 的溯源戳记；返回错误消息或 null。 */
function stampedProblems(file, repo) {
  try {
    const stamped = JSON.parse(readFileSync(file, 'utf8'))
    const label = relative(repo, file)
    if (stamped.schemaVersion !== 2) return `${label}: schemaVersion=${String(stamped.schemaVersion)}`
    if (!PROVENANCE.test(stamped.generator?.dshSeam ?? '')) return `${label}: generator.dshSeam=${String(stamped.generator?.dshSeam)}`
    if (typeof stamped.generator?.typescript !== 'string' || stamped.generator.typescript === '') return `${label}: generator.typescript missing`
    if (!ISO.test(stamped.generatedAt ?? '')) return `${label}: generatedAt=${String(stamped.generatedAt)}`
    return null
  } catch (error) {
    return `${relative(repo, file)}: unreadable (${error.message})`
  }
}

const VERDICT_LINE_RE = /^(?:[✓!]\s+(?:单独编译通过|无 TypeScript 源码耦合面|独立 \.d\.ts 检查通过|装配层检查通过)|✗\s+\[)/

function extractVerdictLines(text) {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => VERDICT_LINE_RE.test(line))
}

function summarizeVerdict(text) {
  const lines = extractVerdictLines(text)
  return lines.join(' | ') || '(no verdict line)'
}

/** 与工具链同规则：从插件仓根向上找最近的 node_modules/@deepseek-ai。 */
export function hasDshDeps(root) {
  let dir = resolve(root)
  for (;;) {
    if (existsSync(join(dir, 'node_modules', '@deepseek-ai'))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** 按锁文件识别包管理器并给出候选安装命令（一律 --ignore-scripts；corpus
 *  探测与 probe-history 的 check 模式共用，保证两种 runner 环境同构）。 */
export function installCommand(repo) {
  if (existsSync(join(repo, 'pnpm-lock.yaml'))) return [['pnpm', ['install', '--frozen-lockfile', '--ignore-scripts']], ['pnpm', ['install', '--ignore-scripts']]]
  if (existsSync(join(repo, 'yarn.lock'))) return [['yarn', ['install', '--frozen-lockfile', '--ignore-scripts']], ['yarn', ['install', '--ignore-scripts']]]
  if (existsSync(join(repo, 'package.json'))) return [['npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund']]]
  return []
}

/** workspace 插件子包判定：直接复用 payload/scripts/lib/locate.mjs 与
 *  package-json.mjs（单一事实源，完整支持 ** / 中间通配 / !排除 / 流式 YAML /
 *  去重与统一三项插件准入）；存在「非根」插件子目录时才走 --recursive，
 *  根单包仓（含 `packages: ['.']` 反爬升写法）仍按单根探测。 */
export function workspacePluginDirs(repo) {
  const rootAbs = resolve(repo)
  let patterns
  try {
    patterns = workspacePatterns(rootAbs)
  } catch {
    return []
  }
  if (patterns.length === 0) return []
  let candidates
  try {
    candidates = expandWorkspaces(rootAbs, patterns)
  } catch {
    return []
  }
  return candidates.filter(dir => {
    if (resolve(dir) === rootAbs) return false
    try {
      return isPluginManifest(readManifest(dir))
    } catch {
      return false
    }
  })
}

/** 收集 repo 下所有 coupling.json 绝对路径（跳过 node_modules/.git）。 */
export function couplingFiles(repo) {
  const found = []
  const walk = dir => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.name === 'coupling.json') found.push(abs)
    }
  }
  walk(repo)
  return found.sort()
}

export function gitDirty(dir) {
  return spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
    .stdout.split('\n').filter(line => line.trim() !== '').length
}

/** 单次 CLI 调用的时间与输出缓冲上限。大 workspace 的零配置 verify 在 12 核本机实测约 160–260 秒，
 *  CI runner 更慢；放宽至 1200 秒与 32 MiB 缓冲，避免收尾阶段被误杀。 */
const CLI_TIMEOUT_MS = 1_200_000
const CLI_MAX_BUFFER = 32 * 1024 * 1024

function describeAbort(aborted) {
  return aborted === 'ETIMEDOUT'
    ? `ETIMEDOUT；单次调用上限 ${CLI_TIMEOUT_MS / 1000} 秒`
    : aborted
}

function run(cli, args, cwd) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: CLI_MAX_BUFFER,
    cwd,
  })
  // error.code 或 status 为 null = 进程未正常退出（超时 ETIMEDOUT、输出超限 ENOBUFS 或被信号杀死），记下原因供调用方判定
  const aborted = r.error?.code ?? (r.status === null ? (r.signal ?? 'unknown') : null)
  return { status: r.status, out: `${r.stdout ?? ''}\n${r.stderr ?? ''}`, aborted }
}

/**
 * 对单个插件仓按接入级别探测。
 * @param {0|1|2} level 语料声明的接入级别（0=零配置未接入仓，1=单文件契约模式仓，2=测试套件模式仓）：
 *   0 = 零接入第三方仓 → 六步闭环（write→幂等→门禁→基线一致→复原删除）
 *   1 = 已提交 coupling.json → 契约在案+戳记断言+只读漂移门禁；verify 为观测
 *   2 = 测试套件模式仓 → L1 全部 + --implicit 门禁 + 同步的 scripts/dsh-seam.mjs 与 tests/seam/index.mjs 在案
 * @param {{ recursive?: boolean, tsconfigs?: string[] }} [options]
 *   - `recursive`：显式覆盖是否走 `--recursive`（用于根本身是主插件、但 `pnpm-workspace.yaml` 含内部子包的仓，如 `dsh-TUI`）
 *   - `tsconfigs`：单包模式下显式传入的一组 `--tsconfig` 路径（用于存在未挂入 `references` 的独立前端配置的仓）
 * 声明级别与实际状态不符（如声明 L≥1 却无提交契约）计为 failure（配置诚实性检查）。
 * @returns {{ row: [string, string, string, string], failures: string[], notes: string[] }}
 */
export function probeRepo(repo, cli, level = 0, options = {}) {
  return level >= 1 ? probeAdopted(repo, cli, level, options) : probeUnadopted(repo, cli, options)
}

function buildTsconfigArgs(tsconfigs) {
  return Array.isArray(tsconfigs) && tsconfigs.length > 0
    ? tsconfigs.flatMap(file => ['--tsconfig', file])
    : []
}

/** Level 1/2（接入者仓）：只读断言为主，绝不写入或删除任何文件。 */
function probeAdopted(repo, cli, level, options = {}) {
  const name = basename(repo)
  const failures = []
  const notes = []
  const tsconfigArgs = buildTsconfigArgs(options.tsconfigs)

  // 1. 契约在案 + 戳记元数据齐全
  const couplingPath = join(repo, 'coupling.json')
  if (!existsSync(couplingPath)) {
    failures.push(`${name} [L${level}]: no committed coupling.json — declared level is overstated`)
    return { row: [name, 'FAILED', `L${level} without committed coupling.json`, '✖'], failures, notes }
  }
  const stamped = stampedProblems(couplingPath, repo)
  if (stamped !== null) failures.push(`${name} [coupling.json]: ${stamped}`)

  // 2. 只读漂移门禁：提交在案的契约必须与源码一致（改源码忘更契约在此暴露）。
  //    Level 2（测试套件模式）同时开启隐含依赖门禁（--implicit）。
  const check = run(cli, level >= 2
    ? ['scan', '--root', repo, '--check', '--implicit', ...tsconfigArgs]
    : ['scan', '--root', repo, '--check', ...tsconfigArgs])
  if (check.aborted !== null) {
    failures.push(`${name} [scan --check${level >= 2 ? ' --implicit' : ''}]: 进程被中止（${describeAbort(check.aborted)}）`)
  } else if (check.status !== 0 || !/与源码同步/.test(check.out)) {
    failures.push(`${name} [scan --check${level >= 2 ? ' --implicit' : ''}]: exit=${check.status} ${check.out.slice(0, 200)}`)
  }

  // 3. verify：结果为观测；进程被中止或 exit 2 = 前置失守（未能完成验证），硬失败。
  const verified = run(cli, ['verify', '--repo', repo, ...tsconfigArgs])
  const verifyLine = verified.aborted !== null ? 'verify aborted' : summarizeVerdict(verified.out)
  if (verified.aborted !== null) {
    failures.push(`${name} [verify]: verify 被中止（${describeAbort(verified.aborted)}）`)
  } else if (verified.status === 2) {
    failures.push(`${name} [verify]: exit=2（前置失守：装配/npm/网络或 0 目标空跑，非契约观测） ${verified.out.slice(0, 200)}`)
  } else if (verified.status !== 0) {
    notes.push(`verify exit=${verified.status}（观测）`)
  }

  // 4. Level 2 专属：验证脚本与 DSH 耦合面测试库已同步在案
  let level2 = ''
  if (level >= 2) {
    const hasScript = existsSync(join(repo, 'scripts', 'dsh-seam.mjs'))
    const hasSeamLib = existsSync(join(repo, 'tests', 'seam', 'index.mjs'))
    if (!hasScript || !hasSeamLib) {
      failures.push(`${name} [L2]: missing synced payload (${!hasScript ? 'scripts/dsh-seam.mjs ' : ''}${!hasSeamLib ? 'tests/seam/index.mjs' : ''}) — declared level is overstated`)
    } else {
      level2 = 'synced ✓, '
    }
  }

  const mark = failures.length === 0 ? '✓' : '✖'
  return {
    row: [name, `probed-L${level}`, `${level2}${verifyLine}`, mark],
    failures,
    notes,
  }
}

/** Level 0（零接入仓）：六步闭环（write→幂等→门禁→基线一致→复原删除）。 */
function probeUnadopted(repo, cli, options = {}) {
  const name = basename(repo)
  const failures = []
  const notes = []

  // 与主工具统一插件包准入与逐目标依赖检查对齐：
  // 1. 先定位合法插件目标（workspace 子包集合，或单包根；支持 options.recursive 显式覆盖）；
  //    既无插件子包也不满足 isPluginManifest 的普通非插件目录显式记 skip；
  // 2. 逐个插件目标检查：仅当目标声明了 @deepseek-ai/* 依赖且从该目标根向上找不到
  //    node_modules/@deepseek-ai 时记 skip（兼顾非 hoist monorepo 与纯清单 0/0 插件）。
  const wsPlugins = options.recursive === false ? [] : workspacePluginDirs(repo)
  const recursive = options.recursive ?? (wsPlugins.length > 0)
  const tsconfigArgs = buildTsconfigArgs(options.tsconfigs)
  if (recursive && tsconfigArgs.length > 0) {
    failures.push(`${name} [config]: recursive 与 tsconfigs 互斥`)
    return { row: [name, 'FAILED', 'invalid config', '✖'], failures, notes }
  }
  let targets = wsPlugins
  if (!recursive) {
    let rootManifest
    try {
      rootManifest = readManifest(repo)
    } catch {
      return { row: [name, 'skip', 'not a DSH plugin package (missing or invalid package.json)', '—'], failures, notes }
    }
    if (!isPluginManifest(rootManifest)) {
      return { row: [name, 'skip', 'not a DSH plugin package', '—'], failures, notes }
    }
    targets = [repo]
  } else if (targets.length === 0) {
    return { row: [name, 'skip', 'no workspace DSH plugin packages found', '—'], failures, notes }
  }

  for (const targetDir of targets) {
    let manifest
    try {
      manifest = readManifest(targetDir)
    } catch {
      continue
    }
    if (upstreamDependencies(manifest).size > 0 && !hasDshDeps(targetDir)) {
      return { row: [name, 'skip', 'missing node_modules/@deepseek-ai — L0 closed loop does not apply', '—'], failures, notes }
    }
  }

  const verifyArgs = recursive
    ? ['verify', '--repo', repo, '--recursive']
    : ['verify', '--repo', repo, ...tsconfigArgs]
  const baseline = run(cli, verifyArgs)
  const resultOf = text => summarizeVerdict(text)

  // 基线进程被中止时裁决可能只写到一半：判基线不可用，不能带进第 5 步与戳记后的 verify 比较。
  if (baseline.aborted !== null) {
    failures.push(`${name} [baseline]: 基线 verify 被中止（${describeAbort(baseline.aborted)}），基线不可用`)
    return { row: [name, 'FAILED', 'baseline verify', '✖'], failures, notes }
  }
  // C4 三态门（基线侧）：exit 2 或输出无裁决行 = 装配/环境失守，不是绿/红观测。
  if (baseline.status === 2 || extractVerdictLines(baseline.out).length === 0) {
    failures.push(`${name} [baseline]: exit=${baseline.status}（前置失守或无裁决行，基线不可用） ${baseline.out.slice(0, 200)}`)
    return { row: [name, 'FAILED', 'baseline verify', '✖'], failures, notes }
  }

  const scanArgs = extra => recursive
    ? ['scan', '--root', repo, ...extra, '--recursive']
    : ['scan', '--root', repo, ...extra, ...tsconfigArgs]
  const couplingFilesBefore = new Set(couplingFiles(repo))
  const dirtyBefore = gitDirty(repo)
  let step = 'baseline'
  try {
    step = 'scan --write'
    const write1 = run(cli, scanArgs(['--write']))
    if (write1.aborted !== null) throw new Error(`进程被中止（${describeAbort(write1.aborted)}）`)
    if (write1.status !== 0 || !/已写入 coupling\.json|已是最新/.test(write1.out)) throw new Error(`exit=${write1.status} ${write1.out.slice(0, 200)}`)
    const stampedFiles = couplingFiles(repo)
    if (stampedFiles.length === 0) throw new Error('scan --write produced no coupling.json')
    for (const file of stampedFiles) {
      const problem = stampedProblems(file, repo)
      if (problem !== null) throw new Error(problem)
    }

    // 3. 幂等（recursive：全部 coupling.json 字节不变）
    step = 'idempotent --write'
    const snapshot = new Map(couplingFiles(repo).map(file => [file, readFileSync(file, 'utf8')]))
    const mtimes = new Map([...snapshot.keys()].map(file => [file, statSync(file).mtimeMs]))
    const write2 = run(cli, scanArgs(['--write']))
    if (write2.aborted !== null) throw new Error(`进程被中止（${describeAbort(write2.aborted)}）`)
    if (write2.status !== 0 || !/已是最新/.test(write2.out)) throw new Error(`exit=${write2.status} ${write2.out.slice(0, 200)}`)
    for (const [file, content] of snapshot) {
      if (readFileSync(file, 'utf8') !== content) throw new Error(`second write changed ${relative(repo, file)}`)
      if (statSync(file).mtimeMs !== mtimes.get(file)) notes.push(`${relative(repo, file)}: mtime moved despite unchanged content (cosmetic)`)
    }

    // 4. 漂移门禁
    step = 'scan --check'
    const check = run(cli, scanArgs(['--check']))
    if (check.aborted !== null) throw new Error(`进程被中止（${describeAbort(check.aborted)}）`)
    const gateOk = check.status === 0 && (recursive
      ? /recursive scan 汇总/.test(check.out)
      : /与源码同步/.test(check.out))
    if (!gateOk) throw new Error(`exit=${check.status} ${check.out.slice(0, 200)}`)

    // 5. 读戳记文件的 verify 必须与零写入基线一致
    step = 'verify stamped'
    const after = run(cli, verifyArgs)
    if (after.aborted !== null) {
      throw new Error(`stamped verify 被中止（${describeAbort(after.aborted)}）`)
    }
    if (after.status === 2 || extractVerdictLines(after.out).length === 0) {
      throw new Error(`stamped verify produced no verdict line (exit ${after.status}): ${after.out.slice(0, 200)}`)
    }
    if (after.status !== baseline.status || resultOf(after.out) !== resultOf(baseline.out)) {
      throw new Error(`stamped verify diverged from baseline:\n  baseline: exit=${baseline.status} ${resultOf(baseline.out)}\n  stamped:  exit=${after.status} ${resultOf(after.out)}`)
    }
    return { row: [name, recursive ? 'probed*' : 'probed', resultOf(after.out), '✓'], failures, notes }
  } catch (error) {
    failures.push(`${name} [${step}]: ${error.message}`)
    return { row: [name, 'FAILED', `${step}: ${error.message.slice(0, 60)}`, '✖'], failures, notes }
  } finally {
    // 6. 恢复原状（无论如何都执行）：删掉测试期间新建的所有 coupling.json
    for (const file of couplingFiles(repo)) {
      if (!couplingFilesBefore.has(file)) rmSync(file)
    }
    const dirtyAfter = gitDirty(repo)
    if (dirtyAfter !== dirtyBefore) failures.push(`${name} [restore]: dirty ${dirtyBefore} -> ${dirtyAfter}（工作区未复原）`)
  }
}
