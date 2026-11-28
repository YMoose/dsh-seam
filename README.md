# dsh-seam

**DSH（DeepSeek Harness）插件上游兼容性检查工具——从源码自动提取插件对宿主依赖的真实调用契约，静态验证跨版本接口兼容性并暴露隐式耦合风险**

`dsh-seam` 扫描插件源码实际用到的上游字段、事件 hook 与注入服务，生成 `coupling.json` 耦合面快照并对照目标依赖版本逐项验证；同时提供上游依赖组同步升级与 `engines.dsh` 版本兼容范围校验。支持零配置直接运行，无需向仓库写入文件，也无需安装任何额外依赖：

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

> 输出标注释义：`~ borrowed` 指 **`Context` 未声明属性**（`borrowed`）——所访问的 `Context` 属性在扫描期即无类型声明，仅逐条披露、不阻断；`✖` 指被报告的阻断问题（上例为非空字段被上游改为可空）。

## 目录

1. [核心设计思想](#1-核心设计思想)
2. [CLI 命令与同步文件速查](#2-cli-命令与同步文件速查)
3. [渐进式接入指南（零配置 / 单文件契约 / 测试套件）](#3-渐进式接入指南零配置--单文件契约--测试套件)
4. [模块划分与功能架构](#4-模块划分与功能架构)
5. [检查边界与职责划分](#5-检查边界与职责划分)
6. [本仓库开发与设计文档](#6-本仓库开发与设计文档)

---

## 1. 核心设计思想

`dsh-seam` **按插件的实际调用来生成并验证上游接口契约**（即消费方驱动契约测试）。工具链围绕四项机制设计，分别解决仅靠插件自身 `tsc --noEmit` 与常规依赖更新工具（Renovate / Dependabot）无法覆盖的问题：

1. **从源码提取真实调用契约，并检查未受空值保护的字段是否被改为空值**（[problem-scope.md §2.2](docs/problem-scope.md#22-tsc-编译层静态模块寻址与类型契约编译期--tsc-compiler-api-管辖)、[design.md §2.2.2](docs/design.md#222-提取插件包数据)、[§2.3.2](docs/design.md#232-执行裁决)）
   不维护手写的上游接口列表，而是调用 TypeScript 编译器对插件生产源码与仓内手写独立 `.d.ts` 构建隔离的 `ts.Program`，结合 AST 语法树遍历与 `TypeChecker` 类型分析（对比各属性读取位置在控制流收窄后的类型与声明类型），直接提取插件实际读取的字段路径、注册的事件 hook、前置类型收窄守卫与未受空值保护直接读取的非空约束（`pin: true`）；验证时生成 `Exclude<T, null | undefined>` 非空类型检查并等强重放前置守卫条件。所有非阻断边界项均在终端逐条具名列出，不设静默 `// ignore` 注释。
2. **以耦合面数据交接「收集数据」与「执行验证」，并以 `coupling.json` 耦合面快照落盘锚定基线**（[design.md §2.1](docs/design.md#21-耦合面数据)、[§2.3](docs/design.md#23-执行验证)）
   将从单个插件包提取的耦合面数据落盘为结构化的 `coupling.json` 耦合面快照，在插件包内锚定已知良好版本下的类型定义与 `Context` 声明基线（防止升级本地依赖后上游删字段退化为未声明属性漏报），使耦合变化在 PR diff 中直接可见；验证时在内存中合成为等价 TypeScript 探针并构造隔离 `ts.Program` 编译验证，并支持在插件包根目录内直接配合 `--upstream` / `--types-root` 针对任意目标上游版本预演兼容性，无需先修改 `package.json` 重装依赖。
3. **区分五层类型来源与双 `ts.Program` 隔离编译，分类裁决不误报**（[problem-scope.md §2.2.2](docs/problem-scope.md#222-编译期类型接触面的来源)、[§2.2.3](docs/problem-scope.md#223-在插件仓直接跑原生-tsc无法覆盖的问题)、[design.md §2.3.2](docs/design.md#232-执行裁决)）
   探针编译 `ts.Program`（`skipLibCheck: true`）仅装载生产代码显式导入（L1）与仓内接口扩展（L2），防止非生产文件或间接依赖污染全局 `Context` 作用域，并在编译报 `TS2339` 时对照扫描期记录的 `Context` 属性归属（查询合并后的 `Context` 符号表，区分 `Context` 已声明属性与 `Context` 未声明属性），判别非阻断的 `Context` 未声明属性（L3–L4）与阻断性的上游删字段（`exit 1`）；仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck` 并按文件路径过滤外部 `node_modules` 诊断）单独检出插件手写声明文件的内部引用断裂（`exit 1`）；主动绕过静态类型检查的写法（L0，如 `as` 类型断言、`: any`、`: string` 字面量拓宽、无结构 `JsonValue` 读取）即隐含依赖，由 `tsc` 编译层点名暴露并移交 Cordis 运行层。
4. **严格划分三态退出码契约，零第三方依赖分发并配套装配层校验**（[problem-scope.md §1](docs/problem-scope.md#1-dsh-插件现况)、[§2.1](docs/problem-scope.md#21-装配层packagejson-与依赖树装配进-tsc-之前)、[design.md §1](docs/design.md#1-问题空间与工具结果空间边界--工具行为契约)、[AGENTS.md](AGENTS.md)）
   严格区分问题空间内裁决（`exit 0` 兼容、`exit 1` 不兼容/契约违约）与问题空间外未能完成验证（`exit 2` 参数/输入文件非法、未定位到插件包、缺 `node_modules` 或网络/编译器环境失守，多目标按 `2 > 1 > 0` 最大值聚合）。工具代码不含特定插件业务规则，通过 GitHub Tag 支持直接运行与单向同步验证脚本与 DSH 耦合面测试库两种方式，不在插件仓 `package.json` 引入额外 npm 依赖；同时在装配层提供 `@deepseek-ai/dsh-*` 依赖组同版对齐、包内容哈希（`integrity`）重发比对、`engines.dsh` 准入校验及 `dsh.client.inject` 模块存在性探测。

---

## 2. CLI 命令与同步文件速查

### 2.1 CLI 命令速查

```text
usage: dsh-seam <command> [options]
```

| 使用方式 | 命令与参数 | 功能说明 |
| --- | --- | --- |
| **直接运行** | `scan [--root <dir>] [--write \| --check [--implicit] \| --json] [--recursive]` | 扫描源码依赖面与隐含依赖；默认打印 Markdown 报告，`--write` 写入 `coupling.json` 耦合面快照；`--check` 默认仅校验 `coupling.json` 耦合面快照是否与源码同步（隐含依赖仅打印提示、不阻断），追加 `--implicit`（测试套件模式使用）开启隐含依赖门禁——用户定义测试缺失或语法损坏判 `exit 2`，存在未覆盖的隐含依赖或已失效的测试条目判 `exit 1`；`--recursive` 统一解析 `package.json#workspaces` 与 `pnpm-workspace.yaml` 对 workspace 内全部插件子包逐个执行并按 `2 > 1 > 0` 汇总退出码 |
| **直接运行** | `verify [--repo <dir>] [--recursive] [--types-root <dir> \| --upstream <ver\|tag>]` | 在插件包根目录生成内存探针并通过双 `ts.Program` 隔离编译验证契约兼容性（同时校验仓内手写独立 `.d.ts` 内部引用完整性）；若仓库内尚无 `coupling.json` 耦合面快照，则在内存中直接完成数据收集与验证；`--recursive` 逐个验证 workspace 插件子包；`--types-root` 把上游 `.d.ts` 锚定到显式目录（离线），`--upstream <版本号\|tag>` 从 npm 包仓库（npm registry）按同版本（lockstep）拉取 `@deepseek-ai/dsh-*` 并与本地已安装的 `@deepseek-ai/cordis` 等基础框架包拼装混合符号链接树（开启 `preserveSymlinks`），同时探测 `package.json#dsh.client.inject` 引用包在 npm 包仓库（npm registry）中的存在性 |
| **直接运行** | `bump [--root <dir>] [--check \| --print-only] [--keep-floor]` | 检查（`--check`）或统一升级 `@deepseek-ai/dsh-*` 依赖组与 `engines.dsh` 版本范围 |
| **直接运行** | `compat [--root <dir>] [--manifest <package.json>]` | 调用 `@deepseek-ai/dsh-app-boot` 官方接口校验 `engines.dsh` 版本兼容范围配置是否正确 |
| **直接运行** | `baseline [--root <dir>]` | 提取 `node_modules` 中已安装 `@deepseek-ai/*` 的版本与 `integrity` 哈希写入已安装依赖包基线（`baseline.json`） |
| **仓库同步** | `sync [--into <consumerDir>] [--source <thisRepo>]` | 将通用验证脚本（`scripts/*.mjs`）与 DSH 耦合面测试库（`tests/seam/`）同步到插件仓库，并写入可移植的 `.dsh-seam.json` 清单（repo + ref + 哈希） |
| **仓库同步** | `check [--into <consumerDir>]` | 纯离线门禁：校验插件仓库中的工具同步文件哈希与 `.dsh-seam.json` 清单是否一致（不依赖源仓、不联网） |
| **仓库同步** | `outdated [--into <consumerDir>]` | 联网提示上游默认分支与最新 tag 相对当前同步版本的状态（仅作终端提醒，不阻断退出） |

### 2.2 `sync` 同步文件清单（`payload/` 映射）

执行 `sync` 时（对应 [§3.4](#34-测试套件模式完整闭环dsh-耦合面测试库--用户定义测试) 的测试套件模式），`payload/` 下仅有两类文件写入插件仓库——通用验证脚本（`scripts/*.mjs`）与 **DSH 耦合面测试库（`tests/seam/`）**，均保持原相对路径：

| 本仓库路径（相对 `payload/`） | 插件仓库目标路径 | 角色说明 |
| --- | --- | --- |
| `tests/seam/engine.ts` | `tests/seam/engine.ts` | 契约检查引擎：生成类型检查代码、调用 TypeScript Compiler API 编译、按属性访问链逐段归因报错（对照扫描期记录的 `Context` 属性归属，区分 `Context` 未声明属性与上游删字段）；供 `verify` 脚本完成静态类型探针编译验证，DSH 耦合面测试库不在测试运行期重复做 |
| `tests/seam/standard-specs.ts` | `tests/seam/standard-specs.ts` | 规格合并工具：把插件仓自定义的补充规则与豁免（如 `overrides`）合并进 `coupling.json` 耦合面数据（工具同步文件本身不含特定插件规则） |
| `scripts/analyze-dsh-coupling.mjs` | `scripts/analyze-dsh-coupling.mjs` | AST 依赖扫描与隐含依赖检查脚本（对应 `scan`） |
| `scripts/verify-coupling.mjs` | `scripts/verify-coupling.mjs` | 独立契约编译验证脚本（对应 `verify`） |
| `scripts/bump-upstream.mjs` | `scripts/bump-upstream.mjs` | `@deepseek-ai/dsh-*` 依赖组与 `engines.dsh` 同步升级脚本（对应 `bump`） |
| `scripts/write-baseline.mjs` | `scripts/write-baseline.mjs` | 已安装依赖包基线（`baseline.json`）哈希生成脚本（对应 `baseline`） |
| `scripts/check-compat.mjs` | `scripts/check-compat.mjs` | `engines.dsh` 版本兼容范围校验脚本（对应 `compat`） |

> `tests/seam/` 整体即 **DSH 耦合面测试库（`tests/seam/`）**：除上表两个文件承担的契约检查引擎与规格合并工具外，往上提供协同官方测试包与耦合面数据的高层耦合面测试原语，往下专注于 Cordis 运行层、在测试框架中执行真实 `new Context()` 插件挂载与用户定义测试（优先适配 Vitest，兼容 `node:test`），概览见 [§3.4](#dsh-耦合面测试库testsseam耦合面原语--测试运行期插件挂载与真实执行校验)。工具自身的机制回归测试（`payload/tests/mechanism/*.test.ts`）与自检夹具（`payload/tests/contracts/`）仅留在 `dsh-seam` 本仓自检，**不写入插件仓**，避免污染插件仓的 `tests/` 目录与测试命令。

---

## 3. 渐进式接入指南（零配置 / 单文件契约 / 测试套件）

检查严格度与接入深度成正比（[design.md §3](docs/design.md#3-渐进式接入)）。插件可根据自身阶段选择接入模式，随时平滑升级：

> **目标单位（[problem-scope.md §2.1](docs/problem-scope.md#21-装配层packagejson-与依赖树装配进-tsc-之前)、[design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)）**：`scan` / `verify` 的基本操作单位是单个 DSH 插件包根目录——单包模式下检查目标目录 `package.json` 是否满足统一插件包准入（4 个依赖段 `dependencies` / `devDependencies` / `peerDependencies` / `optionalDependencies` 声明 `@deepseek-ai/*` 依赖，或包含 `dsh` / 非空 `engines.dsh` 字段）；使用 workspace 依赖提升布局（依赖装在 monorepo 根目录的 `node_modules`，子包下没有 `node_modules`）时，自动向上查找最近的 `node_modules/@deepseek-ai`。若插件位于 monorepo 子目录，可将 `--root` / `--repo` 指向该子包目录（如 `packages/socket`），或在 monorepo 根目录加上 `--recursive`（统一解析 `package.json#workspaces` 与 `pnpm-workspace.yaml` 枚举候选子包、打印发现表并逐包检查）。若目标目录既未声明任何 `@deepseek-ai/*` 依赖也未包含 `dsh` / `engines.dsh` 字段（含在 monorepo 根未加 `--recursive` 直接执行），或 `--recursive` 筛选出 0 个插件子包，工具返回 `exit 2`（未能完成验证）。

> **版本固定约定**：以下示例统一使用 `#v0.1.0`。在首个正式 tag 发布前，请替换为具体提交哈希 `#<commit-sha>` 或本地克隆路径 `node /path/to/dsh-seam/cli.mjs`。CI 中请固定 `#<ref>`，不要跟随浮动分支。

> **环境要求（[design.md §2.2.2](docs/design.md#222-提取插件包数据)、[§2.3.1](docs/design.md#231-准备环境)）**：Node.js **≥ 24.9**（`package.json` 的 `engines` 已声明）；单仓检查优先加载插件包自身安装的 `typescript`，插件包未安装或遇到尚未暴露经典 Compiler API 的 `typescript@7.0.x`（Go 原生重写版，根导出仅为 4 行版本存根）时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核（已在 6.0.3 上验证）。源码与仓内手写独立 `.d.ts` 收集范围为插件包根目录 `*.d.ts`、`src/`、`types/`（不含构建产物目录）；**测试套件模式**还要求测试位于 `tests/`，且插件仓自身具备可运行的测试管线——既有的 **Vitest** 管线或 Node.js 原生 **`node:test`** 管线均可（DSH 耦合面测试库优先适配 Vitest、兼容 `node:test`，Vitest 仓无需额外部署 `tsc -> dist-test -> node --test`）。

### 3.1 三种接入模式对比与前置条件

| 接入模式 | 写入插件仓的文件 | 前置条件（逐级累加） | 覆盖能力与检查效果 |
| --- | --- | --- | --- |
| **零配置模式（即时体检）** | 无（0 文件写入） | 已安装依赖（`node_modules` 含 `typescript` 与 `@deepseek-ai/*`） | 在内存中扫描源码并编译验证，当场检查当前安装的 DSH 版本下字段类型、非空约束与事件签名是否兼容 |
| **单文件契约模式（轻量门禁）** | 仅 `coupling.json` | + 提交 `package-lock.json`，CI 使用 `npm ci` | 锚定已知良好上游版本下的调用面与 `Context` 声明归属（防升级依赖后上游删字段退化为未声明属性漏报）；PR 中可审阅依赖变更；CI 自动拦截“改源码忘更 `coupling.json`”与“上游改动破坏显式类型契约” |
| **测试套件模式（完整闭环）** | `coupling.json` + `.dsh-seam.json` + 工具同步文件（验证脚本与 DSH 耦合面测试库 `tests/seam/`）+ 用户定义测试（如 `tests/seam.test.ts`） | + 插件仓既有 **Vitest** 或 **`node:test`** 测试管线（优先适配 Vitest，兼容 `node:test`；Vitest 仓无需额外部署 `tsc -> dist-test -> node --test`）；若启用 `bump` 自动升级，还需 `@deepseek-ai/*` 使用精确版本号且 `engines.dsh` 上界设置为 `-0` 预发布上界（如 `>=0.2.2-rc.1 <0.3.0-0`） | 在单文件契约模式基础上增加：Cordis 运行层验证——真实 `new Context()` 插件挂载与事件驱动用例及运行时测试真实执行校验（DSH 耦合面测试库）、隐含依赖覆盖核对（`scan --check --implicit`）、人工覆盖规则（`overrides`）及上游依赖组升级闭环 |

---

### 3.2 零配置模式（即时体检：首次试用 / 本地快速排障）

无需修改插件仓库任何文件，在插件仓库根目录直接执行：

```sh
# 1. 在内存中扫描源码并针对当前 node_modules 验证全部类型契约
npx github:YMoose/dsh-seam#v0.1.0 verify --repo .

# 2. 查看完整的 Markdown 耦合报告与隐含依赖列表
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

> **单文件契约模式下的隐含依赖处理**：默认 `scan --check` 仅校验 `coupling.json` 耦合面快照是否与源码同步，不开启隐含依赖强制门禁。扫描发现的隐含依赖只在终端逐条列出供参考，不会报错阻断 CI（`exit 0`）；隐含依赖强制门禁需显式追加 `--implicit`（见 [§3.4](#34-测试套件模式完整闭环dsh-耦合面测试库--用户定义测试) 的测试套件模式）。

---

### 3.4 测试套件模式（完整闭环：DSH 耦合面测试库 + 用户定义测试）

适合核心生产插件：在 `coupling.json` 耦合面快照之上同步 **DSH 耦合面测试库（`tests/seam/`）**，由开发者编写 **用户定义测试（如 `tests/seam.test.ts`）**，裁决边界从静态层跨入动态层（Cordis 运行层）。该模式把 **Testing Library 式的轻量库调用体验**与 **`dsh-seam` 的隐含依赖覆盖核对门禁**结合在一起；验证脚本与 DSH 耦合面测试库按职责分离协同——验证脚本（`scan --check --implicit` / `verify`）负责静态快照校验、类型探针编译验证与隐含依赖覆盖核对，测试库专注于 Cordis 运行层、在测试框架中执行真实 `new Context()` 插件挂载与用户定义测试：

- **第一步（开发者借用测试库原语编写用户定义测试，只写耦合面数据推不出的局部逻辑）**：插件依赖了哪些服务、注册了哪些事件、有哪些隐含依赖均已在耦合面数据中，但某处类型绕过代码（如 `as` 断言、`WeakMap` 引用、协议正则）在业务上该如何验证只有插件自身知道。开发者调用耦合面测试库协同官方测试包与耦合面数据的高层原语，针对源码中的隐含依赖编写覆盖它的运行时测试。
- **第二步（测试库结合耦合面数据与当前环境，在测试框架中执行真实插件挂载与用户定义测试）**：运行测试时，耦合面测试库以「`coupling.json` 耦合面数据 + 当前 `node_modules` 运行环境 + 用户定义测试」为输入，在真实 Cordis `new Context()` 上协同插件仓已安装的官方测试包（如 `dsh-*-testkit` / `dsh-client-test-runtime`），并根据耦合面数据记录的依赖服务（`injectedServices`）差集补齐边界测试 Mock 服务，挂载被测插件并运行用户定义测试，同时校验每条用户定义测试确实通过测试库原语执行了插件挂载或事件驱动——凡零交互的空函数测试，直接报错（`exit 1`）。

测试套件模式下插件仓的验证体系由 **3 项核心构件**（工具负责生成或同步 2 项，插件开发者仅自建维护 1 项；详见 [design.md §3.3](docs/design.md#33-测试套件模式接入-dsh-耦合面测试库--编写用户定义测试)）组成：

| 核心构件 | 来源 | 职责 |
| --- | --- | --- |
| ① `coupling.json` 耦合面快照 | 工具生成（`scan --write`） | 静态验证的参照基线，也是测试库在测试运行期读取的耦合面数据 |
| ② DSH 耦合面测试库（`tests/seam/`）与验证脚本 | 工具 `sync` 同步（附 `.dsh-seam.json`） | 按职责分离协同——验证脚本（`scan --check --implicit` / `verify`）负责静态快照校验、类型探针编译验证与隐含依赖覆盖核对；测试库专注于 Cordis 运行层，往上提供协同官方测试包与耦合面数据的高层耦合面测试原语，往下在测试框架中执行真实 `new Context()` 插件挂载与用户定义测试，并校验测试真实执行 |
| ③ 用户定义测试（如 `tests/seam.test.ts`） | 插件开发者自建维护 | 借用耦合面测试库原语覆盖隐含依赖；一行调用接入测试框架，由测试库结合 `coupling.json` 与运行环境执行真实 `new Context()` 插件挂载与运行时测试 |

#### 步骤 1：通过 `sync` 同步验证脚本与 DSH 耦合面测试库到插件仓库

```sh
# 在插件仓库根目录执行（写入通用验证脚本 scripts/*.mjs、DSH 耦合面测试库 tests/seam/ 与 .dsh-seam.json）
npx github:YMoose/dsh-seam#v0.1.0 sync
```

`sync` 只向插件仓写入两类文件——通用验证脚本（`scripts/*.mjs`）与 **DSH 耦合面测试库（`tests/seam/`）**，零额外工具依赖：两者在编译期仅依赖 `@deepseek-ai/cordis`、`typescript` 与 Node.js 内置模块，不在插件仓引入任何第三方工具库依赖；插件仓在 `devDependencies` 中按自身耦合面安装的 `@deepseek-ai/dsh-*` 上游包与官方测试包（如 `@deepseek-ai/dsh-agent-loop-testkit`、`@deepseek-ai/dsh-tool-testkit`、`@deepseek-ai/dsh-client-test-runtime`，由 `bump` 统一对齐版本），可在测试中通过 `Context` 组合或运行时动态加载直接协同。工具自身的机制回归测试（`payload/tests/mechanism/*.test.ts`）与自检夹具（`payload/tests/contracts/`）留在 `dsh-seam` 本仓自检，不写入插件仓污染 `tests/` 目录。

#### 步骤 2：编写用户定义测试 `tests/seam.test.ts`（覆盖隐含依赖）

当插件源码使用主动绕过静态类型检查的写法（L0：`as` 类型断言、`: any`、判别字面量拓宽为 `: string`、读取无结构 `JsonValue`），或依赖静态类型系统无力表达的运行时假设（如针对上游对象的 `WeakMap` 对象身份关联、协议正则）时，`tsc` 编译层无法在编译期证明其兼容性——这些耦合点统称**隐含依赖**。开发者只需在用户定义测试中完成两件事：

1. **关联目标隐含依赖并编写运行时测试（`defineSeamTest`）**：通过隐含依赖的唯一标识（基于文件路径、所在函数与表达式特征确定，不绑死易偏移的行号）关联源码中的对应隐含依赖，并编写调用测试库原语的 `run` 测试函数（也可按需声明跨函数判空豁免 `overrides`），供 `scan --check --implicit` 核对覆盖率并由测试框架执行运行时断言。
2. **接入测试框架执行运行时验证**：在同一测试文件中调用耦合面测试库入口，传入上述隐含依赖测试与插件专属豁免。运行 `vitest` 或 `node --test` 时，测试库结合本仓 `coupling.json` 与当前运行环境，自动执行真实 `new Context()` 插件挂载验证与隐含依赖运行时测试，并校验每条测试均产生了真实的插件挂载或事件交互。

#### 步骤 3：生成快照并接入日常 CI 与升级流程

```sh
# 1. 生成或更新 coupling.json
node scripts/analyze-dsh-coupling.mjs --write

# 2. CI 检查：工具同步文件完整性校验 + 耦合面快照与隐含依赖门禁 + 静态探针编译验证 + 运行用户定义测试（Vitest / node:test）
npx github:YMoose/dsh-seam#v0.1.0 check
node scripts/analyze-dsh-coupling.mjs --check --implicit
node scripts/verify-coupling.mjs
npm test
```

> 其中 `--check --implicit` 在默认的快照同步校验之上开启隐含依赖门禁：用户定义测试缺失或语法损坏判 `exit 2`，存在未覆盖的隐含依赖或已失效的测试条目判 `exit 1`。

上游 `@deepseek-ai/dsh-*` 依赖升级流程：

1. **同步升级依赖组**：运行 `node scripts/bump-upstream.mjs` 统一对齐 `package.json` 中的 `@deepseek-ai/dsh-*` 版本号与 `engines.dsh`，并执行 `npm install --ignore-scripts`。
2. **先跑验证，后更基线**：运行 `node scripts/check-compat.mjs`、`node scripts/verify-coupling.mjs` 与全量 `npm test` 确认新版本兼容范围、静态类型契约与业务集成测试全部通过后，最后执行 `node scripts/write-baseline.mjs` 更新已安装依赖包基线（`baseline.json`），切勿在验证通过前先重写基线。
3. **升级 `dsh-seam` 工具链**：执行 `npx github:YMoose/dsh-seam#<new-tag> sync` 同步新版验证脚本与 DSH 耦合面测试库，按需运行 `node scripts/analyze-dsh-coupling.mjs --write` 更新契约，并同步更新 CI 中 `check` 命令的 `<new-tag>`。

#### DSH 耦合面测试库（`tests/seam/`）：耦合面原语 + 测试运行期插件挂载与真实执行校验

- **运行器解耦（优先适配 `Vitest`，兼容 `node:test`）**：耦合面测试库不硬编码绑定单一测试框架：优先与 DSH 宿主及主流插件仓使用的 **Vitest** 管线深度结合（无需额外 `tsc -> dist-test -> node --test` 编译步骤，并可在同一套测试中与宿主官方客户端测试底座 `@deepseek-ai/dsh-client-test-runtime` / `@testing-library/react` 组合），同时原生兼容零依赖的 Node.js **`node:test`** 管线。
- **往上：高层耦合面测试原语（只做耦合面托盘，不伪造宿主业务实现）**：为避免在测试中伪造宿主业务逻辑导致与上游实际行为脱节，测试库基于真实的 `@deepseek-ai/cordis` `Context` 实例、插件仓已安装的官方测试包（`dsh-*-testkit` / `dsh-client-test-runtime`）与上游包，以及 `coupling.json` 耦合面数据，提供测试原语：
  1. **插件挂载（`mountPlugin`）**：以空 `Context` 实例（`new Context()`）为基础，先按测试需要加载已安装的真实 `@deepseek-ai/dsh-*` 服务或官方测试包（如 `@deepseek-ai/dsh-agent-loop-testkit`。若测试无需真实上游服务则不加载），再由测试库对照 `coupling.json` 的 `injectedServices` 自动将尚未加载的其余依赖服务补齐为带调用记录（`calls`）的测试 Mock 服务（未在 `stubs` 中声明的非注册方法调用直接报错，支持通过 `omit` 故意省略服务以验证缺失降级），最后执行 `inject` 预检并挂载被测插件，在测试结束时幂等执行 `dispose()`。
  2. **事件驱动与回调执行校验**：既支持通过官方测试包执行真实场景动作（如发送消息、调用 `@deepseek-ai/dsh-tool-testkit` 的 `executeToolFixture` 执行工具）由真实上游模块自然产出事件，也支持在未加载对应上游模块时直接调用 `emit` / `parallel` / `waterfall` 派发事件，使得被测插件源码中的 `ctx.on(...)` 事件回调函数真正执行。测试库自动校验目标回调函数在测试中确实被触发执行（防止回调一次未跑而空跑通过），且一旦回调函数在执行中抛出异常即直接判测试失败。该原语用于验证回调内部对上游载荷的 `as` 类型断言、`JsonValue` 读取或跨事件共享同一内存引用的 `WeakMap` 关联。
- **往下：测试运行期插件挂载与真实执行校验（专注 Cordis 运行层）**：在测试运行期，测试库读取 `coupling.json` 耦合面快照、当前 `node_modules` 环境与用户定义测试，在测试框架中执行 Cordis 运行层检查（不重复做静态类型探针编译验证与隐含依赖覆盖核对——分别归 `verify` 与 `scan --check --implicit` 脚本）：
  1. **真实 `new Context()` 插件挂载与用户定义测试执行**：在真实 Cordis `new Context()` 上协同插件仓已安装的官方测试包（如 `dsh-*-testkit` / `dsh-client-test-runtime`），并根据耦合面数据记录的依赖服务（`injectedServices`）差集补齐边界测试 Mock 服务，挂载被测插件并运行用户定义测试（包括触发事件驱动插件回调、省略可选服务验证降级处理）；
  2. **真实执行校验**：校验每条用户定义测试确实通过上述耦合面原语执行了至少一次真实的插件挂载或事件驱动（拦截零交互的空函数体 `() => {}` 假通过，直接判 `exit 1`）。

---

## 4. 模块划分与功能架构

`dsh-seam` 由统一 CLI 入口（`cli.mjs`）驱动四个功能模块，支持直接运行命令与通过 `sync` 同步验证脚本与 DSH 耦合面测试库到仓库两种方式：

```text
                       ┌───────────────────────────────────────────┐
                       │              dsh-seam CLI                 │
                       │  仓库同步: sync / check / outdated        │
                       │  直接运行: scan / verify / bump / compat /│
                       │            baseline                       │
                       └─────┬───────────────┬───────────────┬─────┘
                             │               │               │
        ┌────────────────────▼───┐   ┌───────▼───────────┐   ┌▼──────────────────────────┐
        │ 1. 契约扫描与隐含依赖  │   │ 2. 契约验证引擎   │   │ 3. 上游依赖升级与基线校验 │
        │ analyze-dsh-coupling   │   │ engine.ts         │   │ bump-upstream             │
        │                        ├──►│ standard-specs.ts │   │ check-compat              │
        │ 产物: coupling.json    │   │ verify-coupling   │   │ write-baseline            │
        │ 审计: 隐含依赖         │   │ (探针编译+测试库) │   │ 产物: baseline.json       │
        └────────────────────────┘   └───────────────────┘   └───────────────────────────┘
```

### 模块一：契约扫描与隐含依赖检查（`scan`）
对应实现：`payload/scripts/analyze-dsh-coupling.mjs`

- **显式依赖提取**：在插件包根目录 `*.d.ts`、`src/`、`types/`（不含构建产物目录）下收集业务源码与仓内手写独立 `.d.ts`，调用 TypeScript 编译器构建隔离的 `ts.Program`，结合 **AST 语法树遍历**与 **`TypeChecker` 类型分析**（通过 `checker.getTypeAtLocation` 对比各属性读取位置在控制流分析下的收窄后类型与声明类型，提取前置类型收窄守卫与未判空非空约束 `pin: true`，并查询合并后的 `Context` 符号表区分 `Context` 已声明属性与 `Context` 未声明属性），生成结构化的 `coupling.json` 耦合面快照。文件头部携带溯源元数据（`schemaVersion`、`generator: { dshSeam, typescript }`、`generatedAt`，其中测试套件模式下本地运行同步脚本时 `generator.dshSeam` 从 `.dsh-seam.json` 的 `source.ref` 读取，见 [design.md §2.1](docs/design.md#21-耦合面数据)、[§2.2.2](docs/design.md#222-提取插件包数据)；`--write` 在静态耦合面数据内容未变时不重写文件，检测到磁盘已有高于当前工具支持版本的 `schemaVersion` 时对称拒绝覆写并返回 `exit 2`），快照本体包含 7 类信息：
  1. `packages`：从 `@deepseek-ai/*` 导入的类型与值符号；
  2. `injectedServices`：通过 `export const inject` 声明的 Cordis 依赖服务注入清单（静态层用于区分已签名/未签名的 `Context` 未声明属性，测试套件模式运行期供 `mountPlugin` 补齐边界测试 Mock 服务）；
  3. `srcHooks` / `testHooks`：`ctx.on()` / `ctx.emit()` 事件名称与回调参数形态；
  4. `fieldPaths`：上游类型上的属性访问链、前置类型收窄条件（`guards`）、循环遍历来源（`elementOf`）以及直接读取字段的非空约束（`pin: true`）；
  5. `discriminants`：联合类型判别字段与字面量的比较关系；
  6. `augmentations`：源码 `.ts` 中的 `declare module '@deepseek-ai/...'` 接口扩展；
  7. `Context` 未声明属性（`borrowed`）：在 `Context` 上访问、但因源码未显式 `import` 提供方模块的声明扩充（或服务仅在运行时动态挂载）而没有类型声明的服务名。
- **隐含依赖扫描**：自动识别绕过静态类型检查的写法（L0：`as` 类型断言、`: string` 判别字段拓宽、无结构 `JsonValue` 字段读取、`try` 块内断言等）以及针对上游对象的 `WeakMap` 引用、协议正则等静态类型系统无力表达的运行时假设；默认 `scan --check` 仅逐条打印提示，`scan --check --implicit`（**测试套件模式**的 CI 配置）下与用户定义测试做双向核对，拦截未覆盖的隐含依赖或已失效的测试条目。

### 模块二：契约验证与 DSH 耦合面测试库（`verify` / `tests/seam/`）
对应实现：`payload/tests/seam/engine.ts`、`payload/tests/seam/standard-specs.ts`、`payload/scripts/verify-coupling.mjs`

按职责分离提供两种运行方式（[design.md §2.3](docs/design.md#23-执行验证)）：独立 CLI 验证器负责静态类型探针编译验证；DSH 耦合面测试库专注于 Cordis 运行层，不在测试运行期重复做编译验证与隐含依赖覆盖核对：

- **独立 CLI 验证器（`verify` / `verify-coupling.mjs`）**：
  - 面向插件包根目录运行（优先读取已提交的 `coupling.json` 耦合面快照，若无则在内存中即时完成数据收集与验证；monorepo 可通过 `--recursive` 逐个验证插件子包），并支持对照本地 `node_modules`、`--types-root` 或 `--upstream` 混合符号链接树验证。
  - **双 `ts.Program` 隔离编译与归因**：① 探针编译 `ts.Program`（开启 `skipLibCheck: true`）仅装载合成探针中的生产代码显式导入与仓内接口扩展（源码内联 `declare module` 已保存在 `coupling.augmentations` 中自动还原），对未受空值保护的直接读取生成 `Exclude<T, null | undefined>` 非空类型检查，并在编译报 `TS2339` 时对照扫描期记录的 `Context` 属性归属，区分 `Context` 未声明属性（扫描期在 `Context` 上即无类型声明，终端以 `~ borrowed` 逐条披露、不阻断）与上游删字段（扫描期为 `Context` 已声明属性、目标版本中缺失，`exit 1`）；② 仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck`）按文件路径过滤掉外部 `node_modules` 诊断，单独检出插件仓手写独立 `.d.ts` 的内部引用断裂（`exit 1`）。
- **仓库内 DSH 耦合面测试库（`tests/seam/`）**：
  - 在插件仓既有的测试框架（优先适配 **Vitest**，兼容 **`node:test`**）中运行：往上提供协同官方测试包与耦合面数据的高层耦合面测试原语；往下专注于 Cordis 运行层，结合 `coupling.json` 耦合面快照、当前运行环境与用户定义测试，在测试运行期执行真实 `new Context()` 插件挂载与用户定义测试，并校验每条用户定义测试确实通过原语执行了插件挂载或事件驱动；不在运行期重复做静态类型探针编译验证（归 `verify` 脚本）与隐含依赖覆盖核对（归 `scan --check --implicit` 脚本）；另保留 `overrides` 供特定访问点做人工覆盖；概览见 [§3.4](#dsh-耦合面测试库testsseam耦合面原语--测试运行期插件挂载与真实执行校验)。

### 模块三：上游依赖同步升级与基线校验（`bump` / `compat` / `baseline`）
对应实现：`payload/scripts/bump-upstream.mjs`、`payload/scripts/check-compat.mjs`、`payload/scripts/write-baseline.mjs`（均属测试套件模式下由 `sync` 同步入插件仓的通用验证脚本 `scripts/*.mjs`）

- **依赖组同版本升级（`bump`）**：查询 npm 包仓库（npm registry）`next` 标签，将 `package.json` 中所有 `@deepseek-ai/dsh-*` 依赖统一对齐到目标版本，同步更新 `engines.dsh`（支持默认单版本模式与 `--keep-floor` 保留最低兼容版本模式），并结合 npm 包仓库（npm registry）发布时间与已安装依赖包基线（`baseline.json`）记录的 `integrity` 哈希检测“版本号不变但重新发包”。
- **`engines.dsh` 兼容范围校验（`compat`）**：直接调用 `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility` 官方接口，验证 `engines.dsh` 的最低版本准入与 `-0` 预发布版本上界拦截是否按预期生效。
- **已安装依赖包基线（`baseline`）**：提取 `node_modules/@deepseek-ai/*` 实际安装版本与 `integrity` 哈希写入 `baseline.json`，供 `bump --check` 与插件仓基线测试比对。

### 模块四：工具同步文件的同步与完整性检查（`sync` / `check` / `outdated`）
对应实现：`cli.mjs`

- **同步验证脚本与 DSH 耦合面测试库（`sync`）**：将 `payload/` 下的通用验证脚本（`scripts/*.mjs`）与 DSH 耦合面测试库（`tests/seam/`）复制到插件仓库（工具自身的机制回归测试与自检夹具留在本仓自检，不写入插件仓），并在 `.dsh-seam.json` 中记录来源仓库地址（`source.repo`，归一化为 https 形式）、来源提交（`source.ref`）与每个同步文件的 `sha256` 哈希——清单完全可移植，不含任何本机绝对路径。若检测到目标文件存在未提交回上游的本地修改，`sync` 会拒绝覆盖以保护本地排障现场；再次 sync 时会提示上一次同步落后来源仓多少个提交。
- **工具同步文件完整性校验（`check`）**：**纯离线门禁**——只比对插件仓内工具同步文件与 `.dsh-seam.json` 记录的哈希，不定位 dsh-seam 源仓、不联网。外部 fork 的消费仓、无网 CI 均可直接运行；旧格式清单（含 `source.path`）兼容放行并提示重新 sync 补记溯源。
- **上游新版本提醒（`outdated`）**：联网（`git ls-remote`）提示上游默认分支 HEAD 与 semver 最新 tag 相对当前同步版本的状态。仅作终端提醒，不具备阻断权力：网络不可达只提示跳过，恒退出 0；仅传参错误或缺清单时返回非零退出码。

---

## 5. 检查边界与职责划分

### 5.1 编译期类型接触面五层来源（L0–L4）与分类处理规则

[docs/problem-scope.md](docs/problem-scope.md) 将插件兼容性问题空间按生命周期切分为**装配层**、**`tsc` 编译层**与 **Cordis 运行层**（其中 `package.json` 的 `"main"` / `"types"` / `"exports"` 模块寻址入口由 `tsc` `NodeNext` 模块解析器 `TS2307` 直接接管，见 [problem-scope.md §2.1.1](docs/problem-scope.md#211-packagejson-在装配层与-tsc-编译层之间的职责划分)）。在 `tsc` 编译层，插件源码接触的上游类型按来源分为五层（`L0`–`L4`，见 [problem-scope.md §2.2.2](docs/problem-scope.md#222-编译期类型接触面的来源)）：
- **L0（绕过静态类型检查）**：源码使用 `as` 类型断言、`: any`、判别字段拓宽为 `: string`、读取无结构的 `JsonValue` 等写法，切断了与上游 `.d.ts` 的静态类型连接；
- **L1（源码显式 `import`）**：当前源码文件顶部显式写入 `import ... from '@deepseek-ai/...'`，`tsc` 直接加载对应上游包的 `.d.ts`；
- **L2（本插件仓自身的类型扩展）**：插件在自身仓库内编写了 `declare module '@deepseek-ai/...'`，分为仓内手写的**独立 `.d.ts` 声明文件**（收集范围为插件包根目录 `*.d.ts`、`src/`、`types/`，不含构建产物目录）与 `.ts` 业务源码内部的**源码内联声明扩展**；
- **L3（未显式导入的间接声明合并）**：类型扩展来自其他插件包或同仓其他文件（当前源码文件顶部并未显式 `import` 提供方），仅在整仓编译时借助全局声明合并间接可见；
- **L4（跨插件动态注入服务）**：源码访问其他插件在运行时动态挂载到 `Context` 上的服务 `ctx.someService`（通常配合 `export const inject = ['someService']`）。

`dsh-seam` 对这五层类型来源按三类职责边界分别处理，做到既不漏报真实破坏、也不对 `Context` 未声明属性误报（对应的开发与代码红线见 [AGENTS.md](AGENTS.md)）：

| 依赖类别 | 声明来源 | `dsh-seam` 处理方式 | 检查结果 |
| --- | --- | --- | --- |
| **有明确类型来源的依赖（L1 + L2）—— `Context` 已声明属性** | L1 源码显式 `import ... from '@deepseek-ai/...'`；L2 仓内手写独立 `.d.ts` 声明文件与源码 `.ts` 内联 `declare module '@deepseek-ai/...'` | 探针编译 `ts.Program`（`skipLibCheck: true`）只加载 L1–L2 显式声明类型，等强重放前置收窄条件并对未受空值保护的直接读取生成 `Exclude<T, null \| undefined>` 非空检查（`pin: true`）；仓内独立 `.d.ts` 检查 `ts.Program`（关闭 `skipLibCheck` 并按文件路径过滤外部 `node_modules` 诊断）单独检验手写独立 `.d.ts` 的内部引用完整性 | 字段删改、签名不兼容、非空字段变可空、仓内手写独立 `.d.ts` 内部引用断裂 → **报错阻断 (`exit 1`)** |
| **`Context` 未声明属性（L3 + L4）** | L3 未显式导入的间接声明合并（源码未显式 `import` 提供方模块的声明扩充）；L4 跨插件动态注入的 `ctx.<service>` 服务（仅在运行时动态挂载） | 不强行加载源码未显式导入的包，而是根据探针编译报出的属性缺失（`TS2339`）对照扫描期记录的 `Context` 属性归属（查询合并后的 `Context` 符号表，区分 `Context` 已声明属性与 `Context` 未声明属性）与 `injectedServices`，区分已声明 `inject`（`signed via inject`）与未声明 `inject` 者（`unsigned`）；若原本属于 L1–L2 显式声明、扫描期为 `Context` 已声明属性的字段在上游被删，则判为上游删字段 | `Context` 未声明属性（终端标注 `~ borrowed`）→ 终端逐条列出并放行 (`exit 0`)；`Context` 已声明属性被上游删除 → **报错阻断 (`exit 1`)** |
| **主动绕过静态类型检查的写法（L0）** | 上游变量或判别字段上的 `as` 类型断言、`: string` 字面量拓宽、`: any`、无结构 `JsonValue` 读取等（`scan` 同时点名上游对象 `WeakMap` 引用与协议正则等静态类型无力表达的运行时假设） | 归入隐含依赖，由 `tsc` 编译层点名暴露并移交 **Cordis 运行层**，不生成强类型编译探针（避免触发连锁误报） | 默认 `scan` / `scan --check`（**零配置模式 / 单文件契约模式**）仅在终端逐条列出并放行（`exit 0`）；**测试套件模式**下由 `scan --check --implicit` 按隐含依赖的唯一标识把源码扫描出的隐含依赖与用户定义测试逐条比对、确保**一一对应**；仓内 DSH 耦合面测试库在测试框架中另校验运行时测试**真实执行**：存在未覆盖的隐含依赖或已失效的测试条目、零交互的空函数测试或断言失败 → **报错阻断 (`exit 1`)**；一旦开启该门禁，用户定义测试缺失或语法损坏不可读 → **未能完成验证 (`exit 2`)** |

### 5.2 适用范围与职责划分（工具链 vs 插件仓）

- **适用范围**：严格限定为 **DSH / Cordis 插件**（基本操作单位为单个 DSH 插件 npm 包根目录，通过 `package.json` 声明 `@deepseek-ai/*` 依赖、或包含 `dsh` / 非空 `engines.dsh` 字段识别，见 [problem-scope.md §2.1](docs/problem-scope.md#21-装配层packagejson-与依赖树装配进-tsc-之前)、[design.md §2.2.1](docs/design.md#221-定位待检插件包)）。既未声明任何 `@deepseek-ai/*` 依赖也未包含 `dsh` / `engines.dsh` 字段的非插件普通目录与外围独立仓库，以及存在静态类型耦合或声明了 `@deepseek-ai/*` 依赖但本地（含父级 workspace）未安装 `node_modules/@deepseek-ai`（且未通过 `--types-root` 或 `--upstream` 指定外部类型目录）的仓库，均会在数据收集或环境准备阶段判定为**未能完成验证（`exit 2`）**（见 [design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)），绝不以空跑假阴性放行。
- **与相邻工具及插件仓测试的分工（[problem-scope.md §2.3.2](docs/problem-scope.md#232-cordis-运行层内部的职责划分)）**：`dsh-seam` 在装配层与 `tsc` 编译层做静态契约裁决，并在测试套件模式下辅助插件完成挂载与事件驱动，核对隐含依赖（L0 绕过点）是否均已被插件仓的运行时测试覆盖且触发了真实的插件挂载或事件交互；进入 Cordis 运行层后，**真实宿主环境下的安装与启动契约**（在真实完整宿主环境中安装并启动插件、装载 `dsh.client.inject` 前端模块）只需在真实宿主环境中实际安装并启动插件即可自动完成验证（如社区项目 [dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)），而**插件挂载、业务事件回调与 L0 隐含依赖**的具体业务场景构造与断言则由插件仓自身的运行时测试完成。
- **文件所有权划分**：

| 文件类别 | 具体文件 / 模块 | 所有权与职责边界 |
| --- | --- | --- |
| **工具同步文件** | 通用验证脚本 `scripts/*.mjs`、DSH 耦合面测试库 `tests/seam/` | 归属 `dsh-seam`：由 `sync` 单向复制到插件仓并由 `.dsh-seam.json` 锁定 SHA-256 哈希；不包含特定插件的业务规则（工具自身的机制回归测试与自检夹具留在本仓自检，不写入插件仓） |
| **`coupling.json` 耦合面快照** | `coupling.json` | 归属插件仓（由 `scan --write` 生成）：持久化环境溯源、`tsc` 编译层静态耦合数据与 `injectedServices`，锚定已知良好上游版本下的调用面与 `Context` 声明归属，始终依托插件包根目录与 `package.json` 及手写独立 `.d.ts` 协同工作，并供测试套件模式运行期读取；随源码变更在 PR 中一起提交审阅 |
| **用户定义测试** | `tests/seam.test.ts`（文件名示例） | 归属插件仓（**测试套件模式**下唯一需自建维护的构件）：借用 DSH 耦合面测试库原语覆盖隐含依赖并编写运行时断言，按需声明人工覆盖（`overrides`）；一行调用接入测试框架，由测试库在测试期执行真实 `new Context()` 插件挂载与运行时测试 |
| **已安装依赖包基线与兼容配置** | `baseline.json`、`package.json`（`engines.dsh`） | 协同维护：工具链记录已安装 `@deepseek-ai/*` 的 `integrity` 哈希并在 `bump --check` 中检测同版本重发；已记录哈希与实际安装包的逐项比对由插件仓自己的基线测试执行 |

- **长期核心模块 vs 阶段性辅助模块**（[problem-scope.md §1](docs/problem-scope.md#1-dsh-插件现况)）：`scan` 与 `verify`（耦合面数据提取与兼容性验证）应对动态插件缺乏双向兼容检查的长期架构问题，是长期核心模块；`bump`、`baseline`、`compat` 是针对上游预发布阶段（缺乏 SemVer 兼容承诺、`dist-tag` 不同步、同版本号重新发包）的阶段性辅助模块，待上游发布流程规范化后即可按条件退场。

### 5.3 各边界面的语义与处理指引（查不了的部分交给谁）

`dsh-seam` 的检查能力有明确边界（完整三层问题空间与职责边界见 [docs/problem-scope.md](docs/problem-scope.md)）。scan 报告与 `verify` 输出中的边界标注只做简要语义说明，**每种边界具体怎么处理、找谁**以本表为准：

| 边界 | 语义（为什么查不到） | `dsh-seam` 覆盖的部分 | 查不了的部分怎么处理（找谁） |
| --- | --- | --- | --- |
| **纯 JS / manifest 注入形态**（`dsh.client.inject` 模块、`dsh.bundle.patch` 补丁；源码无 import 与类型注解） | 宿主在运行时注入的模块没有进入源码类型系统，无类型可锚定 | scan 报告的「manifest 声明面」标注列出全部声明；`verify --upstream` 向 npm 包仓库（npm registry）探测 `dsh.client.inject` 引用包是否存在（上游改名/下架 → 显式报错） | 注入模块的**接口形状与宿主装载兼容**归运行时检查工具（如 [dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)：真装真启动）；`dsh.bundle.patch` 代码补丁在具体业务路径下的运行行为归插件仓自己的运行时冒烟测试 |
| **上游签名漂移拿不到数据**（返回类型改可空/`void`、非空字段变可空） | ——（这不是盲区，是 `verify` 的核心覆盖面，列在此处作对照） | 探针编译期报错：字段删改、签名不兼容、非空变可空、仓内独立 `.d.ts` 内部引用断裂 → `exit 1` | 无需额外处理：升级依赖后跑 `verify` 即可 |
| **上游向联合类型新增枚举值、插件未处理** | TS 只在联合类型**删除**字面量时报 TS2367；**新增**枚举值时插件的 `switch`/`===` 不含新值不会报错（TS 不要求穷尽） | 无（明确声明不覆盖） | 人工审查：升级后对照上游变更说明，检查自己代码对判别字段的分支处理是否需要补新值；插件仓可在自己的测试里加穷尽性检查（如 `assertNever` 风格的兜底分支） |
| **资源文件实体缺失 / 数据可解析但语义为空 / `.d.ts` 类型未变而运行时行为、时序或对象引用（`WeakMap` Identity）改变** | 类型系统只描述静态数据形状，磁盘附属资源存在性、跨事件触发时序、前后事件传入对象是否为同一堆内存实例（浅拷贝导致 `WeakMap` 失配）及字段动态值语义无法用静态类型表达 | 静态类型探针不覆盖（其中针对上游对象的 `WeakMap` 引用由 `scan` 识别为隐含依赖点名提示，移交运行层） | 插件仓自身的 Cordis 运行层白盒测试/冒烟验证；宿主通用装载与启动契约属外部通用运行时巡检工具范围 |
| **绕过类型检查的写法（L0：`as` 断言、`: any`、字面量拓宽等）** | 这些写法在源码层面主动放弃了类型检查，为其生成强类型探针会连锁误报 | `scan` 将其作为隐含依赖逐条点名，不静默 | **测试套件模式**在用户定义测试中覆盖隐含依赖，并用 DSH 耦合面测试库原语编写运行时断言（见 §5.1 第三行）；存在未覆盖的隐含依赖或已失效的测试条目，或测试零真实交互（空函数）→ `exit 1` 报错阻断 |

两条输出语义与环境边界的补充说明：

- **未定位到待检插件包 / 缺依赖环境（`exit 2`）与零静态探针插件 `0/0 probes`（`exit 0`）的区分**：既未声明 `@deepseek-ai/*` 依赖也未包含 `dsh` / `engines.dsh` 字段的无关目录（含 monorepo 根目录未加 `--recursive` 或 `--recursive` 命中 0 个插件子包），以及存在静态类型耦合或声明了 `@deepseek-ai/*` 依赖但本地未安装 `node_modules/@deepseek-ai`（且未指定 `--types-root` / `--upstream`）的仓库，会在数据收集或环境准备阶段作为**未能完成验证（`exit 2`）**直接阻断（[design.md §2.2.1](docs/design.md#221-定位待检插件包)、[§2.3.1](docs/design.md#231-准备环境)）；通过插件包准入但无静态类型锚定面的合法插件（包括已声明并安装了 `@deepseek-ai/dsh-*` 依赖的纯 JS 插件，以及仅通过 `package.json#dsh` / `engines.dsh` 准入、无 `@deepseek-ai/*` npm 依赖的纯清单形态插件），进入问题空间裁决后输出 `0/0 probes compile clean [no type-anchored surfaces ...]` 显式边界提示并放行（`exit 0`，避免将零静态探针误读为“类型契约检查通过”）。
- **TypeScript 编译器内核加载与回退（[design.md §2.3.1](docs/design.md#231-准备环境)）**：单仓检查优先加载插件包自身安装的 `typescript`，插件包未安装或遇到尚未暴露经典 Compiler API 的 `typescript@7.0.x`（Go 原生重写版，`7.0.x` 根导出仅为 4 行版本存根）时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核（仅当插件仓与工具侧均无暴露经典 Compiler API 的 `typescript` 内核时返回 `exit 2`）；实际使用的编译器版本记录在 `coupling.json` 耦合面快照头部的 `generator.typescript` 中。

---

## 6. 本仓库开发与设计文档

- **问题空间与职责边界**：DSH 插件四项现况、三层生命周期兼容性问题空间（装配层 / `tsc` 编译层 / Cordis 运行层）、五层编译期类型来源（L0–L4）与工具/插件仓职责切分见 [docs/problem-scope.md](docs/problem-scope.md)。
- **核心设计与验证机制**：问题空间与工具结果空间边界（`exit 0` / `exit 1` / `exit 2` 真阴性与真阳性界限）、`coupling.json` 耦合面快照结构以及「收集数据（定位待检插件包 / 提取插件包数据）$\to$ 执行验证（准备环境 / 执行裁决）」两步验证机制见 [docs/design.md](docs/design.md)。
- **开发契约与工程红线**：闭合职责边界原则、仓库布局、本地检查命令与代码工程约定见 [AGENTS.md](AGENTS.md)。

本仓库日常自检命令（要求 Node.js ≥ 24.9）：

```sh
npm run typecheck   # 运行 TypeScript 类型检查
npm test            # 编译并运行全部机制回归测试
npm run check       # 依次执行 typecheck 与 test
```
