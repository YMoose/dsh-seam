# dsh-seam

**DSH（DeepSeek Harness）插件上游兼容性检查工具——从源码自动提取插件对宿主依赖的真实调用契约，静态验证跨版本接口兼容性并暴露隐式耦合风险**

`dsh-seam` 扫描插件源码实际用到的上游字段、事件 hook 与注入服务，生成契约数据（`coupling.json`）并对照目标依赖版本逐项验证；同时提供上游依赖组同步升级与 `engines.dsh` 版本兼容范围校验。支持零配置直接运行，无需向仓库写入文件，也无需安装任何额外依赖：

```sh
# 零配置快速检查（不向仓库写入任何文件，直接验证当前仓库与已安装 DSH 依赖的兼容性）
npx github:YMoose/dsh-seam#v0.1.0 verify --repo .
```

典型输出：

```text
scanned /path/to/plugin (ephemeral, 0 files written): 14 package(s), 3 src hook(s), 29 field path(s)
/path/to/plugin (ephemeral): 28/29 probes compile clean, 1 borrowed surface(s)
  ~ borrowed (signed via inject): @deepseek-ai/cordis::skills — TS2339 (2 sites)
  ✖ [auto/field] @deepseek-ai/dsh-agent :: session (at src/observer.ts:167)
    TS2322: Type 'Session | undefined' is not assignable to type 'Session'.
```

---

## 目录

