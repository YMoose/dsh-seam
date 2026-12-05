# AGENTS.md

`dsh-seam` 是面向 DeepSeek Harness（DSH）生态的 Cordis 插件兼容性契约扫描与验证工具（用户接入指南见 [README.md](README.md)）。

## 闭合职责边界（Closed responsibility scope）

遵循闭合职责范围设计：针对多样的外部输入，仅将准入规则明确、可确定性判定的闭合子集纳入职责边界。集合边界的定义在 [docs/problem-scope.md](docs/problem-scope.md) 与 [docs/design.md](docs/design.md) 中显式声明，绝不承诺模糊或无界的兜底。

- **发现或收到问题时的两层判别（先审边界，再改实现；修内不扩外）**：无论是自查发现缺陷，还是收到外部评审、Bug 报告或异常案例，动手前必须先完成两层判别：
  1. 该问题是否是边界定义导致的？
     - 否（既有闭合边界内的实现失真）：边界定义本身清晰且合理，问题出在实现偏离定义（已承诺覆盖的形态算错、内部管道漏转字段、门禁漏拦非法输入、现场清理残留等）。此时**守恒边界、修内不扩外**，严格按照既有边界定义直接修改实现（先写失败复现测试再修），严禁为消除某个外部案例顺手扩展职责边界。
  2. 是「边界未清晰定义」，还是「既有边界定义不合理」？
     - 边界未清晰定义：现有规则未给出明确判准的模糊地带、临界形态，或既有边界外未收录形态缺少清晰的准入说明与可操作指引；
     - 边界定义不合理：既有边界本身存在结构性缺陷，例如文档承诺大于模型表达力、跨层门禁与真实运行载体断裂、步骤间数据源职责纠缠或前后粒度自相矛盾。
     **严禁**直接改代码兜底或静默移动边界，必须先向用户分析原因并与用户协商厘清或优化边界定义，获确认并同步更新文档后再修改实现。
- **增功能必须是「闭合增量」的离散叠加**：必须先定义新的闭合职责增量（明确准入条件、精确输入输出映射、越界时的显式失败方向），经确认后叠加。
- **边界变更须先获确认并同步文档**：凡厘清、优化或移动已声明边界的改动，动手前须向用户说清
  1. 触碰哪条既有边界（属「未清晰定义」还是「定义不合理」）
  2. 新边界或闭合增量的准入定义与失败方向
  3. 影响哪些真实仓库/源码形态
  获确认后同步更新文档，再改实现。

## Repository layout

```
cli.mjs      统一 CLI 入口（scan / verify / sync [--update]）
payload/     工具目录；scripts/ 与 tests/seam/ 为同步目录（由 sync 单向复制到消费仓）
  scripts/     离线 CLI 入口（dsh-seam.mjs）与核心模块（lib/*.mjs、lib/commands/*.mjs）
  tests/
    seam/        DSH 耦合面测试库（index.mjs、index.d.mts；优先适配 Vitest，兼容 node:test）
    mechanism/   本仓通用机制回归测试（*.test.mjs）：仅在本仓自检运行，不同步至消费仓
ci/          真实插件语料探测（probe-corpus）与历史回放（probe-history）
docs/        问题空间与职责边界（problem-scope.md）、架构设计（design.md）、演进待办（todo.md）
```

## Commands

```sh
npm install                              # 安装开发依赖
npm run check                            # typecheck + test（提交前必跑门禁）
npm run typecheck                        # tsc --noEmit
npm test                                 # 运行通用机制回归测试
node cli.mjs scan [--write|--check] [--tsconfig <path>]      # AST 扫描提取或校验 coupling.json 耦合面快照（--check 默认仅校验快照与源码同步，隐含依赖只提示；--check --implicit 开启隐含依赖门禁）
node cli.mjs verify [--upstream <ver>] [--tsconfig <path>]   # 执行装配层检查、源码单独编译、非空基线核对与独立 .d.ts 检查（可选跨版本/指定 --types-root）
node cli.mjs sync [--into <dir>] [--update] # 将已提交的验证脚本与 DSH 耦合面测试库单向同步至消费仓（--update 远端检测并更新至最新正式 tag）
```

