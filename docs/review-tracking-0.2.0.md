# dsh-seam 0.2.0 评审遗留项与方法论备忘

> 本文仅保留 `0.2.0` 评审台账中尚未合入正式文档的方法论判准、待收尾的少量工程细节以及待补齐的回归测试锚点（已落地或因架构精简失效的历史条目已清理）。

---

## 1. 方法论留存：三个世界 × 补位机制 × 防分叉触发判据

### 1.1 三个世界 × 三条元原则（决定缺陷是直接修还是走闭合增量/自动对账）

判别式：**这条错误能否被一条写得下的有限内部不变量彻底消灭？**

| 世界 | 归属范围 | 性质 | 元原则 | 工程落点 |
|---|---|---|---|---|
| **世界一 · 闭世界**（系统对自身空间边界、步骤交接管道与现场副作用的契约） | 前置门禁与集合转发、环境坐标闭合、单包内部管道重放、等价比较粒度、动作与现场安全 | **本可避免**——全部在系统自身边界与有限 schema 内，每条错误都可被一条确定性不变量彻底覆盖 | **输出即承诺** | 每个对内对外输出（退出码 `0/1/2`、比较结果、探针重放、装配集合、文件写入）必须满足前置与非空证据约束；靠「先写失败复现测试、再改实现代码」零容忍直接修 |
| **世界二 · 开世界**（系统对外部 TS 语法习语与生态仓库布局的建模） | 外部生态 workspace 布局与群组发现、单包开世界 AST/类型收窄识别与向运行层移交 | **必然不完备**——外部 TS 语法习语、仓库目录布局、上游包发布群组的形态空间开放 | **不完备必须显性** | 显式声明闭合子集边界（`problem-scope.md` / `AGENTS.md`），遵循向安全侧失败原则，并配**独立对账器**（`TypeChecker` 类型分析、正向锚合成仓测试 `positive-anchor.test.mjs`、每日真实语料 CI） |
| **世界三 · 时间与规模**（跨模块/跨脚本冗余表示与演进熵） | 单一事实源与演进防分叉（SSOT） | **必然分叉**——多副本实现与代码/文档计数在演进中必然失步，只能收敛或自动对账 | **单一事实源（SSOT）** | 同一语义优先收敛至 `payload/scripts/lib/` 单一模块；确需多处存在时必须有共享向量自动对账测试 |

### 1.2 「闭合职责边界原则」自身消解不了的四类问题与补位机制

| 闭合原则消解不了的问题 | 所属世界 | 为什么单靠「画单步闭合圈」消解不了？ | 补位机制 |
|---|---|---|---|
| **1. 闭合圈过小 / 脱离真实生态的圈外盲区** | 世界二 | 画圈自治只能保证「圈内不出错、修 bug 不乱扩圈」（空集也完美闭合），不能自动发现圈外漏掉了多少真实生态写法与 workspace 布局 | **独立对账器**：`TypeChecker` 控制流收窄分析 + 每日真实语料 CI + 正向锚合成仓测试（`positive-anchor.test.mjs`） |
| **2. 两个各自闭合的步骤拼接时，交界面坐标失配** | 世界一 | `scan` 与 `verify` 各自闭合，但串联时若工作目录原点、依赖环境或双解析树（`--types-root` $\leftrightarrow$ 本地 `node_modules`）未对齐即在交界面断裂 | **统一锚定插件包根目录 + 前置依赖环境 Fail-fast（缺 `node_modules/@deepseek-ai` 直接返 `exit 2`）+ 混合符号链接树开启 `preserveSymlinks`** |
| **3. 局部自包含制造同步骤规则多副本分叉** | 世界三 | 若按单脚本各自维护 SemVer、Schema 或输入门，演进中必然失步 | **收敛至 `payload/scripts/lib/` 单一事实源 + 跨边界共享向量对账** |
| **4. 静态类型契约的形式化表达力极限** | 问题空间内 | 上游联合类型新增枚举值而插件未穷尽处理、`.d.ts` 未变但运行时行为/时序改变、主动绕过静态类型检查的隐含依赖 | **静态层识别隐含依赖并移交 + Cordis 运行层（DSH 耦合面测试库 `tests/seam/` 与用户定义测试 `defineSeamTest`）真实挂载与事件回调执行校验** |

### 1.3 防分叉与防碎片化的三条触发判据

1. **三副本规则**：同一步骤规则出现多份实现时，必须收敛为单一模块或建立共享向量对账；
2. **双写税规则**：一次语义修复需要同步改 $\ge 2$ 处实现时，本次提交必须顺手直接收敛或补上自动对账测试；
3. **升维规则（防增量碎片化）**：当同层离散闭合增量 $\Delta C_i$ 开始互相引用或打架时，停止枚举打补丁，寻找底层统一机制做升维替换（如以 `TypeChecker` 控制流收窄类型对比替代散落的 AST 判空语法分支枚举）。

---

## 2. 0.2.0 剩余待收尾工程小项（6 项）