1. [核心设计思想](#1-核心设计思想)
2. [CLI 命令与同步文件速查](#2-cli-命令与同步文件速查)
3. [渐进式接入指南（零配置 / 单文件契约 / 受管套件）](#3-渐进式接入指南零配置--单文件契约--受管套件)
4. [模块划分与功能架构](#4-模块划分与功能架构)
5. [检查边界与职责划分](#5-检查边界与职责划分)
6. [本仓库开发与设计文档](#6-本仓库开发与设计文档)

---

## 1. 核心设计思想

`dsh-seam` **按插件的实际调用来生成并验证上游接口契约**（即消费方驱动契约测试）。工具链围绕四项机制设计，分别解决仅靠插件自身 `tsc --noEmit` 与常规依赖更新工具（Renovate / Dependabot）无法覆盖的问题：

1. **从源码提取真实调用契约，并检查未受空值保护的字段是否被改为空值**（[problem-scope.md §2.2](docs/problem-scope.md#22-tsc-编译层静态模块寻址与类型契约编译期--tsc-compiler-api-管辖)、[design.md §2.2.2](docs/design.md#222-提取插件包数据)、[§2.3.2](docs/design.md#232-执行裁决)）
   不维护手写的上游接口列表，而是调用 TypeScript 编译器对插件生产源码与仓内手写独立 `.d.ts` 构建隔离的 `ts.Program`，结合 AST 语法树遍历与 `TypeChecker` 类型分析（对比各属性读取位置在控制流收窄后的类型与声明类型），直接提取插件实际读取的字段路径、注册的事件 hook、前置类型收窄守卫与未受空值保护直接读取的非空约束（`pin: true`）；验证时生成 `Exclude<T, null | undefined>` 非空类型检查并等强重放前置守卫条件。所有非阻断边界项均在终端逐条具名列出，不设静默 `// ignore` 注释。
2. **以契约数据（`coupling.json`）交接「收集数据」与「执行验证」，支持脱离插件源码独立验证**（[design.md §2.1](docs/design.md#21-契约数据couplingjson)、[§2.3](docs/design.md#23-执行验证)）
   将从单个插件包提取的三层宿主插件耦合数据与环境装配/版本溯源数据保存为结构化契约数据（`coupling.json`）；验证时在内存中合成为等价 TypeScript 探针并构造隔离 `ts.Program` 编译验证。无需克隆并配齐完整插件构建环境，仅凭契约数据（`coupling.json`）就能在任意目标版本的上游类型环境（`--upstream` / `--types-root`）上快速完成验证。
3. **区分五层类型来源与双 `ts.Program` 隔离编译，分类裁决不误报**（[problem-scope.md §2.2.2](docs/problem-scope.md#222-编译期类型接触面的来源)、[§2.2.3](docs/problem-scope.md#223-在插件仓直接跑原生-tsc无法覆盖的问题)、[design.md §2.3.2](docs/design.md#232-执行裁决)）
   探针编译 `ts.Program`（`skipLibCheck: true`）仅装载生产代码显式导入（L1）与仓内接口扩展（L2），防止非生产文件或间接依赖污染全局 `Context` 作用域，并在编译报 `TS2339` 时对照基准锚定状态（`SegmentDisposition`）区分非阻断的跨插件服务借用（L3–L4，`~ borrowed`）与阻断性的上游删字段（`[anchored -> borrowed]`，`exit 1`）；仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck` 并按文件路径过滤外部 `node_modules` 诊断）单独检出插件手写声明文件的内部引用断裂（`exit 1`）；主动绕过静态类型检查的写法（L0，如 `as` 类型断言、`: any`、`: string` 字面量拓宽、无结构 `JsonValue` 读取）归入隐含依赖嫌疑清单（`implicitSuspects`）移交 Cordis 运行层。
4. **严格划分三态退出码契约，零第三方依赖分发并配套装配层校验**（[problem-scope.md §1](docs/problem-scope.md#1-dsh-插件现况)、[§2.1](docs/problem-scope.md#21-装配层包清单与依赖树装配进-tsc-之前)、[design.md §1](docs/design.md#1-问题空间与工具结果空间边界--工具行为契约)、[AGENTS.md](AGENTS.md)）
   严格区分问题空间内裁决（`exit 0` 兼容、`exit 1` 不兼容/契约违约）与问题空间外未能完成验证（`exit 2` 参数/输入文件非法、未定位到插件包、缺 `node_modules` 或网络/编译器环境失守，多目标按 `2 > 1 > 0` 最大值聚合）。工具代码不含特定插件业务规则，通过 GitHub Tag 支持直接运行与单向同步受管文件两种方式，不在插件仓 `package.json` 引入额外 npm 依赖；同时在装配层提供 `@deepseek-ai/dsh-*` 依赖组同版对齐、包内容哈希（`integrity`）重发比对、`engines.dsh` 准入校验及 `dsh.client.inject` 模块存在性探测。

---

## 2. CLI 命令与同步文件速查

### 2.1 CLI 命令速查

```text
usage: dsh-seam <command> [options]
```

| 使用方式 | 命令与参数 | 功能说明 |
| --- | --- | --- |
| **直接运行** | `scan [--root <dir>] [--write \| --check \| --json] [--recursive]` | 扫描源码依赖面与潜在隐含依赖；默认打印 Markdown 报告，`--write` 写入契约数据（`coupling.json`），`--check` 校验契约数据（`coupling.json`）是否漏更新（受管套件模式下核对隐含依赖是否已认领），`--recursive` 统一解析 `package.json#workspaces` 与 `pnpm-workspace.yaml` 对 workspace 内全部插件子包逐个执行并按 `2 > 1 > 0` 汇总退出码 |
| **直接运行** | `verify [--repo <dir>] [<coupling.json> ...] [--recursive] [--types-root <dir> \| --upstream <ver\|tag>]` | 生成内存探针并通过双 `ts.Program` 隔离编译验证契约兼容性（同时校验仓内手写独立 `.d.ts` 内部引用完整性）；若仓库内尚无契约数据（`coupling.json`），则在内存中直接完成数据收集与验证；`--recursive` 逐个验证 workspace 插件子包；`--types-root` 把上游 `.d.ts` 锚定到显式目录（离线），`--upstream <版本号\|tag>` 从 npm 包仓库（npm registry）按同版本（lockstep）拉取 `@deepseek-ai/dsh-*` 并与本地已安装的 `@deepseek-ai/cordis` 等基础框架包拼装混合符号链接树（开启 `preserveSymlinks`），同时探测 `package.json#dsh.client.inject` 引用包在 npm 包仓库（npm registry）中的存在性 |
| **直接运行** | `bump [--root <dir>] [--check \| --print-only] [--keep-floor]` | 检查（`--check`）或统一升级 `@deepseek-ai/dsh-*` 依赖组与 `engines.dsh` 版本范围 |
| **直接运行** | `compat [--root <dir>] [--manifest <package.json>]` | 调用 `@deepseek-ai/dsh-app-boot` 官方接口校验 `engines.dsh` 版本兼容范围配置是否正确 |
| **直接运行** | `baseline [--root <dir>]` | 提取 `node_modules` 中已安装 `@deepseek-ai/*` 的版本与 `integrity` 哈希写入 `baseline.json` |
| **仓库同步** | `sync [--into <consumerDir>] [--source <thisRepo>]` | 将共享脚本与测试文件同步到插件仓库，并写入可移植的 `.dsh-seam.json` 清单（repo + ref + 哈希） |
| **仓库同步** | `check [--into <consumerDir>]` | 纯离线门禁：校验插件仓库中的受管文件哈希与 `.dsh-seam.json` 清单是否一致（不依赖源仓、不联网） |
| **仓库同步** | `outdated [--into <consumerDir>]` | 联网提示上游默认分支与最新 tag 相对当前受管文件同步版本的状态（仅作终端提醒，不阻断退出） |

### 2.2 `sync` 同步文件清单（`payload/` 映射）

执行 `sync` 将脚本同步到插件仓库时（对应 [§3.4](#34-受管套件模式完整闭环受管文件同步--隐含依赖运行时测试) 的受管套件模式），`payload/` 下的文件按以下路径写入插件仓库：

| 本仓库路径（相对 `payload/`） | 插件仓库目标路径 | 角色说明 |
| --- | --- | --- |
| `tests/seam/engine.ts` | `tests/seam/engine.ts` | 契约检查引擎：生成类型检查代码、调用 TypeScript Compiler API 编译、按属性链逐段归因报错（`SegmentDisposition`）、加载真实 `Context` 实例与注册测试套件 |
| `tests/seam/standard-specs.ts` | `tests/seam/standard-specs.ts` | 规格合并工具：`standardSpecs(coupling, implicitSeams, library?)` 将插件仓自定义的补充规则与 `coupling.json` 合并（共享文件本身不含特定插件规则） |
| `scripts/analyze-dsh-coupling.mjs` | `scripts/analyze-dsh-coupling.mjs` | AST 依赖扫描与隐含依赖检查脚本（对应 `scan`） |
| `scripts/verify-coupling.mjs` | `scripts/verify-coupling.mjs` | 独立契约编译验证脚本（对应 `verify`） |
| `scripts/bump-upstream.mjs` | `scripts/bump-upstream.mjs` | `@deepseek-ai/dsh-*` 依赖组与 `engines.dsh` 同步升级脚本（对应 `bump`） |
| `scripts/write-baseline.mjs` | `scripts/write-baseline.mjs` | `baseline.json` 包内容哈希生成脚本（对应 `baseline`） |
| `scripts/check-compat.mjs` | `scripts/check-compat.mjs` | `engines.dsh` 版本兼容范围校验脚本（对应 `compat`） |
| `tests/mechanism/*.test.ts` | `tests/*.test.ts` | 工具链自身机制的回归测试（随插件仓测试命令一起运行） |

---

## 3. 渐进式接入指南（零配置 / 单文件契约 / 受管套件）

检查严格度与接入深度成正比（[design.md §2](docs/design.md#2-工具执行步骤划分结果空间)）。插件可根据自身阶段选择接入模式，随时平滑升级：

> **目标单位（[problem-scope.md §2.1](docs/problem-scope.md#21-装配层包清单与依赖树装配进-tsc-之前)、[design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)）**：`scan` / `verify` 的基本操作单位是声明了 `@deepseek-ai/*` 依赖的单个插件包根目录——单包模式下读取目标目录 `package.json` 的 4 个依赖段（`dependencies`、`devDependencies`、`peerDependencies`、`optionalDependencies`）确认插件包身份；使用 workspace 依赖提升布局（依赖装在 monorepo 根目录的 `node_modules`，子包下没有 `node_modules`）时，自动向上查找最近的 `node_modules/@deepseek-ai`。若插件位于 monorepo 子目录，可将 `--root` / `--repo` 指向该子包目录（如 `packages/socket`），或在 monorepo 根目录加上 `--recursive`（统一解析 `package.json#workspaces` 与 `pnpm-workspace.yaml` 枚举候选子包、打印发现表并逐包检查）。若目标目录未声明任何 `@deepseek-ai/*` 依赖（含在 monorepo 根未加 `--recursive` 直接执行）或 `--recursive` 筛选出 0 个插件子包，工具返回 `exit 2`（未能完成验证）。

> **版本固定约定**：以下示例统一使用 `#v0.1.0`。在首个正式 tag 发布前，请替换为具体提交哈希 `#<commit-sha>` 或本地克隆路径 `node /path/to/dsh-seam/cli.mjs`。CI 中请固定 `#<ref>`，不要跟随浮动分支。

> **环境要求（[design.md §2.2.2](docs/design.md#222-提取插件包数据)、[§2.3.1](docs/design.md#231-准备环境)）**：Node.js **≥ 24.9**（`package.json` 的 `engines` 已声明）；单仓检查优先加载插件包自身安装的 `typescript`，脱离插件仓或遇到尚未暴露经典 Compiler API 的 `typescript@7.0.x`（Go 原生重写版，根导出仅为 4 行版本存根）时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核（已在 6.0.3 上验证）。源码与仓内手写独立 `.d.ts` 收集范围为插件包根目录 `*.d.ts`、`src/`、`types/`（不含构建产物目录）；**受管套件模式**还要求测试位于 `tests/`，且插件仓自身具备可运行的 TypeScript 编译与 `node --test` 测试管线来执行同步过去的机制测试。

### 3.1 三种接入模式对比与前置条件

| 接入模式 | 写入插件仓的文件 | 前置条件（逐级累加） | 覆盖能力与检查效果 |
| --- | --- | --- | --- |
| **零配置模式（即时体检）** | 无（0 文件写入） | 已安装依赖（`node_modules` 含 `typescript` 与 `@deepseek-ai/*`） | 在内存中扫描源码并编译验证，当场检查当前安装的 DSH 版本下字段类型、非空约束与事件签名是否兼容 |
| **单文件契约模式（轻量门禁）** | 仅 `coupling.json` | + 提交 `package-lock.json`，CI 使用 `npm ci` | PR 中可审阅依赖变更；CI 自动拦截“改源码忘更 `coupling.json`”与“上游改动破坏显式类型契约” |
| **受管套件模式（完整闭环）** | `coupling.json` + `.dsh-seam.json` + 受管文件 + `tests/contracts/*` + `tests/seam-verify.test.ts` | + 至少一条调用宿主 API 的真实集成测试；若启用 `bump` 自动升级，还需 `@deepseek-ai/*` 使用精确版本号且 `engines.dsh` 上界设置为 `-0` 预发布上界（如 `>=0.2.2-rc.1 <0.3.0-0`） | 在单文件契约模式基础上增加：隐含依赖（`as` 断言/无类型读取等）强制登记与运行时测试绑定、真实 `new Context()` 插件加载测试、人工覆盖规则（`overrides`）及上游依赖组升级闭环 |

---

### 3.2 零配置模式（即时体检：首次试用 / 本地快速排障）

无需修改插件仓库任何文件，在插件仓库根目录直接执行：

```sh
# 1. 在内存中扫描源码并针对当前 node_modules 验证全部类型契约
npx github:YMoose/dsh-seam#v0.1.0 verify --repo .

# 2. 查看完整的 Markdown 耦合报告与潜在隐含依赖列表
npx github:YMoose/dsh-seam#v0.1.0 scan --root .
```

---

### 3.3 单文件契约模式（轻量门禁：提交 `coupling.json`）

适合希望以最小改动获得编译期契约保护的插件仓库：

**步骤 1：生成并提交 `coupling.json`**

```sh
npx github:YMoose/dsh-seam#v0.1.0 scan --root . --write
git add coupling.json
```

**步骤 2：在 CI 中配置两条检查命令**

```sh
# 检查 1：防止修改了插件源码却忘记更新 coupling.json
npx github:YMoose/dsh-seam#v0.1.0 scan --root . --check

# 检查 2：验证 coupling.json 中的所有类型、字段读取与事件签名在当前依赖版本下编译通过
npx github:YMoose/dsh-seam#v0.1.0 verify --repo .
```

> **单文件契约模式下的隐含依赖处理**：`scan --check` 根据仓库中是否存在 `tests/contracts/implicit-seams.ts` 来判断是否启用隐含依赖强制门禁。单文件契约模式不创建该文件，扫描发现的潜在隐含依赖（`implicitSuspects`）会在终端列出供参考，不会报错阻断 CI（`exit 0`）。

---

### 3.4 受管套件模式（完整闭环：受管文件同步 + 隐含依赖运行时测试）

适合核心生产插件，将类型契约编译、真实宿主 `Context` 加载、隐含依赖运行时验证与上游依赖升级全部纳入仓库测试体系。

#### 步骤 1：同步受管文件到插件仓库

```sh
# 在插件仓库根目录执行（写入受管脚本、引擎、机制测试与 .dsh-seam.json）
npx github:YMoose/dsh-seam#v0.1.0 sync
```

#### 步骤 2：创建隐含依赖登记表 `tests/contracts/implicit-seams.ts`

当扫描发现绕过静态类型检查的隐含依赖（如 `as` 类型断言、读取无结构 `JsonValue`、协议正则等）时，在 `tests/contracts/implicit-seams.ts` 中登记认领（按路径前缀、确认 ID、所在函数与表达式特征匹配，不绑死易随代码增删偏移的行号；结构定义参考本仓 `payload/tests/contracts/implicit-seams.ts`）：

```ts
export interface ImplicitSeam {
  readonly id: string
  readonly description: string
  readonly usedAt: string
  readonly auditSection: string
  readonly probe: string
  /** 匹配 analyze-dsh-coupling 扫出的嫌疑位置（支持路径前缀、file:line 或 '/regex/'） */
  readonly acknowledged?: readonly string[]
}

export const IMPLICIT_SEAMS: readonly ImplicitSeam[] = [
  {
    id: 'session-custom-meta',
    description: '读取 Session.meta 中的扩展字段，需由集成测试验证运行时结构',
    usedAt: 'src/observer.ts:42',
    auditSection: '§1',
    probe: 'covering integration test',
    acknowledged: ['src/observer.ts:42'],
  },
]
```

#### 步骤 3：创建契约测试入口 `tests/seam-verify.test.ts`

在 `tests/seam-verify.test.ts` 中调用 `standardSpecs` 与 `runSeamSuite`，由插件仓原有的 `npm test`（`node --test`）统一执行：

```ts
import { findRepositoryRoot, loadCoupling, runSeamSuite } from './seam/engine.js'
import { standardSpecs } from './seam/standard-specs.js'
import { IMPLICIT_SEAMS } from './contracts/implicit-seams.js'

const ROOT = findRepositoryRoot()
const COUPLING = loadCoupling(ROOT)
// 第三个参数可传入本仓自定义的 SpecsLibrary（包含 unverifiable / implicitFragments / abnormal）
const SPECS = standardSpecs(COUPLING, IMPLICIT_SEAMS)

runSeamSuite({
  root: ROOT,
  coupling: COUPLING,
  fieldSpecs: SPECS.fieldSpecs,
  discriminantSpecs: SPECS.discriminantSpecs,
  unverifiable: SPECS.unverifiable,
  implicitFragments: SPECS.implicitFragments,
  implicitSeams: IMPLICIT_SEAMS,
  // 每个登记的隐含依赖需绑定运行时测试函数（implicitRuns）或指向现有的集成测试用例（implicitDelegations）
  implicitRuns: {},
  implicitDelegations: {
    'session-custom-meta': [
      { file: 'tests/integration/session.test.ts', tests: ['preserves custom session meta'] },
    ],
  },
  // 可选：当字段非空由被调辅助函数（如 requireAgent(exec.agent)）保证时，可通过 overrides 关闭该处的非空检查
  // overrides: {
  //   '@deepseek-ai/dsh-tools::agent@src/agent-opens.ts:137': {
  //     rootType: 'ToolRunContext',
  //     rootVar: 'exec',
  //     access: 'exec.agent',
  //     pin: false,
  //   },
  // },
})
```

#### 步骤 4：生成契约并接入日常 CI 与升级流程

```sh
# 1. 生成或更新 coupling.json
node scripts/analyze-dsh-coupling.mjs --write

# 2. CI 检查：受管文件完整性校验 + 契约与隐含依赖检查 + 运行包含 seam-verify 的测试套件
npx github:YMoose/dsh-seam#v0.1.0 check
node scripts/analyze-dsh-coupling.mjs --check
npm test
```

上游 `@deepseek-ai/dsh-*` 依赖升级流程：

1. **同步升级依赖组**：运行 `node scripts/bump-upstream.mjs` 统一对齐 `package.json` 中的 `@deepseek-ai/dsh-*` 版本号与 `engines.dsh`，并执行 `npm install --ignore-scripts`。
2. **先跑验证，后更基线**：运行 `node scripts/check-compat.mjs` 与全量 `npm test` 确认新版本契约与业务集成测试全部通过后，最后执行 `node scripts/write-baseline.mjs` 更新 `baseline.json` 哈希基线（切勿在验证通过前先重写基线）。
3. **升级 `dsh-seam` 工具链**：执行 `npx github:YMoose/dsh-seam#<new-tag> sync` 同步新版受管文件，按需运行 `node scripts/analyze-dsh-coupling.mjs --write` 更新契约，并同步更新 CI 中 `check` 命令的 `<new-tag>`。

---

## 4. 模块划分与功能架构

`dsh-seam` 由统一 CLI 入口（`cli.mjs`）驱动四个功能模块，支持直接运行命令与同步受管文件到仓库两种方式：

```text
                       ┌───────────────────────────────────────────┐
                       │              dsh-seam CLI                 │
                       │  仓库同步: sync / check                   │
                       │  直接运行: scan / verify / bump / compat /│
                       │            baseline                       │
                       └─────┬───────────────┬───────────────┬─────┘
                             │               │               │
        ┌────────────────────▼───┐   ┌───────▼───────────┐   ┌▼──────────────────────────┐
        │ 1. 契约扫描与隐含依赖  │   │ 2. 契约验证引擎   │   │ 3. 上游依赖升级与基线校验 │
        │ analyze-dsh-coupling   │   │ engine.ts         │   │ bump-upstream             │
        │                        ├──►│ standard-specs.ts │   │ check-compat              │
        │ 产物: coupling.json    │   │ verify-coupling   │   │ write-baseline            │
        │ 审计: implicitSuspects │   │ (类型编译+加载)   │   │ 产物: baseline.json       │
        └────────────────────────┘   └───────────────────┘   └───────────────────────────┘
```

### 模块一：契约扫描与隐含依赖检查（`scan`）
对应实现：`payload/scripts/analyze-dsh-coupling.mjs`

- **显式依赖提取**：在插件包根目录 `*.d.ts`、`src/`、`types/`（不含构建产物目录）下收集业务源码与仓内手写独立 `.d.ts`，调用 TypeScript 编译器构建隔离的 `ts.Program`，结合 **AST 语法树遍历**与 **`TypeChecker` 类型分析**（通过 `checker.getTypeAtLocation` 对比各属性读取位置在控制流分析下的收窄后类型与声明类型，提取前置类型收窄守卫与未判空非空约束 `pin: true`，并查询合并后的 `Context` 符号表判定 `SegmentDisposition` 锚定状态），生成结构化契约数据（`coupling.json`）。文件头部携带溯源元数据（`schemaVersion`、`generator: { dshSeam, typescript }`、`generatedAt`，其中受管套件模式下本地运行同步脚本时 `generator.dshSeam` 从 `.dsh-seam.json` 的 `source.ref` 读取，见 [design.md §2.1](docs/design.md#21-契约数据couplingjson)、[§2.2.2](docs/design.md#222-提取插件包数据)；`--write` 在契约内容未变时不重写文件，检测到磁盘已有高于当前工具支持版本的 `schemaVersion` 时对称拒绝覆写并返回 `exit 2`），契约本体包含 7 类信息：
  1. `packages`：从 `@deepseek-ai/*` 导入的类型与值符号；
  2. `injectedServices`：声明注入或访问的 Cordis `Context` 服务；
  3. `srcHooks` / `testHooks`：`ctx.on()` / `ctx.emit()` 事件名称与回调参数形态；
  4. `fieldPaths`：上游类型上的属性访问链、前置类型收窄条件（`guards`）、循环遍历来源（`elementOf`）以及直接读取字段的非空约束（`pin: true`）；
  5. `discriminants`：联合类型判别字段与字面量的比较关系；
  6. `augmentations`：源码 `.ts` 中的 `declare module '@deepseek-ai/...'` 接口扩展；
  7. `borrowed`：在 `Context` 上访问、但类型定义来自其他插件而非当前源码显式导入的服务名。
- **潜在隐含依赖扫描（`implicitSuspects`）**：自动识别绕过静态类型检查的耦合写法（`as` 类型断言、`: string` 判别字段拓宽、无结构 `JsonValue` 字段读取、针对上游对象的 `WeakMap`、协议正则、`try` 块内断言等），在**受管套件模式**下对照 `tests/contracts/implicit-seams.ts` 核对是否已全部认领。

### 模块二：契约验证与测试套件引擎（`verify` & `runSeamSuite`）
对应实现：`payload/tests/seam/engine.ts`、`payload/tests/seam/standard-specs.ts`、`payload/scripts/verify-coupling.mjs`

提供两种运行方式，共用同一套环境准备、内存探针代码合成与双 `ts.Program` 隔离编译裁决核心（[design.md §2.3](docs/design.md#23-执行验证)）：

- **独立 CLI 验证器（`verify` / `verify-coupling.mjs`）**：
  - 支持对插件包直接运行（若无 `coupling.json` 则在内存中即时完成数据收集与验证），或直接传入一份及多份契约数据（`coupling.json`）在目标上游类型环境（本地 `node_modules`、`--types-root` 或 `--upstream` 混合符号链接树）上脱离插件源码验证。
  - **双 `ts.Program` 隔离编译与归因**：① 探针编译 `ts.Program`（开启 `skipLibCheck: true`）仅装载合成探针中的生产代码显式导入与仓内接口扩展（源码内联 `declare module` 已保存在 `coupling.augmentations` 中自动还原），对未受空值保护的直接读取生成 `Exclude<T, null | undefined>` 非空类型检查，并在编译报 `TS2339` 时对照 `SegmentDisposition` 区分跨插件服务借用（`~ borrowed`）与上游删字段（`[anchored -> borrowed]`）；② 仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck`）按文件路径过滤掉外部 `node_modules` 诊断，单独检出插件仓手写独立 `.d.ts` 的内部引用断裂（`exit 1`）。
- **仓库内完整测试套件（`runSeamSuite` + `standardSpecs`）**：
  - 在插件仓库的 `node --test` 中运行，除编译验证所有字段与判别条件外，还会创建真实 Cordis `new Context()` 实例验证插件加载、执行隐含依赖的运行时测试（`implicitRuns`）、检查委派的集成测试是否存在（`implicitDelegations`）、运行模拟上游删字段的反向测试（`abnormal`），并支持通过 `overrides` 对特定访问点做人工覆盖。

### 模块三：上游依赖同步升级与基线校验（`bump` / `compat` / `baseline`）
对应实现：`payload/scripts/bump-upstream.mjs`、`payload/scripts/check-compat.mjs`、`payload/scripts/write-baseline.mjs`

- **依赖组同版本升级（`bump`）**：查询 npm 包仓库（npm registry）`next` 标签，将 `package.json` 中所有 `@deepseek-ai/dsh-*` 依赖统一对齐到目标版本，同步更新 `engines.dsh`（支持默认单版本模式与 `--keep-floor` 保留最低兼容版本模式），并结合 npm 包仓库（npm registry）发布时间与 `baseline.json` 记录的 `integrity` 哈希检测“版本号不变但重新发包”。
- **`engines.dsh` 兼容范围校验（`compat`）**：直接调用 `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility` 官方接口，验证 `engines.dsh` 的最低版本准入与 `-0` 预发布版本上界拦截是否按预期生效。
- **已安装依赖哈希快照（`baseline`）**：提取 `node_modules/@deepseek-ai/*` 实际安装版本与 `integrity` 哈希写入 `baseline.json`，供 `bump --check` 与插件仓基线测试比对。

### 模块四：受管文件同步与完整性检查（`sync` / `check` / `outdated`）
对应实现：`cli.mjs`

- **受管文件同步（`sync`）**：将 `payload/` 下的共享脚本、引擎与机制测试复制到插件仓库，并在 `.dsh-seam.json` 中记录来源仓库地址（`source.repo`，归一化为 https 形式）、来源提交（`source.ref`）与每个受管文件的 `sha256` 哈希——清单完全可移植，不含任何本机绝对路径。若检测到目标文件存在未提交回上游的本地修改，`sync` 会拒绝覆盖以保护本地排障现场；再次 sync 时会提示上一次同步落后来源仓多少个提交。
- **受管文件完整性校验（`check`）**：**纯离线门禁**——只比对插件仓内受管文件与 `.dsh-seam.json` 记录的哈希，不定位 dsh-seam 源仓、不联网。外部 fork 的消费仓、无网 CI 均可直接运行；旧格式清单（含 `source.path`）兼容放行并提示重新 sync 补记溯源。
- **上游新版本提醒（`outdated`）**：联网（`git ls-remote`）提示上游默认分支 HEAD 与 semver 最新 tag 相对当前受管文件同步版本的状态。仅作终端提醒，不具备阻断权力：网络不可达只提示跳过，恒退出 0；仅传参错误或缺清单时返回非零退出码。

---

## 5. 检查边界与职责划分

### 5.1 编译期类型接触面五层来源（L0–L4）与分类处理规则

[docs/problem-scope.md](docs/problem-scope.md) 将插件兼容性问题空间按生命周期切分为**装配层**、**`tsc` 编译层**与 **Cordis 运行层**（其中 `package.json` 的 `"main"` / `"types"` / `"exports"` 模块寻址入口由 `tsc` `NodeNext` 模块解析器 `TS2307` 直接接管，见 [problem-scope.md §2.1.1](docs/problem-scope.md#211-packagejson-在装配层与-tsc-编译层之间的职责划分)）。在 `tsc` 编译层，插件源码接触的上游类型按来源分为五层（`L0`–`L4`，见 [problem-scope.md §2.2.2](docs/problem-scope.md#222-编译期类型接触面的来源)）：
- **L0（绕过静态类型检查）**：源码使用 `as` 类型断言、`: any`、判别字段拓宽为 `: string`、读取无结构的 `JsonValue` 等写法，切断了与上游 `.d.ts` 的静态类型连接；
- **L1（源码显式 `import`）**：当前源码文件顶部显式写入 `import ... from '@deepseek-ai/...'`，`tsc` 直接加载对应上游包的 `.d.ts`；
- **L2（本插件仓自身的类型扩展）**：插件在自身仓库内编写了 `declare module '@deepseek-ai/...'`，分为仓内手写的**独立 `.d.ts` 声明文件**（收集范围为插件包根目录 `*.d.ts`、`src/`、`types/`，不含构建产物目录）与 `.ts` 业务源码内部的**源码内联声明扩展**；
- **L3（未显式导入的间接声明合并）**：类型扩展来自其他插件包或同仓其他文件（当前源码文件顶部并未显式 `import` 提供方），仅在整仓编译时借助全局声明合并间接可见；
- **L4（跨插件动态注入服务）**：源码访问其他插件在运行时动态挂载到容器上的服务 `ctx.someService`（通常配合 `export const inject = ['someService']`）。

`dsh-seam` 对这五层类型来源按三类职责边界分别处理，做到既不漏报真实破坏、也不对动态插件借用误报（对应的开发与代码红线见 [AGENTS.md](AGENTS.md)）：

| 依赖类别 | 声明来源 | `dsh-seam` 处理方式 | 检查结果 |
| --- | --- | --- | --- |
| **有明确类型来源的依赖（L1 + L2）** | L1 源码显式 `import ... from '@deepseek-ai/...'`；L2 仓内手写独立 `.d.ts` 声明文件与源码 `.ts` 内联 `declare module '@deepseek-ai/...'` | 探针编译 `ts.Program`（`skipLibCheck: true`）只加载 L1–L2 显式声明类型，等强重放前置收窄条件并对未受空值保护的直接读取生成 `Exclude<T, null \| undefined>` 非空检查（`pin: true`）；仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck` 并按文件路径过滤外部 `node_modules` 诊断）单独检验手写独立 `.d.ts` 的内部引用完整性 | 字段删改、签名不兼容、非空字段变可空、仓内手写独立 `.d.ts` 内部引用断裂 → **报错阻断 (`exit 1`)** |
| **跨插件借用或间接合并的服务（L3 + L4）** | L3 未显式导入的间接声明合并；L4 跨插件动态注入的 `ctx.<service>` 服务 | 不强行加载源码未显式导入的包，而是根据探针编译报出的属性缺失（`TS2339`）对照扫描期记录的基准锚定状态（`SegmentDisposition`）与 `injectedServices`，区分已声明 `inject`（`signed via inject`）与未声明借用（`unsigned`）；若原本属于 L1–L2 显式声明的字段在上游被删，则标记为 `[anchored -> borrowed]` | 正常跨插件服务借用（`~ borrowed`）→ 终端列出并放行 (`exit 0`)；显式声明的字段被上游移除（`[anchored -> borrowed]`）→ **报错阻断 (`exit 1`)** |
| **主动绕过静态类型检查的写法（L0）** | 上游变量或判别字段上的 `as` 类型断言、`: string` 字面量拓宽、`: any`、无结构 `JsonValue` 读取、上游对象 `WeakMap` 等 | 归入隐含依赖嫌疑清单（`implicitSuspects`）移交 **Cordis 运行层**，不生成强类型编译探针（避免触发连锁误报） | **零配置 / 单文件契约模式**终端列出并放行（`exit 0`）；**受管套件模式**核对 `implicit-seams.ts` 认领与运行时测试绑定：存在未认领项或运行时测试证据为空容器 / 断言失败 → **报错阻断 (`exit 1`)**；登记表缺失、语法损坏或导出非数组 → **未能完成验证 (`exit 2`)** |

### 5.2 适用范围与职责划分（工具链 vs 插件仓）

- **适用范围**：严格限定为 **Cordis 插件**（基本操作单位为声明了 `@deepseek-ai/*` 依赖的单个 DSH 插件 npm 包，见 [problem-scope.md §2.1](docs/problem-scope.md#21-装配层包清单与依赖树装配进-tsc-之前)）。未声明任何 `@deepseek-ai/*` 依赖的非插件普通目录、外围独立仓库、无 `@deepseek-ai/*` npm 依赖的纯静态清单仓库，或本地（含父级 workspace）未安装 `node_modules/@deepseek-ai`（且未通过 `--types-root` 或 `--upstream` 指定外部类型目录）的仓库，均会在数据收集或环境准备阶段判定为**未能完成验证（`exit 2`）**（见 [design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)），绝不以空跑假阴性放行。
- **与相邻工具及插件仓测试的分工（[problem-scope.md §2.3.2](docs/problem-scope.md#232-cordis-运行层内部的契约显隐递进与职责划分)）**：`dsh-seam` 在装配层与 `tsc` 编译层做静态契约裁决，并在受管套件模式下核对 L0 绕过点是否已绑定至插件仓运行时测试；进入 Cordis 运行层后，**宿主通用装载与启动契约**（在真实宿主环境中安装插件、启动容器、解析 `inject` 时序与执行 `apply(ctx, config)` 挂载）可由外部通用运行时巡检工具（如社区项目 [dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)）跨仓批量裁决，而深入业务回调执行期的**业务事件流转、堆内存对象引用（`WeakMap` Identity）与 L0 运行时规则**则交由插件仓自身的运行时白盒测试完成最终裁决。
- **文件所有权划分**：

| 文件类别 | 具体文件 / 模块 | 所有权与职责边界 |
| --- | --- | --- |
| **受管共享文件** | `scripts/*.mjs`、`tests/seam/engine.ts`、`tests/seam/standard-specs.ts`、机制回归测试 `tests/*.test.ts` | 归属 `dsh-seam`：由 `sync` 单向复制到插件仓并由 `.dsh-seam.json` 锁定 SHA-256 哈希；不包含特定插件的业务规则 |
| **契约数据文件** | `coupling.json` | 归属插件仓（由 `scan --write` 生成）：记录插件对上游的真实调用面，随源码变更在 PR 中一起提交审阅 |
| **插件仓自定义规则与隐含依赖测试** | `tests/contracts/implicit-seams.ts`、`tests/contracts/seam-runs.ts`、`tests/seam/local-specs.ts`、`tests/seam-verify.test.ts` | 归属插件仓（**受管套件模式**）：认领 L0/运行时隐含依赖、配置无法静态验证的豁免项（`unverifiable`）与人工覆盖（`overrides`），并将隐含依赖绑定到插件自己的非空运行时测试 |
| **依赖哈希基线与兼容配置** | `baseline.json`、`package.json`（`engines.dsh`） | 协同维护：工具链记录已安装 `@deepseek-ai/*` 的 `integrity` 哈希并在 `bump --check` 中检测同版本重发；已记录哈希与实际安装包的逐项比对由插件仓自己的基线测试执行 |

- **长期核心模块 vs 阶段性辅助模块**（[problem-scope.md §1](docs/problem-scope.md#1-dsh-插件现况)）：`scan` 与 `verify`（契约数据提取与兼容性验证）应对动态插件缺乏双向兼容检查的长期架构问题，是长期核心模块；`bump`、`baseline`、`compat` 是针对上游预发布阶段（缺乏 SemVer 兼容承诺、`dist-tag` 不同步、同版本号重新发包）的阶段性辅助模块，待上游发布流程规范化后即可按条件退场。

### 5.3 各边界面的语义与处理指引（查不了的部分交给谁）

`dsh-seam` 的检查能力有明确边界（完整三层问题空间与职责边界见 [docs/problem-scope.md](docs/problem-scope.md)）。scan 报告与 `verify` 输出中的边界标注只做简要语义说明，**每种边界具体怎么处理、找谁**以本表为准：

| 边界 | 语义（为什么查不到） | `dsh-seam` 覆盖的部分 | 查不了的部分怎么处理（找谁） |
| --- | --- | --- | --- |
| **纯 JS / manifest 注入形态**（`dsh.client.inject` 模块、`dsh.bundle.patch` 补丁；源码无 import 与类型注解） | 宿主在运行时注入的模块没有进入源码类型系统，无类型可锚定 | scan 报告的「manifest 声明面」标注列出全部声明；`verify --upstream` 向 npm 包仓库（npm registry）探测 `dsh.client.inject` 引用包是否存在（上游改名/下架 → 显式报错） | 注入模块的**接口形状与宿主装载兼容**归运行时检查工具（如 [dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)：真装真启动）；`dsh.bundle.patch` 代码补丁在具体业务路径下的运行行为归插件仓自己的运行时冒烟测试 |
| **上游签名漂移拿不到数据**（返回类型改可空/`void`、非空字段变可空） | ——（这不是盲区，是 `verify` 的核心覆盖面，列在此处作对照） | 探针编译期报错：字段删改、签名不兼容、非空变可空、仓内独立 `.d.ts` 内部引用断裂 → `exit 1` | 无需额外处理：升级依赖后跑 `verify` 即可 |
| **上游向联合类型新增枚举值、插件未处理** | TS 只在联合类型**删除**字面量时报 TS2367；**新增**枚举值时插件的 `switch`/`===` 不含新值不会报错（TS 不要求穷尽） | 无（明确声明不覆盖） | 人工审查：升级后对照上游变更说明，检查自己代码对判别字段的分支处理是否需要补新值；插件仓可在自己的测试里加穷尽性检查（如 `assertNever` 风格的兜底分支） |
| **资源文件实体缺失 / 数据可解析但语义为空 / `.d.ts` 类型未变而运行时行为、时序或对象引用（`WeakMap` Identity）改变** | 类型系统只描述静态数据形状，磁盘附属资源存在性、跨事件触发时序、前后事件传入对象是否为同一堆内存实例（浅拷贝导致 `WeakMap` 失配）及字段动态值语义无法用静态类型表达 | 无（明确声明不覆盖） | 插件仓自身的 Cordis 运行层白盒测试/冒烟验证；宿主通用装载与启动契约属外部通用运行时巡检工具范围 |
| **绕过类型检查的写法（L0：`as` 断言、`: any`、字面量拓宽等）** | 这些写法在源码层面主动放弃了类型检查，为其生成强类型探针会连锁误报 | `scan` 将其列为潜在隐含依赖（`implicitSuspects`）逐条点名，不静默 | **受管套件模式**在 `tests/contracts/implicit-seams.ts` 认领并绑定插件自己的非空运行时测试（见 §5.1 第三行）；未认领或测试为空容器 → `exit 1` 报错阻断 |

两条输出语义与环境边界的补充说明：

- **未定位到待检插件包（`exit 2`）与纯 JS 插件 `0/0 probes`（`exit 0`）的区分**：未声明 `@deepseek-ai/*` 依赖的目录（含无 `@deepseek-ai/*` npm 依赖的纯静态清单仓库、monorepo 根目录未加 `--recursive` 或 `--recursive` 命中 0 个插件子包）以及本地未安装 `node_modules/@deepseek-ai` 的仓库，会在数据收集或环境准备阶段作为**未能完成验证（`exit 2`）**直接阻断（[design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)）；只有**已声明并安装了 `@deepseek-ai/dsh-*` 依赖**、但源码为纯 JS 无静态类型锚定面的插件包，才会在进入问题空间裁决后输出 `0/0 probes compile clean [no type-anchored surfaces]` 显式提示（`exit 0`，避免将零静态探针误读为“类型契约检查通过”）。
- **TypeScript 编译器内核加载与回退（[design.md §2.3.1](docs/design.md#231-准备环境)）**：单仓检查优先加载插件包自身安装的 `typescript`，脱离插件仓或遇到尚未暴露经典 Compiler API 的 `typescript@7.0.x`（Go 原生重写版，`7.0.x` 根导出仅为 4 行版本存根）时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核（仅当插件仓与工具侧均无暴露经典 Compiler API 的 `typescript` 内核时返回 `exit 2`）；实际使用的编译器版本记录在契约数据（`coupling.json`）头部的 `generator.typescript` 中。

---

## 6. 本仓库开发与设计文档

- **问题空间与职责边界**：DSH 插件四项现况、三层生命周期兼容性问题空间（装配层 / `tsc` 编译层 / Cordis 运行层）、五层编译期类型来源（L0–L4）与工具/插件仓职责切分见 [docs/problem-scope.md](docs/problem-scope.md)。
- **核心设计与验证机制**：问题空间与工具结果空间边界（`exit 0` / `exit 1` / `exit 2` 真阴性与真阳性界限）、契约数据（`coupling.json`）结构以及「收集数据（定位待检插件包 / 提取插件包数据）$\to$ 执行验证（准备环境 / 执行裁决）」两步验证机制见 [docs/design.md](docs/design.md)。
- **开发契约与工程红线**：闭合职责边界原则、仓库布局、本地检查命令与代码工程约定见 [AGENTS.md](AGENTS.md)。

本仓库日常自检命令（要求 Node.js ≥ 24.9）：

```sh
npm run typecheck   # 运行 TypeScript 类型检查
npm test            # 编译并运行全部机制回归测试
npm run check       # 依次执行 typecheck 与 test
```
