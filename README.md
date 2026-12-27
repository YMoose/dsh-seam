# dsh-seam

DeepSeek Harness（DSH）Cordis 插件上游兼容性检查工具——在插件仓直接按编译单元执行源码单独编译与参照基线核对，完成跨版本静态类型检查、装配层校验，并逐条暴露需由运行时测试覆盖的隐含依赖。

`dsh-seam` 支持零配置直接运行，无需向插件仓库写入任何文件，也不在插件仓引入第三方依赖：

```sh
# 零配置快速检查（不向仓库写入任何文件，直接验证当前仓库与已安装 DSH 依赖的兼容性）
npx github:YMoose/dsh-seam#v0.2.0 verify --repo .

# 不修改本地 package.json 与 node_modules，提前跨版本预演目标 DSH 版本的兼容性
npx github:YMoose/dsh-seam#v0.2.0 verify --repo . --upstream next
```

典型输出：

```text
i 包：my-plugin（数据：内存扫描；配置：tsconfig.json；环境：--upstream next（@deepseek-ai/dsh@0.2.3-rc.1）；TypeScript 6.0.3 / plugin）
✗ [单独编译] TS2339: Property 'title' does not exist on type 'Session'. @ src/observer.ts:42
✗ [非空约束] @deepseek-ai/cordis:Context.sessions.get().summary 在目标版本变为可空（string | undefined） @ src/observer.ts:68
```

> 输出标注释义：`!` 指按职责边界披露的非阻断信息（如 `Context` 未声明属性、隐含依赖、manifest 声明面或无 TypeScript 源码耦合面提示）；`✗` 指阻断性违约（`exit 1`，上例分别为上游删除字段与未受空值保护的直接读取字段变为可空）。

## 目录

