#!/usr/bin/env node
/**
 * 独立检查插件的依赖清单：每份 coupling.json 都包含生成检查代码所需的信息。
 * 检查代码由 probeSpecsFromCoupling 自动生成，并在当前仓库已安装的
 * node_modules 上编译，不需要插件源码，也不挂载插件。无法通过编译确认的
 * 注入 ctx.* 服务和不透明 JsonValue 读取会按明确规则豁免；import 错误会
 * 映射回相应的 rootType。运行前需要执行 `npx tsc -p tsconfig.test.json`。
 *
 * 三态退出码（信号源归因）：exit 0 = 验证通过（含零依赖零耦合的显式 skip）；
 * exit 1 = 问题空间内契约违约（探针红 / ambient .d.ts 断裂 / rootType 漂移）；
 * exit 2 = 问题空间外未能完成验证（用法错误、输入门四查、白名单拦截、
 * 依赖环境缺失、引擎/编译器不可用）。多目标按 max（2 > 1 > 0）聚合。
 *
 * @module dsh-seam/scripts/verify-coupling
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 参数：`[--types-root <dir>] <coupling.json> [...]`。--types-root（design.md 2.5）
 *  把 DSH 系列包（@deepseek-ai/dsh 与 dsh-*）的类型解析锚点重定向到显式类型
 *  目录（目录形态与 node_modules 同构：其下有 @deepseek-ai/<pkg>/…），用于
 *  升级前评估“升到目标版本会坏哪里”；cordis 等独立包仍解析本地安装。 */
const files = []
let typesRootArgument
{
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--types-root') {
      typesRootArgument = args[index + 1]
      if (typesRootArgument === undefined || typesRootArgument === '' || typesRootArgument.startsWith('--')) {
        console.error('--types-root requires a directory argument')
        process.exit(2)
      }
      index += 1
    } else if (argument.startsWith('--')) {
      console.error(`unknown option for verify-coupling: ${argument} (only --types-root is accepted here)`)
      process.exit(2)
    } else {
      files.push(argument)
    }
  }
}
if (files.length === 0) { console.error('usage: verify-coupling.mjs [--types-root <dir>] <coupling.json> [...]'); process.exit(2) }
const rootOverride = process.env.DSH_SEAM_ROOT ?? process.env.DSH_LOG_ENHANCE_ROOT
const typesRoot = typesRootArgument === undefined ? undefined : resolve(process.cwd(), typesRootArgument)
if (typesRoot !== undefined && !existsSync(join(typesRoot, '@deepseek-ai'))) {
  console.error(`types-root ${typesRoot} contains no @deepseek-ai packages — nothing to verify against`)
  process.exit(2)
}

/** types-root 里 DSH 系列包的 name@version 清单（报告标注用，版本即被测版本）。 */
function dshSeriesVersions(typesRootDir) {
  const scopeDir = join(typesRootDir, '@deepseek-ai')
  const listed = []
  for (const entry of readdirSync(scopeDir).sort()) {
    if (entry !== 'dsh' && !entry.startsWith('dsh-')) continue
    try {
      const version = JSON.parse(readFileSync(join(scopeDir, entry, 'package.json'), 'utf8')).version
      listed.push(`@deepseek-ai/${entry}@${String(version ?? 'unknown')}`)
    } catch {
      listed.push(`@deepseek-ai/${entry}@unreadable`)
    }
  }
  return listed.join(', ')
}