### Run relevant checks locally

- **修缺陷先写失败复现测试**：先编写最小机制复现测试并运行确认失败（先红），再改实现使其通过（后绿）；严禁先改实现再补顺从测试或放宽断言迁就缺陷。依赖本仓独有文件（如根 `cli.mjs`）的机制测试需在目标文件不存在时自动跳过。
- **本仓自检以实际运行为准**：提交前必跑 `npm run check`，一切结论以实际运行结果为准。
- **同步消费仓先 commit 后 sync**：工具同步文件（验证脚本与 DSH 耦合面测试库）由本仓单向同步至消费仓；修改工具同步文件后必须**先在本仓 `git commit`，再运行 `node cli.mjs sync --into <dir>`**；消费仓存在未提交修改时 `sync` 必须拒绝覆盖。同步后在消费仓实测 `npm test` 与 `verify`；第三方插件仓装依赖一律加 `--ignore-scripts`。

## Conventions

- **零第三方工具库与禁止在本仓安装上游业务包**：本仓及同步到消费仓的代码仅依赖 `typescript`、`@types/node`、`@deepseek-ai/cordis` 与 Node.js 内置模块，保持零第三方工具库依赖；严禁在本仓安装任何 `@deepseek-ai/dsh-*` 业务包（防止 `node_modules` 向上寻址污染机制测试 fixture），也不得在同步文件中对特定上游业务包或官方测试包建立编译期静态导入。
- **Fail-fast**：前置条件不满足或当前步骤失败时，立即在故障发生处显式报错停止；严禁静默降级/回退为空结果继续运行，也严禁让非法状态流入后续步骤被正常分支吞掉或触发深层崩溃。
- **通用机制与特定插件配置解耦**：通过 `sync` 接入到插件仓库的验证脚本与 DSH 耦合面测试库会被原样同步到不同插件仓，严禁在其中硬编码特定插件的专属规则、包名豁免或业务假设；单个插件特有的配置一律留在插件仓自身文件中并通过参数传入。
- **模块与组件单一职责**：各脚本与模块保持清晰的单一职责边界，不跨层越界或重复承担其他模块的职责。
- **清晰的错误边界与有意义的日志分级**：错误定义与退出码边界保持清晰。日志输出注重分级，面向用户的日志必须具备清晰、可操作的语义；对用户没有实际指导意义、用户无法据此做出相应调整的信息，不轻易暴露给用户。
- **动作、现场与指引安全**：写命令只允许修改声明的目标文件与字段范围（不破坏无关字段、键序或未知高版本产物）；执行期创建的任何临时目录必须在 `try ... finally` 中清理，保持工作区零残留；报错提示只允许指向工具自身命令或契约修复，严禁诱导用户修改宿主环境变量或全局配置。

## Type safety and documentation

- **纯 ESM 与脚本语言边界**：全仓 `"type": "module"`；源码统一为 Node 直接执行的纯 ESM `.mjs`（配合 JSDoc 与 `tests/seam/index.d.mts` 声明），严禁在 `.mjs` 中混入 TypeScript 语法；全仓在 `allowJs + checkJs + strict: true` 下通过 `npm run typecheck`。
- **跨平台兼容**：实现中（比如路径处理、动态模块加载与子进程调用）注意多平台环境兼容。
- **测试子进程环境隔离**：在测试中通过 `spawnSync` 调用 `node --test` 子进程时，必须从 `env` 中剔除 `NODE_TEST_CONTEXT`，防止父子测试框架通信协议串扰。
- **文档与已落地事实同步**：未落地的远期规划只记入 [docs/todo.md](docs/todo.md)，严禁提前写进 [README.md](README.md)、[docs/design.md](docs/design.md) 或本文。
- **文档只定边界、不写过多实现细节**：修改设计或规范文档时，须完整保留职责边界、准入条件与失败方向，同时避免把内部数据结构、语法细则或具体实现步骤写死在文档中。
- **文档与沟通遵循写作用词标准**：所有文档修改与方案协商均须符合 [docs/writing-standard.md](docs/writing-standard.md)。