1. **`ci/` 文档与注释清理 + 安装失败策略说明对齐（原 `C3`）**：
   - `ci/README.md:54` 与 `ci/plugins.json:2` 仍残留已删除的 `.dsh-seam.json`、`check --into`、`outdated` 描述，需更新为当前的测试套件模式验证流程（`probe-loop.mjs:186-194`）；
   - `ci/README.md:73` 写“安装失败是观测记录，不是 CI 失败”，仅符合 `ci/probe-corpus.mjs:93-102`（降级为观测），与 `ci/probe-history.mjs:248-259`（安装失败直接 `failures.push` 判红）不一致——需在文档中明确区分两者的安装失败语义（并在 `probe-loop.mjs` 中评估抽取显式 `onInstallFailure: 'observe' | 'fail'` 参数）；
   - `.github/workflows/platform-test.yml:5` 注释仍写着旧的“80 项契约机制测试”，需与当前测试套件同步。
2. **`verify` 终端结论行 ↔ CI 巡检解析契约（原 `C4` 残余）**：
   - `ci/probe-loop.mjs:48-60`（`VERDICT_LINE_RE`）与 `ci/probe-history.mjs:100` 已修复“两侧无结论行时恒真通过”的缺陷并强制校验退出码，但仍通过正则解析 `verify` 的终端人类文本；后续需保持 `verify` 结论行格式稳定或提供机器可读契约。
3. **`sync` 目标路径的符号链接（`realpath`）越界检查（原 `§2.6-A`）**：
   - `cli.mjs:256-287`（`syncPayloadFiles`）向 `<intoDir>/scripts/...` 与 `<intoDir>/tests/seam/...` 写入文件前，需补充 `realpath` 路径边界校验，防止目标子路径为指向插件仓外部的符号链接（越界返回 `exit 2`）。
4. **`--types-root` / `--upstream` 临时目录在信号中断（`SIGINT` / `SIGTERM`）时的清理（原 `B8②` 残余）**：
   - `payload/scripts/lib/env.mjs:305-357, 395-507` 与 `verify.mjs:161-229` 已通过 `try ... finally` 保证正常结束与异常抛错时的临时目录零残留，但尚未注册 `SIGINT` / `SIGTERM` 信号中断清理钩子。
5. **`--types-root` 混合符号链接树中非 `dsh-*` 基础包的实际来源标注（原 `B9` 残余）**：
   - `payload/scripts/lib/env.mjs:316-331` 已严格保证 `@deepseek-ai/dsh-*` 仅从 `--types-root` 加载（缺失直接报 `exit 2`，绝不静默回退本地旧版）；但 `:337` 对非 `dsh-*` 基础包（如 `@deepseek-ai/cordis`）即使实际从 `--types-root` 兜底取用，仍将 `source` 硬编码为 `'local'`，可改为按实际命中位置记录 `'local' | 'types-root'`。
6. **配置与发版线元数据对齐（原 `P2` / `P0-3`）**：
   - `package.json:20` 的 `@types/node`（当前 `"22.20.1"`）与 `package.json:11` 的 `"engines": { "node": ">=24.9.0" }` 对齐；
   - 发版线（当前叫停中，待确认发布 `0.2.0` 时执行）：同步 `package.json:3`、`payload/scripts/lib/version.mjs:2` 的 `'0.1.0'` 以及 `README.md` 中的 8 处 `#v0.1.0` 示例标签。

---

## 3. 代码已实现、待补齐的回归测试锚点（3 项）

以下 3 项在当前 `v2` 代码中已正确实现，可在 `payload/tests/mechanism/` 中补充专门的回归断言锁定：

1. **`$` 前缀形参名扫描测试（原 `P1-1 / B6`）**：
   - `payload/scripts/lib/extract.mjs:601-609` 已改用 `TypeChecker` 符号表（`checker.getSymbolAtLocation`）与参数下标，天然支持 `$event` / `$agent` 等含 `$` 标识符；可在 `payload/tests/mechanism/scan.test.mjs` 中补充 1 个 `$event` 形参扫描断言。
2. **两类典型判别字段类型拓宽写法测试（原 `取舍②`）**：
   - `payload/scripts/lib/implicit.mjs:157-177` 已能将 `(event.type as string) === 'private/a'`（`kind: 'as'`）与 `const kind: any = event.type`（`kind: 'any'`）识别为隐含依赖；可在 `payload/tests/mechanism/scan.test.mjs` 中显式补充这两类写法的断言。
3. **仅通过 `declare module`（`augmentations`）耦合的上游包在 `--upstream` 下的拉取测试（原 `B2②`）**：
   - `payload/scripts/lib/probe.mjs:81-85` 与 `env.mjs:414-419` 已将 `augmentations` 模块纳入 `--upstream` 拉取队列；可在 `payload/tests/mechanism/verify.test.mjs` 中补充 1 个仅含 `declare module` 耦合包的 `--upstream` 测试用例。