async function loadEngine(rootHint) {
  // design.md §2.3.1：单仓检查优先加载插件包自身安装的 typescript，脱离插件仓
  // 或遇到尚未暴露经典 Compiler API 的 typescript@7.0.x（Go 原生重写版版本存根）
  // 时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核；若全部锚点均无
  // 经典 Compiler API 的 typescript，显式报错返回 exit 2。
  const anchors = [
    ...(rootHint !== undefined ? [pathToFileURL(join(rootHint, 'package.json')).href] : []),
    pathToFileURL(join(process.cwd(), 'package.json')).href,
    import.meta.url,
  ]
  const nativeStubs = new Set()
  let ts
  let tsUrl
  let tsPath
  for (const anchor of anchors) {
    try {
      const requireFrom = createRequire(anchor)
      const candidate = requireFrom('typescript')
      const resolvedPath = requireFrom.resolve('typescript')
      if (typeof candidate?.createProgram === 'function'
        && typeof candidate?.createSourceFile === 'function'
        && candidate?.SyntaxKind !== undefined) {
        ts = candidate
        tsPath = resolvedPath
        tsUrl = pathToFileURL(resolvedPath).href
        break
      }
      nativeStubs.add(`typescript@${String(candidate?.version ?? 'unknown')} (${resolvedPath})`)
    } catch {}
  }
  if (ts === undefined || tsUrl === undefined) {
    if (nativeStubs.size > 0) {
      console.error(`${[...nativeStubs].join(', ')}: this typescript has no classic Compiler API`
        + ' (required by the seam engine) — the native 7.x build ships only a version stub.'
        + ' Install the JS-based typescript (5.x/6.x) in this repository.')
      process.exit(2)
    }
    console.error('cannot locate package "typescript" to compile seam probes')
    process.exit(2)
  }
  const engineTsUrl = new URL('../tests/seam/engine.ts', import.meta.url)
  const engineTsPath = fileURLToPath(engineTsUrl)
  const engineTsMtime = existsSync(engineTsPath) ? statSync(engineTsPath).mtimeMs : 0
  const engineCandidates = [
    new URL('../dist-test/tests/seam/engine.js', import.meta.url),
    new URL('../tests/seam/engine.js', import.meta.url),
    new URL('../../dist-test/tests/seam/engine.js', import.meta.url),
    new URL('../tests/seam/engine.ts', import.meta.url),
  ]
  for (const candidate of engineCandidates) {
    const candidatePath = fileURLToPath(candidate)
    if (!existsSync(candidatePath)) continue
    // P2：预编译 .js 候选不得比源 engine.ts 陈旧，且其静态 import 'typescript'
    // 解析到的路径必须与插件优先锚点选出的 tsPath 一致，否则走动态转译重写 tsUrl。
    if (candidatePath.endsWith('.js') && engineTsMtime > 0) {
      try {
        if (statSync(candidatePath).mtimeMs < engineTsMtime) continue
      } catch {
        continue
      }
    }
    try {
      const candidateTsPath = createRequire(candidate.href).resolve('typescript')
      if (candidateTsPath !== tsPath) continue
    } catch {
      continue
    }
    try {
      return await import(candidate.href)
    } catch {}
  }
  if (!existsSync(engineTsPath)) {
    console.error('cannot locate seam engine (tests/seam/engine.js or tests/seam/engine.ts)')
    process.exit(2)
  }
  const rawSource = readFileSync(engineTsPath, 'utf8')
    .replace(/import\s+ts\s+from\s+['"]typescript['"]/g, `import ts from ${JSON.stringify(tsUrl)}`)
    .replace(/import\s+(?:type\s+)?\{[^}]*\}\s+from\s+['"]@deepseek-ai\/cordis['"]/g, 'class Context {}')
  for (const match of rawSource.matchAll(/^\s*import\s+(?!type\b)[^\n;]*?\bfrom\s+['"]([^'"]+)['"]/gm)) {
    const spec = match[1]
    if (!spec.startsWith('node:') && !spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('file://')) {
      throw new Error(`loadEngine cannot bundle unhandled runtime import '${spec}' from tests/seam/engine.ts; update verify-coupling.mjs`)
    }
  }
  const { outputText } = ts.transpileModule(rawSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  })
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-seam-engine-'))
  const tempMjs = join(tempDir, 'engine.mjs')
  writeFileSync(tempMjs, outputText)
  try {
    return await import(pathToFileURL(tempMjs).href)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

const resolvedRootHint = rootOverride !== undefined ? resolve(process.cwd(), rootOverride) : undefined
const { baseTypeNames, checkContract, findRepositoryRoot, probeSpecsFromCoupling } = await loadEngine(resolvedRootHint)
const root = resolvedRootHint ?? findRepositoryRoot(undefined, { requireCoupling: false })
const distTestDir = join(root, 'dist-test')
const hadDistTest = existsSync(distTestDir)

// ---- D7 白名单（原则 5 的读路径前置）：契约文本会被原样合成进探针 TS 代码 ----
//
// coupling.json 是外部输入，而它的包名、属性访问链、rootType 与判别字面量
// 都会直接拼进生成的探针源码（import 行、参数签名、成员访问、
// `=== '<literal>'` 比较）。引号/分号/换行/括号在这里既是非法形态也是
// 代码注入面，必须在进入引擎前以封闭白名单拦截——准入面与引擎实际合成
// 的形态一一对应：@deepseek-ai 包名（含深导入子路径）、`event:<事件>`
// 载荷键、点链标识符（含 `[]` 元素段）、判别字面量，以及 rootType 的
// 标识符/点链/泛型/联合与唯一的带引号形态 `import('pkg').Type`。
const PACKAGE_NAME_RE = /^@deepseek-ai\/[a-z0-9-]+(?:\/[a-zA-Z0-9._-]+)*$/
const EVENT_KEY_RE = /^event:[A-Za-z0-9@][A-Za-z0-9_./#:@-]*$/
const PATH_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\[\])?(?:\.[A-Za-z_$][A-Za-z0-9_$]*(?:\[\])?)*$/
const IMPORT_SPEC_RE = /^[@A-Za-z0-9_.~/-]+$/
const DISCRIMINANT_LITERAL_FORBIDDEN_RE = /['"`;(){}<>\n\r]/

/** rootType 白名单：返回 null = 放行；返回字符串 = 具体拒因。
 *  标识符/`.` 链/泛型实参/`|` 联合/`&` 交叉/`[]` 数组，外加唯一的
 *  `import('specifier').Type` 引号形态（引号只允许出现在这里）。 */
function rootTypeWhitelistError(rootType) {
  if (typeof rootType !== 'string') {
    return `rootType is ${rootType === null ? 'null' : Array.isArray(rootType) ? 'an array' : typeof rootType}, not a string`
  }
  let pos = 0
  const ws = () => { while (pos < rootType.length && /\s/.test(rootType[pos])) pos += 1 }
  const nameAt = () => /^[$_a-zA-Z][$_a-zA-Z0-9]*/.exec(rootType.slice(pos))?.[0] ?? null
  const atom = () => {
    ws()
    if (rootType.startsWith('import(', pos)) {
      pos += 'import('.length
      ws()
      const quote = rootType[pos]
      if (quote !== "'" && quote !== '"') return 'import(...) needs a quoted specifier'
      pos += 1
      const end = rootType.indexOf(quote, pos)
      if (end === -1) return 'import(...) specifier is not terminated'
      const specifier = rootType.slice(pos, end)
      pos = end + 1
      ws()
      if (rootType[pos] !== ')') return 'import(...) must close with )'
      pos += 1
      if (!IMPORT_SPEC_RE.test(specifier)) return `import('${specifier}') specifier contains characters outside a module specifier`
      ws()
      if (rootType[pos] !== '.') return 'import(...) must be followed by .Type'
      pos += 1
      ws()
    }
    const name = nameAt()
    if (name === null) return `expected a type name near '${rootType.slice(pos, pos + 16)}'`
    pos += name.length
    for (;;) {
      ws()
      if (rootType[pos] !== '.') break
      pos += 1
      ws()
      const part = nameAt()
      if (part === null) return `expected a name after '.' in '${rootType}'`
      pos += part.length
    }
    ws()
    if (rootType[pos] === '<') {
      pos += 1
      for (;;) {
        const nested = atom()
        if (nested !== null) return nested
        ws()
        if (rootType[pos] === ',') { pos += 1; continue }
        break
      }
      if (rootType[pos] !== '>') return `unclosed generic arguments in '${rootType}'`
      pos += 1
    }
    ws()
    while (rootType.startsWith('[]', pos)) { pos += 2; ws() }
    return null
  }
  const first = atom()
  if (first !== null) return first
  ws()
  while (rootType[pos] === '|' || rootType[pos] === '&') {
    pos += 1
    const next = atom()
    if (next !== null) return next
    ws()
  }
  return pos === rootType.length ? null : `unexpected text '${rootType.slice(pos, pos + 16)}' after a complete type`
}

/** 契约四张表（packages/fieldPaths/discriminants/augmentations）的白名单
 *  校验：返回拒因数组（空数组 = 全部放行）。augmentation 成员名/类型文本
 *  由引擎以 quote()/结构化方式合成，此处只校验目标包名。 */
function couplingWhitelistErrors(coupling) {
  const errors = []
  for (const section of ['packages', 'fieldPaths', 'discriminants', 'augmentations']) {
    const map = coupling[section]
    if (map === undefined || map === null) continue
    if (typeof map !== 'object' || Array.isArray(map)) {
      errors.push(`${section} must be an object, not ${Array.isArray(map) ? 'an array' : typeof map}`)
      continue
    }
    for (const [pkg, entries] of Object.entries(map)) {
      if (!PACKAGE_NAME_RE.test(pkg) && !EVENT_KEY_RE.test(pkg)) {
        errors.push(`${section} key ${JSON.stringify(pkg)} is not a whitelisted package name`
          + ' (expected @deepseek-ai/<pkg>[/subpath] or an event:<name> payload key)')
        continue
      }
      if (section !== 'fieldPaths' && section !== 'discriminants') continue
      if (typeof entries !== 'object' || entries === null) continue
      for (const [path, entry] of Object.entries(entries)) {
        if (path !== '' && !PATH_IDENT_RE.test(path)) {
          errors.push(`${section}[${JSON.stringify(pkg)}] path ${JSON.stringify(path)} is not a dotted identifier chain`)
          continue
        }
        if (section === 'fieldPaths') {
          const typeError = rootTypeWhitelistError(entry?.rootType)
          if (typeError !== null) errors.push(`fieldPaths[${JSON.stringify(pkg)}][${JSON.stringify(path)}].rootType: ${typeError}`)
        } else {
          for (const literal of Array.isArray(entry) ? entry : []) {
            if (typeof literal !== 'string' || DISCRIMINANT_LITERAL_FORBIDDEN_RE.test(literal)) {
              errors.push(`discriminants[${JSON.stringify(pkg)}][${JSON.stringify(path)}] literal`
                + ` ${JSON.stringify(literal)} contains code-synthesis characters (quotes/semicolons/newlines/brackets)`)
            }
          }
        }
      }
    }
  }
  return errors
}

/** 目标包四个依赖段里声明的全部 @deepseek-ai/* 包名（读不到清单 = 空表）。 */
function declaredDeepseekNames(packageRootDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRootDir, 'package.json'), 'utf8'))
    const names = []
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[section] ?? {})) {
        if (name.startsWith('@deepseek-ai/')) names.push(name)
      }
    }
    return names
  } catch {
    return [] // 无 package.json 或损坏：无声明可依据
  }
}