1. [核心机制](#1-核心机制)
2. [CLI 命令与同步文件速查](#2-cli-命令与同步文件速查)
3. [渐进式接入指南（零配置 / 单文件契约 / 测试套件）](#3-渐进式接入指南零配置--单文件契约--测试套件)
4. [模块划分与功能架构](#4-模块划分与功能架构)
5. [检查边界与职责划分](#5-检查边界与职责划分)
6. [本仓库开发与设计文档](#6-本仓库开发与设计文档)

---

## 1. 核心机制

`dsh-seam` 立足插件仓自身源码，围绕四项机制解决仅靠原生 `tsc --noEmit` 与常规依赖更新工具无法覆盖的问题：

1. 源码单独编译与跨版本定向重定向（[problem-scope.md §2.2](docs/problem-scope.md#22-tsc-编译层静态模块寻址与类型契约编译期--tsc-compiler-api-管辖)、[design.md §2.3.1](docs/design.md#231-准备环境)、[§2.3.2](docs/design.md#232-执行裁决)）
   按插件包自身的 `tsconfig` 编译单元分别构造 `ts.Program`（开启 `skipLibCheck: true`），由 TypeScript 编译器直接校验源码中的模块导入、字段与方法读取、函数与事件监听（包括内联回调与具名函数引用）的参数和返回值、判别字面量以及源码内联 `declare module`。跨版本验证（`--upstream` / `--types-root`）时，仅将 `@deepseek-ai/*` 重定向到临时混合符号链接树（并在该树内保持同版 `@deepseek-ai/dsh-*` 与 `@deepseek-ai/cordis` 共享同一 `Context` 实例、忽略插件 `tsconfig#paths` 中指向本地 `@deepseek-ai/*` 的映射），其余第三方依赖与插件内部路径别名（如 `@/*`）照常按插件本地配置解析。
2. 参照基线锚定与原生 `tsc` 盲区补齐（[problem-scope.md §2.2.3](docs/problem-scope.md#223-在插件仓直接跑原生-tsc无法覆盖的问题)、[design.md §2.1](docs/design.md#21-耦合面数据)、[§2.3.2](docs/design.md#232-执行裁决)）
   在兼容性良好的上游版本下扫描提取 `tsc` 编译层数据（显式耦合清单与参照基线），可保存在内存中即扫即验，也可持久化为 `coupling.json` 耦合面快照：
   - 遇到 `Context` 属性缺失诊断（`TS2339` / `TS2551`）时，对照参照基线中记录的 `Context` 已声明属性区分阻断性的上游删字段（`exit 1`）与非阻断的 `Context` 未声明属性（终端披露）；
   - 在目标版本源码 `ts.Program` 上对照参照基线中标记为未受空值保护的直接读取路径（`nonNull`），检查该读取位置经控制流收窄后的类型是否变为含 `null` 或 `undefined`，变可空即按源码精确 `file:line` 报错（`exit 1`）；
   - 另行构造关闭 `skipLibCheck` 的 `ts.Program`（过滤外部 `node_modules` 诊断），单独检出插件包手写独立 `.d.ts` 的内部引用断裂与声明合并冲突（`exit 1`）。
3. 显式编译配置三级优先级，不做仓库布局猜测（[design.md §2.2.2](docs/design.md#222-提取插件包数据)）
   编译单元按「命令行 `--tsconfig` → `coupling.json` 记录的显式配置（含 `--recursive` 逐包沿用）→ 默认读取根 `tsconfig.json`（含标准 `references`）」确定；无 `tsconfig.json` 时回退默认编译选项扫描根目录 `*.d.ts`、`src/`、`types/`。每个编译单元仅剔除构建产物（`outDir` / `declarationDir` 及带同名 `.js` 的编译产物 `.d.ts`）与 `dsh-seam sync` 写入的工具同步文件，不猜测测试或脚本路径；需要隔离测试或脚本时，由插件仓拆出独立 `tsconfig` 并通过 `--tsconfig` 指定。
4. 严格三态退出码契约、装配层校验与零第三方依赖分发（[problem-scope.md §2.1](docs/problem-scope.md#21-装配层packagejson-与依赖树装配tsc-类型检查之外)、[design.md §1](docs/design.md#1-问题空间与工具结果空间边界--工具行为契约)、[AGENTS.md](AGENTS.md)）
   严格区分问题空间内裁决（`exit 0` 兼容、`exit 1` 不兼容 / 契约违约）与问题空间外未能完成验证（`exit 2`，如参数非法、未定位到插件包、缺少 `node_modules/@deepseek-ai`、快照或 `tsconfig` 损坏、源码语法错误、网络或编译器环境失守；多包递归按 `2 > 1 > 0` 聚合）。同时在装配层核对 `@deepseek-ai/dsh-*` 依赖组同版对齐（lockstep）、`engines.dsh` 准入范围、`dsh.bundle.patch` 字段格式与包内补丁文件存在性、`dsh.client.inject` 声明格式与在线存在性提示，以及 `dsh.client.external` 声明合法性（格式合法且不得引用自身包名）与目标版本 `@deepseek-ai/dsh-*` 硬性存在性。

---

## 2. CLI 命令与同步文件速查

### 2.1 CLI 命令速查

```text
usage: dsh-seam <command> [options]
  scan   [--write | --check [--implicit] | --json] [--tsconfig <path>] [--recursive] [--root <dir>]
  verify [--upstream <ver|tag> | --types-root <dir>] [--tsconfig <path>] [--recursive] [--root <dir>]
  sync   [--into <dir>] [--source <dir>] [--update]
```

- `scan`：扫描插件源码的 `tsc` 编译层数据与隐含依赖。
  - 默认：打印耦合面摘要报告，不写盘；
  - `--write`：幂等写入 `coupling.json` 耦合面快照（传入 `--tsconfig` 时将该相对路径列表一并写入 `coupling.json`；未变时不刷新 `generatedAt` 时间戳；允许将不兼容旧版原地迁移为当前版本，拒绝覆写高版本快照）；
  - `--check`：比对当前源码新扫出的目标依赖包、显式编译配置与 `tsc` 编译层数据是否与 `coupling.json` 一致（默认对隐含依赖仅打印提示、不阻断）；
  - `--check --implicit`（测试套件模式使用）：追加隐含依赖门禁——用户定义测试缺失或语法损坏判 `exit 2`，存在未关联 `defineSeamTest` 的隐含依赖或已失效的测试条目判 `exit 1`；
  - `--json`：将规范化快照 JSON 输出到标准输出（与 `--recursive` 互斥）；
  - `--tsconfig <path>`：可重复指定一个或多个插件包内 `tsconfig` 路径（与 `--recursive` 互斥）；
  - `--recursive`：统一解析 `package.json#workspaces` 与 `pnpm-workspace.yaml` 枚举全部插件子包、打印发现表并逐包执行（各子包自动沿用自身 `coupling.json` 记录的显式 `tsconfig`）。
- `verify`：在插件包根目录依次执行装配层检查、源码单独编译与非空参照基线核对，以及包内独立 `.d.ts` 检查。
  - 若存在 `coupling.json` 耦合面快照，直接读取其作为参照基线与目标上游包清单（不依赖本地 `node_modules` 重提类型基线，同时通过纯源码 AST 核对 `declarationFiles`、`imports` 与 `augmentations` 未相对快照发生结构漂移，存在漂移判 `exit 2` 提示先运行 `scan --write`）；无快照时在内存中即时扫描并验证；
  - `--types-root <dir>`：离线跨版本验证，将 `@deepseek-ai/dsh-*` 严格锚定至指定目录，非 `dsh-*` 基础包本地优先、`types-root` 补充；
  - `--upstream <ver|tag>`：联网跨版本预演，从 npm 包仓库（npm registry）同版拉取目标版本 `@deepseek-ai/dsh-*` 及其间接依赖（目标版本缺失静态耦合面直接引用的子包时不回退旧版或本地副本、直接判 `exit 1`），同时按目标版本探测 `package.json#dsh.client.inject`（未找到时终端提示、不阻断）与 `package.json#dsh.client.external` 中 `@deepseek-ai/dsh-*` 引用包的存在性（未找到直接判 `exit 1`）；
  - `--tsconfig <path>` / `--recursive` / `--root <dir>`（别名 `--repo <dir>`）：含义同 `scan`。
- `sync`：将通用验证脚本与 DSH 耦合面测试库从 `payload/` 单向同步到插件仓库。
  - 同步前检查消费仓目标路径与源仓 `payload/` 是否存在未提交修改，消费仓非 Git 仓库、任一侧有未提交修改或受管路径包含符号链接时拒绝执行（`exit 2`），同步时自动清理废弃同步文件且不触碰插件仓自有脚本；
  - `--update`：联网查询 `dsh-seam` 远端最新正式 SemVer tag（忽略预发布 tag），有新版时自动拉取并同步更新。

### 2.2 `sync` 同步文件清单（`payload/` 映射）

执行 `sync` 时仅同步两类文件至消费仓并保持相对路径：

- `scripts/dsh-seam.mjs`：离线 CLI 入口（支持 `scan` / `verify`、`--tsconfig` 与 `--recursive`）。
- `scripts/lib/**/*.mjs`：编译单元发现、耦合面提取、快照校验、装配层检查、跨版本环境装配、源码单独编译与独立 `.d.ts` 检查核心模块。
- `tests/seam/index.mjs`：DSH 耦合面测试库运行时实现（`defineSeamTest`、`mountPlugin`、`runSeamTests`、`createMockService`，优先适配 Vitest、兼容 `node:test`）。
- `tests/seam/index.d.mts`：DSH 耦合面测试库 TypeScript 类型声明。

> 工具自身的机制回归测试（`payload/tests/mechanism/*.test.mjs`）仅留在 `dsh-seam` 本仓自检，不写入插件仓。

---

## 3. 渐进式接入指南（零配置 / 单文件契约 / 测试套件）

检查严格度与接入深度成正比（[design.md §3](docs/design.md#3-渐进式接入)），插件可按阶段平滑升级：

- 操作单位与 workspace 发现：`scan` / `verify` 以单个 DSH 插件 npm 包根目录为基本单位（通过 `package.json` 依赖段声明 `@deepseek-ai/*`、或包含 `dsh` / 非空 `engines.dsh` 字段识别），支持向上查找 workspace 根目录的 `node_modules/@deepseek-ai`；monorepo 根目录使用 `--recursive` 逐包检查。未定位到合法插件包或 `--recursive` 命中 0 个插件子包时返回 `exit 2`。
- 版本固定约定：以下示例统一使用 `#v0.2.0`。在对应正式 tag 发布前，请替换为具体提交哈希 `#<commit-sha>` 或本地路径 `node /path/to/dsh-seam/cli.mjs`。CI 中请固定 `#<ref>`，不要跟随浮动分支。
- 环境要求：Node.js ≥ 24.9；优先加载插件包自身安装的 `typescript`（支持 5.x / 6.x 经典内核与 ≥ 7.1.2 原生内核，已在 6.0.3 与 7.1.2 上验证），未安装或遇到过渡版 `typescript@7.0.x` 时自动回退至工具侧编译器内核。测试套件模式还要求测试位于 `tests/`，且插件仓具备既有的 Vitest 或 `node:test` 测试管线。

### 3.1 三种接入模式对比

- 零配置模式（即时体检）：0 文件写入。前提为已安装本地依赖（或传入 `--types-root` / `--upstream`）。在内存中扫描参照基线并直接单独编译插件源码，当场验证装配层、`tsc` 编译层与非空约束。
- 单文件契约模式（轻量门禁）：在插件包根目录提交 `coupling.json`。前提为锁定依赖安装（如提交锁文件）。持久化已知良好上游版本下的参照基线（防止升级本地 `node_modules` 后，上游删除 `Context` 已声明属性被误判为 `Context` 未声明属性而漏放，或非空变可空失去旧版参照）、在 PR diff 中显式展示上游耦合变更，并通过 `scan --check` 防止改源码忘更快照。
- 测试套件模式（接入运行层测试）：提交 `coupling.json` + 通过 `sync` 同步验证脚本与 DSH 耦合面测试库（`tests/seam/`）+ 开发者编写用户定义测试（如 `tests/seam.test.ts`）。前提为插件仓具备 Vitest 或 `node:test` 管线。在单文件契约模式基础上进入 Cordis 运行层：由 `scan --check --implicit` 按唯一标识核对隐含依赖关联，由耦合面测试库提供真实 `new Context()` 插件挂载与事件驱动原语，并校验每条用例至少产生一次挂载或事件派发。

### 3.2 零配置模式

无需修改插件仓库任何文件，在插件包根目录直接执行：

```sh
# 1. 在内存中提取参照基线并针对当前 node_modules 执行单独编译与非空核对
npx github:YMoose/dsh-seam#v0.2.0 verify --repo .

# 2. 跨版本预演目标上游版本（不改动本地依赖）
npx github:YMoose/dsh-seam#v0.2.0 verify --repo . --upstream next

# 3. 查看耦合面摘要与隐含依赖列表（若需隔离测试/脚本，可指定生产 tsconfig）
npx github:YMoose/dsh-seam#v0.2.0 scan --root . --tsconfig tsconfig.build.json
```

### 3.3 单文件契约模式

适合希望以最小改动获得编译期参照基线与 PR diff 审阅能力的插件仓库：

1. 生成并提交 `coupling.json`（若需指定生产 `tsconfig`，写入时传一次 `--tsconfig` 即可持久记录）：

```sh
npx github:YMoose/dsh-seam#v0.2.0 scan --root . --write
# 如需隔离测试/脚本或同时检查多份配置，例如：
# npx github:YMoose/dsh-seam#v0.2.0 scan --root . --write --tsconfig tsconfig.build.json
git add coupling.json
```

2. 在 CI 中配置两条检查命令（若 `coupling.json` 已记录显式 `tsconfig`，后续自动沿用，无需重复传参）：

```sh
# 检查 1：防止修改插件源码后忘记同步更新 coupling.json
npx github:YMoose/dsh-seam#v0.2.0 scan --root . --check

# 检查 2：按 coupling.json 参照基线执行装配层检查、源码单独编译、非空核对与独立 .d.ts 检查
npx github:YMoose/dsh-seam#v0.2.0 verify --repo .
```

> 默认 `scan --check` 仅校验 `coupling.json` 与源码是否同步，隐含依赖只在终端逐条提示、不阻断 CI（`exit 0`）；开启隐含依赖标识对账门禁需追加 `--implicit`（见 §3.4）。

### 3.4 测试套件模式（DSH 耦合面测试库 + 用户定义测试）

适合核心生产插件：在 `coupling.json` 基础上通过 `sync` 接入离线验证脚本与 DSH 耦合面测试库（`tests/seam/`），由开发者编写用户定义测试（如 `tests/seam.test.ts`），验证脚本与耦合面测试库按职责分离协同：

- `coupling.json` 耦合面快照（工具 `scan --write` 生成）：静态验证的参照基线，也是测试库在运行期读取 `injectedServices` 的耦合面数据。
- 验证脚本（`scripts/`）与 DSH 耦合面测试库（`tests/seam/`）（工具 `sync` 同步）：验证脚本负责静态快照校验、源码单独编译验证与隐含依赖标识对账；测试库专注于 Cordis 运行层，仅依赖 `@deepseek-ai/cordis` 与 Node.js 内置模块，优先适配 Vitest、兼容 `node:test`，在测试运行期提供 `mountPlugin`、`createMockService`、事件派发校验原语（`emit` / `parallel` / `serial` / `bail` / `waterfall`）与 `runSeamTests`。
- 用户定义测试（如 `tests/seam.test.ts`，插件开发者自建维护）：使用 `defineSeamTest(id, fn)` 关联源码隐含依赖的唯一标识并编写运行时测试，通过 `runSeamTests({ plugin, tests, stubs })` 接入测试框架，由测试库执行真实 `new Context()` 插件挂载，并检查每条用例至少触发过一次插件挂载或事件派发（拦截空函数 `() => {}`；是否执行到目标表达式、是否接入真实上游服务而非手写 `stubs` 及断言质量由插件仓自身测试保证）。当前 `runSeamTests` 聚焦于经由 `mountPlugin` 与事件派发验证的 Cordis 挂载型用例；浏览器端 UI 渲染（如 `@deepseek-ai/dsh-client-test-runtime` 与 React 组件测试）及无需挂载插件的独立纯函数，暂由插件仓自身的 DSH 与 React 测试直接覆盖。

接入步骤：

```sh
# 1. 同步验证脚本与 DSH 耦合面测试库
npx github:YMoose/dsh-seam#v0.2.0 sync

# 2. 生成或更新 coupling.json（编写 tests/seam.test.ts 关联 scan 列出的隐含依赖）
node scripts/dsh-seam.mjs scan --write

# 3. CI 检查：快照同步与隐含依赖标识对账门禁 + 装配层与单独编译验证 + 运行用户定义测试
node scripts/dsh-seam.mjs scan --check --implicit
node scripts/dsh-seam.mjs verify
npm test
```

上游依赖与工具链升级流程：

1. 升级上游依赖并验证：更新 `package.json` 中的 `@deepseek-ai/dsh-*` 与 `engines.dsh` 后执行 `npm install --ignore-scripts`，运行 `node scripts/dsh-seam.mjs verify` 与 `npm test`。
2. 升级 `dsh-seam` 工具链：执行 `npx github:YMoose/dsh-seam#<tag> sync --update` 联网检测并同步最新正式 tag，按需运行 `node scripts/dsh-seam.mjs scan --write` 更新快照。
   > 从 `0.1.0` 升级时，`sync` 会自动清理 `scripts/lib/` 与 `tests/seam/` 下的废弃同步文件，但不触碰插件仓其他目录；需手动删除旧版残留的 `.dsh-seam.json`、`tests/contracts/` 及 `scripts/` 顶层旧验证脚本，再运行 `scan --write` 将旧版 `coupling.json` 原地迁移至 `schemaVersion: 2`。

---

## 4. 模块划分与功能架构

`dsh-seam` 由统一 CLI 入口（`cli.mjs`）驱动三个模块：

```text
                       ┌───────────────────────────────────────────┐
                       │              dsh-seam CLI                 │
                       │  直接运行: scan / verify                  │
                       │  仓库同步: sync [--update]                │
                       └──────────┬─────────────────────┬──────────┘
                                  │                     │
             ┌────────────────────▼───┐         ┌───────▼────────────────┐
             │ 1. 耦合面提取与隐含依赖│         │ 2. 装配与单独编译验证  │
             │ scripts/lib/sources    │         │ scripts/lib/assembly   │
             │ scripts/lib/extract    ├────────►│ scripts/lib/env        │
             │ scripts/lib/implicit   │         │ scripts/lib/verify-src │
             │ 产物: coupling.json v2 │         │ scripts/lib/dts-check  │
             │ 门禁: --check --implicit│        │ 运行库: tests/seam/    │
             └────────────────────────┘         └────────────────────────┘
```

### 模块一：耦合面提取与隐含依赖检查（`scan`）

对应实现：`payload/scripts/lib/commands/scan.mjs`、`sources.mjs`、`worlds.mjs`、`path-model.mjs`、`extract.mjs`、`implicit.mjs`、`coupling.mjs`。

- 编译单元发现与 `tsc` 编译层数据提取：按三级 `tsconfig` 优先级收集编译单元与包内手写独立 `.d.ts`，对每个编译单元构建真实世界 P 与可空世界 N 双 `ts.Program`，经由 `path-model.mjs` 提取 `tsc` 编译层数据并支持落盘为 `coupling.json`（`schemaVersion: 2`）：
  - `tsconfig`（可选）：仅当显式通过 `--tsconfig` 指定或沿用已有快照时记录的相对路径列表；
  - `upstream.packages` 与 `imports`：编译单元显式引用的真实 `@deepseek-ai/*` 上游包与模块说明符；
  - `declarationFiles` 与 `augmentations`：包内手写独立 `.d.ts` 路径，以及源码与包内独立 `.d.ts` 中针对真实上游包编写的 `declare module '@deepseek-ai/...'` 接口扩展清单；
  - `anchoredAugmentations`：插件在源码或包内独立 `.d.ts` 的 `declare module` 中重声明了上游已有成员（含从上游父接口继承的成员）时记录的参照基线（必填数组，无重声明锚定成员时为空数组 `[]`，用于拦截目标版本上游删字段）；
  - `injectedServices`：通过 `export const inject` / `ctx.inject` 声明的 Cordis 依赖服务清单；
  - `contextProperties`：`declared`（扫描期在合并后的 `Context` 上已声明的属性，作为 `TS2339` 归因参照基线）与 `undeclared`（`Context` 未声明属性及其 `inject` 状态）；
  - `hooks`：`ctx.on()` / `ctx.once()` 事件名称与是否已在 `Events` 声明；
  - `fieldPaths`：按上游类型锚点或事件参数锚点组织的字段/方法访问路径，并标记未受空值保护的直接读取约束（`nonNull: true`）。
- 隐含依赖扫描：识别八类闭合形态——源码中牵涉上游类型的 `as`/`<T>` 断言、`: any`、字面量联合拓宽为 `: string`/`: number`、索引签名或 `any` 上的无结构读取、`!` 非空断言，包内独立 `.d.ts` 中无真实上游锚定的本地自定义模块声明（`ambient`，以单个 `declare module` 声明为单位），`Context` 未声明属性（`undeclared-context`，按属性名合并为单条），以及出现在 `inject` 中的仅本地声明 `Context` 扩展成员（`local-context-inject`，按属性名合并为单条）。生成行号无关的唯一标识，供 `scan --check --implicit` 与用户定义测试中的 `defineSeamTest` 双向核对。

### 模块二：装配层检查、源码单独编译验证与 DSH 耦合面测试库（`verify` / `tests/seam/`）

对应实现：`payload/scripts/lib/commands/verify.mjs`、`assembly.mjs`、`env.mjs`、`verify-source.mjs`、`dts-check.mjs`、`payload/tests/seam/index.mjs`。

- 独立 CLI 验证器（`verify`）：
  - 装配层检查：离线核对 `package.json` 中 `@deepseek-ai/dsh-*` 依赖声明版本一致（声明冲突判 `exit 1`；本地 `node_modules` 不同步、跨版本混装或存在嵌套多版本副本按依赖环境未对齐判 `exit 2`）、`engines.dsh` SemVer 准入范围、`dsh.bundle.patch` 字段格式与包内补丁文件存在性、`dsh.client.inject` 格式，以及 `dsh.client.external` 声明合法性（格式合法且不得引用自身包名）；`--upstream` 模式下额外按目标版本探测 `dsh.client.inject` 引用包存在性（未找到仅终端提示、不阻断）及 `dsh.client.external` 引用的 `@deepseek-ai/dsh-*` 根包存在性（未找到直接判 `exit 1`，非 `@deepseek-ai/*` 跳过探测），目标版本缺失静态耦合面直接引用的 `@deepseek-ai/dsh-*` 子包时不回退、直接判 `exit 1`。
  - 源码单独编译与参照基线核对（`verify-source.mjs`）：按编译单元分别构造 `ts.Program`（`skipLibCheck: true`），跨版本模式下仅将 `@deepseek-ai/*` 重定向至临时混合符号链接树并忽略插件 `tsconfig#paths` 中指向本地 `@deepseek-ai/*` 的映射。先拦截源码语法错误（`exit 2`），再对语义诊断执行 `Context` `TS2339`/`TS2551` 参照基线归因（`Context` 未声明属性披露放行，其余全部类型错误判 `exit 1`），核对参照基线标记为 `nonNull: true` 的直接读取路径未变为可空（变可空按精确 `file:line` 判 `exit 1`），并核对参照基线中有上游声明锚定的本地 `declare module` 重声明成员未在目标版本失去上游定义（失去上游定义判 `exit 1`）。
  - 包内独立 `.d.ts` 检查（`dts-check.mjs`）：对每个含手写独立 `.d.ts` 的编译单元另行构造关闭 `skipLibCheck` 的 `ts.Program`，先拦截语法错误（`exit 2`），再过滤外部 `node_modules` 诊断，单独检出包内手写声明文件的内部引用断裂与声明合并冲突（`exit 1`）。
- 仓库内 DSH 耦合面测试库（`tests/seam/`）：在 Vitest 或 `node:test` 中提供 `defineSeamTest`、`mountPlugin`、`createMockService`、事件派发校验原语与 `runSeamTests`，结合 `coupling.json#injectedServices` 与插件自身 `plugin.inject` 执行真实 `new Context()` 插件挂载，并检查每条用户定义测试至少触发过一次插件挂载或事件派发。

### 模块三：工具同步文件的单向同步与远端更新（`sync`）

对应实现：`cli.mjs`。

- `sync`：校验消费仓为 Git 仓库、受管路径无未提交修改、受管路径不含符号链接且源仓 `payload/` 无未提交修改后，单向复制 `scripts/` 与 `tests/seam/` 并清理废弃同步文件。
- `sync --update`：通过 `git ls-remote` 查询远端最新正式 SemVer tag（忽略预发布 tag），高于消费仓已同步版本时浅克隆该 tag 并更新同步文件。

---

## 5. 检查边界与职责划分

### 5.1 `tsc` 编译层类型接触面的分类处理

[docs/problem-scope.md](docs/problem-scope.md) 按检验载体与管辖边界将兼容性问题空间划分为装配层、`tsc` 编译层与 Cordis 运行层。在 `tsc` 编译层，当前编译单元接触到的上游类型按静态类型声明与约束的完备程度由强到弱分为四类：

- 有真实上游 `.d.ts` 锚定的类型（源码显式 `import`、上游间接引用、`Context` 已声明属性与本地 `declare module` 重声明的上游已有成员）：直接由单独编译 `ts.Program`、非空参照基线核对、本地重声明上游成员锚定核对与独立 `.d.ts` 检查 `ts.Program` 裁决；字段删改（含插件本地重声明过的上游已有成员被删除）、参数或返回值不兼容、判别字面量删除、未受空值保护的直接读取字段变可空、声明合并冲突或独立 `.d.ts` 引用断裂一律判 `exit 1`。
- 仅有插件本地 `declare module` 声明、无真实上游 `.d.ts` 锚定的类型：`dts-check` 仍校验声明体内部对其他真实上游类型的引用完整性与声明合并冲突；其中无真实上游包的本地自定义模块声明（按单个 `declare module`）与出现在 `inject` 中的仅本地声明 `Context` 扩展成员（按属性名）归入隐含依赖（测试套件模式 `--check --implicit` 下须关联 `defineSeamTest`），其余仅本地声明扩展成员在终端按 `模块#接口` 显式披露（不阻断、不纳入 `--implicit` 门禁）。
- 当前编译单元既无上游 `.d.ts` 也无本地声明的 `Context` 属性访问（`Context` 未声明属性，来自未被当前编译单元加载的间接声明合并或跨插件动态注入服务）：单独编译遇到 `Context` 属性缺失诊断时，对照参照基线确认不属于 `Context` 已声明属性后在终端披露并放行（`exit 0`），同时按属性名归并为隐含依赖（`scan --check --implicit` 下须补齐显式 `import` 或关联 `defineSeamTest`）；若属于 `Context` 已声明属性被上游删除，则准确拦截判 `exit 1`。
- 源码主动绕过静态类型检查的写法（牵涉上游的 `as`/`<T>`、`: any`、字面量拓宽为 `: string`/`: number`、无结构索引/any 属性读取与 `!` 非空断言）：`scan` 逐条点名暴露，默认 `scan --check` 提示放行（`exit 0`），测试套件模式下由 `scan --check --implicit` 与用户定义测试按标识双向对账，并由 `tests/seam/` 在测试运行期校验每条用例至少触发过一次插件挂载或事件派发。

### 5.2 适用范围、分工与文件所有权

- 适用范围：严格限定为 DSH / Cordis 插件 npm 包。非插件目录、monorepo 根未加 `--recursive`、`--recursive` 命中 0 个插件子包、缺失 `node_modules/@deepseek-ai`、损坏的 `coupling.json` / `tsconfig` 或源码语法错误均判 `exit 2`（未能完成验证）。通过插件包准入但无 TypeScript 源码的合法插件（如纯 JS 插件或仅声明 `dsh.client.inject` / `engines.dsh` 的纯清单插件），完成装配层检查后输出无 TypeScript 源码耦合面提示并放行（`exit 0`）。
- 与相邻工具及插件仓测试的分工：`dsh-seam` 负责装配层与 `tsc` 编译层静态裁决，并在测试套件模式下辅助隔离挂载与执行隐含依赖标识对账；进入 Cordis 运行层后，真实完整宿主环境下的安装与启动检查（含 `dsh.bundle.patch` 组合包配置合并与 `dsh.client` 前端模块装载）由真实宿主启动检查工具（如 [dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)）验证，具体业务回调、对象引用（`WeakMap`）与隐含依赖断言由插件仓自身的运行时测试验证。
- 文件所有权：
  - `scripts/dsh-seam.mjs`、`scripts/lib/*.mjs`、`tests/seam/`：归属 `dsh-seam`，由 `sync` 单向同步，禁止手工修改。
  - `coupling.json`：归属插件仓，由 `scan --write` 生成并在 PR 中随源码变更审阅。
  - `tests/seam.test.ts`（文件名示例）：归属插件仓，测试套件模式下由插件开发者维护。
  - `package.json`（`@deepseek-ai/dsh-*`、`engines.dsh`、`dsh.*`）与 `tsconfig*.json`：归属插件仓。

### 5.3 静态层不覆盖的边界及对应去向

- 纯 JS / manifest 扩展形态（`dsh.client`、`dsh.client.inject`、`dsh.client.external`、`dsh.bundle.patch`）：`verify` 校验 `dsh.client.inject` 格式、`dsh.client.external` 声明合法性（格式合法且不得引用自身包名），以及 `dsh.bundle.patch` 字段格式及包内补丁文件存在性（非法或文件缺失判 `exit 1`）；`verify --upstream` 额外按目标版本探测 `dsh.client.inject` 引用包的存在性并输出提示（未找到不阻断），并对 `dsh.client.external` 中引用的 `@deepseek-ai/dsh-*` 根包执行硬性存在性校验（未找到判 `exit 1`，非 `@deepseek-ai/*` 不阻断）。`dsh.bundle.patch` 补丁文件自身的 YAML / `!!js` 解析与合入宿主 profile 的条目冲突，以及前端 `dsh.client` 模块的实际装载、多插件请求环与渲染，均归真实宿主启动检查。
- 上游向联合类型新增枚举值：TypeScript 仅在删除既有字面量时报 `TS2367` / `TS2678`，新增枚举值默认不报错；需插件仓在升级时人工审阅或在业务代码中补充穷尽分支检查（如 `never` 断言）。
- `.d.ts` 未变但运行时行为、事件触发时序、对象引用（`WeakMap` Identity）或包内静态资源与数据文件（如 `locale/*.json`、模板或数据集）改变：静态层无法感知，移交 Cordis 运行层由插件仓自身的运行时测试验证。
- 由 `tsc` 编译层归入隐含依赖的接触面：`scan` 逐条识别暴露，测试套件模式下由 `scan --check --implicit` 按标识核对关联，并由 `tests/seam/` 辅助插件仓自身测试运行验证。

---

## 6. 本仓库开发与设计文档

- 问题空间与职责边界：[docs/problem-scope.md](docs/problem-scope.md)
- 核心设计与验证机制：[docs/design.md](docs/design.md)
- 开发契约与工程红线：[AGENTS.md](AGENTS.md)

本仓库日常自检命令（要求 Node.js ≥ 24.9）：

```sh
npm run typecheck   # 运行 TypeScript 全仓类型检查（allowJs + checkJs + strict）
npm test            # 通过 node --test 直接运行全部机制回归测试
npm run check       # 依次执行 typecheck、test 与 ci 脚本语法检查
```
