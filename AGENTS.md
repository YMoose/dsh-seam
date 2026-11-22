# AGENTS.md

`dsh-seam` 是面向 DeepSeek Harness（DSH）生态的 Cordis 插件兼容性契约扫描与验证工具（用户接入指南见 [README.md](README.md)）。

## 闭合职责边界（Closed responsibility scope）

遵循闭合职责范围设计：面对开放的外部世界（任意 TS 语法习语、仓库目录布局、宿主运行时行为），只切取有限、可枚举、语义可完全证明的闭合子集作为职责边界；越界形态在 [docs/problem-scope.md](docs/problem-scope.md) 中显式声明，绝不承诺模糊或无界的兜底。

- **修 Bug 默认守恒边界（修内不扩外）**：修复前先判别问题是**既有闭合边界内的实现失真**（已承诺覆盖的形态算错、内部管道漏转字段、门禁漏拦非法输入），还是**既有边界外的未收录形态**。修 Bug 只修边界内失真，严禁为消除某个外部案例顺手扩展职责边界；一旦需移动或扩大边界，立即停手向用户确认。
- **增功能必须是「闭合增量」的离散叠加**：严禁引入开放式、启发式或静默回退规则；必须先定义新的闭合职责增量（明确准入条件、精确输入输出映射、越界时的显式失败方向），经确认后叠加。
- **边界变更须先获确认并同步文档**：凡改变已声明边界的改动，动手前须向用户说清 **① 触碰哪条既有边界**、**② 新闭合增量的准入定义与失败方向**、**③ 影响哪些真实仓库/源码形态**，获确认后同步更新 [docs/problem-scope.md](docs/problem-scope.md) 与 [docs/design.md](docs/design.md)。

## Repository layout

```
cli.mjs      统一 CLI 入口（sync/check/outdated + 命令转发 + --recursive 编排）
payload/     受管同步目录（由 sync 单向复制到消费仓）
  scripts/     analyze-dsh-coupling / verify / bump-upstream / check-compat / write-baseline
  tests/
    seam/        编译验证引擎（engine.ts）与规格合并工具（standard-specs.ts）
    mechanism/   随受管目录同步的通用机制回归测试（*.test.ts）
    contracts/   仅作本仓自检 fixture（不纳入同步清单，防止覆盖消费仓配置）
ci/          真实插件语料探测（probe-corpus）与历史回放（probe-history）
docs/        问题空间与职责边界（problem-scope.md）、架构设计（design.md）、演进待办（todo.md）
```

## Commands

```sh
npm install                              # 安装开发依赖
npm run check                            # typecheck + test（提交前必跑门禁）
npm run typecheck                        # tsc --noEmit
npm test                                 # 运行通用机制回归测试
node cli.mjs scan [--write|--check]      # AST 扫描提取或校验 coupling.json
node cli.mjs verify [--upstream <ver>]   # 编译验证契约探针（可选跨版本/指定 --types-root）
node cli.mjs check --into <dir>          # 离线校验消费仓受管文件哈希与契约状态
node cli.mjs outdated --into <dir>       # 联网检查消费仓受管文件是否落后于最新发行版（仅提醒）
node cli.mjs sync --into <dir>           # 将已提交的受管文件单向同步至消费仓
```

### Run relevant checks locally

- **修缺陷先写失败复现测试**：先编写最小机制复现测试并运行确认失败（先红），再改实现使其通过（后绿）；严禁先改实现再补顺从测试或放宽断言迁就缺陷。依赖本仓独有文件（如根 `cli.mjs`）的机制测试需在目标文件不存在时自动跳过，确保同步到消费仓后仍可正常运行。
- **本仓自检以实际运行为准**：提交前必跑 `npm run check`，一切结论以实际运行结果为准。
- **同步消费仓先 commit 后 sync**：受管文件由本仓单向同步至消费仓；修改受管文件后必须**先在本仓 `git commit`，再运行 `node cli.mjs sync --into <dir>`**；消费仓存在未提交修改时 `sync` 必须拒绝覆盖。同步后在消费仓实测 `npm test` 与 `verify`；第三方插件仓装依赖一律加 `--ignore-scripts`。

## Conventions

- **零第三方工具库与禁止安装上游业务包**：本仓仅依赖 `typescript`、`@types/node`、`@deepseek-ai/cordis` 与 Node.js 内置模块，保持零第三方运行时工具库依赖，并严禁引入任何 `@deepseek-ai/dsh-*` 业务包——防止 `node_modules` 向上寻址穿透命中本仓依赖而污染机制测试 fixture，并从物理上确保受管文件与机制测试自包含、同步至任意插件仓均可独立运行（被测 `dsh-*` 类型始终由目标插件环境、`--upstream`/`--types-root` 或测试合成 `.d.ts` fixture 提供）。
- **Fail-fast**：前置条件不满足或当前步骤失败时，立即在故障发生处显式报错停止；严禁静默降级/回退为空结果继续运行，也严禁让非法状态流入后续步骤被正常分支吞掉或触发深层崩溃。
- **通用机制与特定插件配置解耦**：受管脚本与验证引擎会被原样同步到不同插件仓，严禁在其中硬编码特定插件的专属规则、包名豁免或业务假设；单个插件特有的配置一律留在插件仓自身文件中并通过参数传入。
- **信号源归因、三态退出码与透明披露**：严格区分问题空间内裁决与问题空间外前置失守——`exit 0` 为验证通过且正向证据非空（或已装依赖但无静态类型锚定面并显式打印提示）；`exit 1` 为问题空间内（装配层 / `tsc` 编译层 / Cordis 运行层）检出契约违约；`exit 2` 为问题空间外未能完成验证（参数非法、输入文件缺失/损坏/schema 不支持/0 目标空跑、缺 `node_modules` 或 `npm`/网络/编译器环境失守），多目标批量执行按 `max`（`2 > 1 > 0`）聚合。所有非阻断边界项（跨插件服务借用、已登记隐含依赖、独立 `.d.ts` 诊断）必须在终端逐条具名打印，严禁提供行内 `// ignore` 或静默豁免。
- **动作、现场与指引安全**：写命令只允许修改声明的目标文件与字段范围（不破坏无关字段、键序或未知高版本产物）；执行期创建的任何临时目录与探针文件必须在 `try ... finally` 中清理，保持工作区零残留；报错提示只允许指向工具自身命令或契约修复，严禁诱导用户修改宿主环境变量或全局配置。

## Type safety and documentation

- **纯 ESM 与脚本语言边界**：全仓 `"type": "module"`；`.mjs` 脚本由 Node 直接执行，严禁混入 TypeScript 类型注解语法；`.ts` 引擎与测试在 `strict: true` 下通过 `npm run typecheck`。
- **跨平台兼容**：实现中（比如路径处理、动态模块加载与子进程调用）注意多平台环境兼容。
- **测试子进程环境隔离**：在测试中通过 `spawnSync` 调用 `node --test` 子进程时，必须从 `env` 中剔除 `NODE_TEST_CONTEXT`，防止父子测试运行器通信协议串扰。
- **文档与已落地事实同步**：未落地的远期规划只记入 [docs/todo.md](docs/todo.md)，严禁提前写进 [README.md](README.md)、[docs/design.md](docs/design.md) 或本文。