/** 目标包根的 package.json 对象（读不到 = null，准入按无清单处理）。 */
function readPackageManifest(packageRootDir) {
  try {
    return JSON.parse(readFileSync(join(packageRootDir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 统一 DSH 插件包准入（Q1-1，与 cli.mjs isPluginManifest 同规则）：四个依赖
 *  段声明任意 @deepseek-ai/* 包，或 package.json#dsh 宿主扩展声明对象（如
 *  dsh.client.inject / dsh.bundle.patch），或非空 engines.dsh 版本串。 */
function isPluginManifest(pkg) {
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg?.[section]
    if (deps === null || typeof deps !== 'object') continue
    for (const name of Object.keys(deps)) {
      if (name.startsWith('@deepseek-ai/')) return true
    }
  }
  if (pkg?.dsh !== null && typeof pkg?.dsh === 'object' && !Array.isArray(pkg?.dsh)) return true
  return typeof pkg?.engines?.dsh === 'string' && pkg.engines.dsh.trim() !== ''
}

let maxStatus = 0
let unexpectedFailure = null
try {
for (const argument of files) {
  const displayLabel = files.length === 1 && process.env.DSH_SEAM_LABEL !== undefined
    ? process.env.DSH_SEAM_LABEL
    : argument
  // 输入门（原则 8 / 批 3 G5 + A4 后半）：契约文件「存在、可解析、是
  // 对象、schema 受支持」四查必须先于一切环境判定——历史实现把依赖探测
  // 放在文件读取之前，「依赖未装 + 契约路径写错/schema 不受支持」会走
  // skip 分支 exit 0（外部 review 实测的假绿家族），裸读崩溃则是它的另一面。
  // 逐目标失败、汇总退出（原则 8：多目标按目标隔离）。
  const couplingPath = resolve(process.cwd(), argument)
  if (!existsSync(couplingPath)) {
    console.error(`${displayLabel}: file not found — pass a coupling.json produced by 'dsh-seam scan --write'`)
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  let coupling
  try {
    coupling = JSON.parse(readFileSync(couplingPath, 'utf8'))
  } catch (error) {
    console.error(`${displayLabel}: not valid JSON (${error instanceof Error ? error.message : 'parse error'}) — regenerate with 'dsh-seam scan --write'`)
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  // 第四查（A4 后半）：「可解析」只保证合法 JSON，不保证是契约对象。
  // 两层：身份（`null`/数组/原始值在 schemaVersion 读取或深处
  // Object.entries(undefined) 裸栈）+ 最低结构（`{}` 过身份检查、过
  // schema 缺省，死在结构消费点 engine 的 probeSpecsFromCoupling）。
  // fieldPaths 是契约类型的必备字段（engine.ts CouplingContract）；
  // `{"fieldPaths":{}}` 零字段契约仍合法（纯 JS 仓形态），不在此拦。
  const notContract = typeof coupling !== 'object' || coupling === null || Array.isArray(coupling)
    ? coupling === null ? 'null' : Array.isArray(coupling) ? 'array' : typeof coupling
    : typeof coupling.fieldPaths !== 'object' || coupling.fieldPaths === null
      ? 'object without fieldPaths'
      : null
  if (notContract !== null) {
    console.error(`${displayLabel}: valid JSON but not a coupling contract (${notContract}) — regenerate with 'dsh-seam scan --write'`)
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  if (coupling.schemaVersion !== undefined && coupling.schemaVersion !== 1) {
    console.error(`${displayLabel}: coupling.json schema version ${coupling.schemaVersion} 不受当前 dsh-seam 支持`
      + '（可识别版本 1）：用 dsh-seam scan --write 重新生成，或升级 dsh-seam')
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  // 第五查（D7）：代码合成白名单。契约文本会被拼进探针源码，任何越界
  // 字符都是注入面——契约不被接受，验证未发生（exit 2），逐条具名拒因。
  const whitelistErrors = couplingWhitelistErrors(coupling)
  if (whitelistErrors.length > 0) {
    console.error(`${displayLabel}: contract failed the code-synthesis whitelist (injection guard) — regenerate with 'dsh-seam scan --write'`)
    for (const error of whitelistErrors) console.error(`  ✖ ${error}`)
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  // L5（决策 15：目标单位 = 插件包根目录）：包根锚定 coupling.json 所在
  // 目录、且该目录确实是个包（自带 package.json）。进程 cwd 与
  // DSH_SEAM_ROOT 分别只是路径解析起点与 engine 定位根，都不能当包根——
  // 从 monorepo 仓根跑子包契约时，错位的 root 会让 ambient 收集范围落在
  // 仓根（L2a 断裂不可见）、探针以错误的模块语义编译（TS1287 假红）、
  // 零锚定提示读到仓根的 package.json。无 package.json 的落点（cli Level 0
  // 的临时目录、外部契约的旁路目录）回退全局 root，维持既有语义。
  const couplingDir = dirname(couplingPath)
  const packageRoot = existsSync(join(couplingDir, 'package.json')) ? couplingDir : root
  const packageManifest = readPackageManifest(packageRoot)
  const declaredNames = declaredDeepseekNames(packageRoot)
  const coupled = Object.keys(coupling.packages ?? {}).length > 0
    || Object.keys(coupling.fieldPaths ?? {}).length > 0
    || Object.keys(coupling.discriminants ?? {}).length > 0
    || Object.keys(coupling.augmentations ?? {}).length > 0
  // 统一准入（Q1-2，docs/target-discovery-exit2.md 场景 4）：目标既不是合法
  // DSH 插件包（四个依赖节无 @deepseek-ai/*、无 package.json#dsh / engines.dsh
  // 清单字段），契约里也无任何 @deepseek-ai/* 耦合面——这是完全无关的目录，
  // 像 git 一样拒绝：未能完成验证（exit 2），绝不走 skip 冒充绿色。
  if (!isPluginManifest(packageManifest) && !coupled) {
    console.error(`${displayLabel}: not a DSH plugin package (no @deepseek-ai/* dependencies, dsh/engines.dsh manifest fields, or coupling contract surfaces)`)
    maxStatus = Math.max(maxStatus, 2)
    continue
  }
  // npm-workspaces 提升布局：@deepseek-ai/* 可能装在 monorepo 根的
  // node_modules（插件包自身没有），与 analyze 侧同规则向上查找。
  // --types-root 生效时类型由显式目录提供，不再要求本地安装 @deepseek-ai/*。
  const nodeModulesBase = typesRoot !== undefined ? typesRoot : (() => {
    let dir = resolve(root)
    for (;;) {
      if (existsSync(join(dir, 'node_modules', '@deepseek-ai'))) return join(dir, 'node_modules')
      const parent = dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
  })()
  if (nodeModulesBase === null) {
    // 依赖环境门（docs/target-discovery-exit2.md 场景 3）：目标包声明了
    // @deepseek-ai/* 依赖、或契约本身记录了非空耦合（packages/fieldPaths/
    // discriminants/augmentations 任一非空）时，验证需要 @deepseek-ai 类型
    // 环境才能发生——缺装是 2.2.1 环境失守（exit 2），绝不是绿色 skip
    // （「声明了依赖却没验任何东西」的假阴性）。
    if (declaredNames.length > 0 || coupled) {
      console.error(`${displayLabel}: missing @deepseek-ai/* in node_modules — this target declares`
        + ` ${declaredNames.length} @deepseek-ai package(s) / holds a non-empty contract, but no dependency tree is installed;`
        + ' run npm install in the target repository, or pass --types-root <dir> to verify against an explicit types directory')
      maxStatus = Math.max(maxStatus, 2)
      continue
    }
    // Q1-3：零声明 + 零耦合 + 已过统一准入（package.json#dsh / engines.dsh
    // 纯清单形态，语料实证 dsh-nce）——本地没有 @deepseek-ai 类型环境也
    // 是合法的零静态类型探针插件：显式边界提示 + exit 0（需要的是运行时
    // 测试，静态类型契约不适用于该形态）。
    console.log(`${displayLabel}: 0/0 probes compile clean`
      + ' [no type-anchored surfaces: manifest/runtime-only coupling — the static type contract does not apply;'
      + ' runtime compatibility requires a runtime test]')
    continue
  }
  const specs = probeSpecsFromCoupling(coupling)
  /** Display name of a segment id: `pkg::path`（去掉 site 后缀与类别前缀）。 */
  const surfaceName = id => {
    const surface = id.replace(/^(?:field|discriminant):/, '')
    const separator = surface.lastIndexOf('::')
    const bare = (surface.slice(separator + 2).split('@')[0] ?? '')
    return `${surface.slice(0, separator)}::${bare}`
  }
  const { outcome } = checkContract({
    root: packageRoot, coupling, fieldSpecs: specs.fieldSpecs, discriminantSpecs: specs.discriminantSpecs,
    unverifiable: {}, implicitFragments: {}, implicitSeams: [], implicitRuns: {},
    inventoryFloors: { srcHooks: 0, testHooks: 0, fieldPathPackages: 0, discriminantPackages: 0 },
    ...(typesRoot !== undefined ? { typesRoot } : {}),
  })
  const verdict = { pass: 0, borrowed: 0, exempt: 0 }
  const report = []
  const borrowedBySurface = new Map()
  const exemptedBySurface = new Map()
  const recordDiagnostic = (map, key, entry) => {
    const existing = map.get(key)
    if (existing === undefined) map.set(key, { ...entry, count: 1 })
    else existing.count += 1
  }
  for (const problem of outcome.unattributed) {
    // An import-line error means a rootType names a member the package does
    // not export; map it back to the surfaces whose rootType derived it.
    const hit = /^TS(?:2305|2724): .*'"([^"]+)"' has no exported member (?:named )?'([^']+)'/.exec(problem)
    if (hit === null) {
      report.push(`unattributed diagnostic: ${problem}`)
      continue
    }
    let matched = false
    for (const [path, record] of Object.entries(coupling.fieldPaths?.[hit[1]] ?? {})) {
      if (baseTypeNames(record.rootType).includes(hit[2])) {
        matched = true
        report.push(`broken root type: ${hit[1]}::${path} — rootType '${record.rootType}' names '${hit[2]}', which the package does not export`)
      }
    }
    if (!matched) report.push(`unattributed diagnostic: ${problem}`)
  }
  for (const segment of outcome.segments) {
    if (segment.problems.length === 0) verdict.pass += 1
    else {
      // 借用/退化/豁免的判定由引擎 checkContract 单一计算（SegmentDisposition）；
      // 本脚本只做展示与计数——规则不再有两份实现。
      const disposition = segment.disposition
      const name = surfaceName(segment.id)
      if (disposition?.kind === 'borrowed') {
        recordDiagnostic(borrowedBySurface, `${name}::${disposition.signed ? 'signed' : 'unsigned'}`,
          { name, ...disposition, reason: 'TS2339' })
      } else if (disposition?.kind === 'exempt') {
        recordDiagnostic(exemptedBySurface, name, { name, ...disposition })
      } else if (disposition?.kind === 'regression') {
        report.push(`[anchored -> borrowed] ${name} — '${disposition.prop}' was anchored in coupling.json but is now missing on Context\n    ${segment.problems.join('\n    ')}`)
      } else {
        report.push(`${segment.title}\n    ${segment.problems.join('\n    ')}`)
      }
    }
  }
  const borrowed = [...borrowedBySurface.values()]
  const exempted = [...exemptedBySurface.values()]
  verdict.borrowed = borrowed.length
  verdict.exempt = exempted.length
  for (const key of outcome.unprobed) report.push(`unprobed (no spec, no exemption): ${key}`)
  for (const key of outcome.stale) report.push(`stale (spec without a coupling record): ${key}`)
  for (const problem of outcome.mismatched) report.push(`root-type drift: ${problem}`)
  // 零类型锚定面的显式提示（design.md 2.7）：裸的 `0/0 probes compile clean`
  // 会被读者（含插件作者本人）误读成「类型契约检查通过」，而实际含义是
  // 「声明了依赖但源码无显式 import/类型注解——类型契约不适用于该仓」
  // （纯 JS / manifest 注入形态，语料实证 dsh-media-desk）。声明数读仓库
  // 自己的 package.json（真相源）——coupling.packages 只在源码 import 时
  // 记录，纯 JS 仓恒为空，不能作为判定依据。提示为 advisory，不改变退出码。
  const declaredDshCount = declaredNames
    .filter(name => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')).length
  const zeroAnchorHint = outcome.segments.length === 0 && declaredDshCount > 0
    ? ` [no type-anchored surfaces: ${declaredDshCount} declared @deepseek-ai package(s) without explicit import/type usage — the type contract does not apply to pure-JS or manifest-injected coupling; runtime compatibility needs a runtime checker]`
    : ''
  // Q1-3 的另一半：零声明 + 零耦合、凭 package.json#dsh / engines.dsh 准入的
  // 纯清单插件在本地装有 @deepseek-ai/* 时（如 --types-root 或旁路安装），
  // 探针数同样是 0/0——判定行与 nodeModulesBase === null 分支同一显式提示。
  // （与 zeroAnchorHint 互斥：此处要求 declaredNames 为空。）
  const manifestOnlyHint = outcome.segments.length === 0 && declaredNames.length === 0 && !coupled
    ? ' [no type-anchored surfaces: manifest/runtime-only coupling — the static type contract does not apply; runtime compatibility requires a runtime test]'
    : ''
  const ambientDiagnostics = outcome.ambient ?? []
  console.log(`${displayLabel}: ${verdict.pass}/${outcome.segments.length} probes compile clean`
    + (verdict.borrowed > 0 ? `, ${verdict.borrowed} borrowed surface(s)` : '')
    + (verdict.exempt > 0 ? `, ${verdict.exempt} runtime-contract surface(s) exempt` : '')
    + (ambientDiagnostics.length > 0 ? `, ${ambientDiagnostics.length} ambient .d.ts diagnostic(s) (gating)` : '')
    + zeroAnchorHint
    + manifestOnlyHint
    + (typesRoot !== undefined ? ` [types-root: ${dshSeriesVersions(typesRoot)}]` : ''))
  for (const entry of borrowed) {
    const sites = entry.count > 1 ? ` (${entry.count} sites)` : ''
    const tag = entry.signed
      ? 'borrowed (signed via inject)'
      : 'borrowed (unsigned — add to inject, import provider, or exempt)'
    console.log(`  ~ ${tag}: ${entry.name} — ${entry.reason}${sites}`)
  }
  for (const entry of exempted) {
    const sites = entry.count > 1 ? ` (${entry.count} sites)` : ''
    console.log(`  ~ exempt: ${entry.name} — ${entry.reason}${sites}`)
  }
  // L2a ambient 诊断（决策 19 A1）：仓内 ambient `.d.ts` 引用上游已不存在的
  // 符号属于问题空间内的契约违约——可见且阻断，与 L2b（源码内 declare module
  // 断裂可见即红）裁决一致。真实语料回放确认无噪音误报后由 A0 升级。
  for (const problem of ambientDiagnostics) {
    report.push(`ambient .d.ts diagnostic: ${problem}`)
  }
  for (const line of report) console.log(`  ✖ ${line}`)
  // 单目标状态：report 非空（探针红 / ambient 断裂 / rootType 漂移）= 问题
  // 空间内违约（1）；输入门/白名单/环境失守在上面已直接计入 2。
  if (report.length > 0 || ambientDiagnostics.length > 0) maxStatus = Math.max(maxStatus, 1)
}
} catch (error) {
  // 意外异常 = 验证未能完成（问题空间外），不是任何契约裁决——具名报错，
  // 计入 2。退出码延后到 finally 清理之后统一生效，保持工作区零残留。
  unexpectedFailure = error
} finally {
  if (!hadDistTest && existsSync(distTestDir)) {
    try {
      if (readdirSync(distTestDir).length === 0) rmSync(distTestDir, { recursive: true, force: true })
    } catch {}
  }
}
if (unexpectedFailure !== null) {
  console.error(`verify-coupling: unexpected failure — ${unexpectedFailure instanceof Error ? unexpectedFailure.message : String(unexpectedFailure)}`)
  process.exit(2)
}
process.exit(maxStatus)
