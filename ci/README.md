# dsh-seam 测试

## 1. 测试思路

### 1.1. 回归测试

#### 1.1.1. 自身测试

`platform-test.yml`

#### 1.1.2. 真实项目历史回归 

`history-regression.yml`

以真实插件仓历史上固定的「适配宿主新版本」提交与对应宿主版本号为输入，检验工具能否稳定识别真实升级中的兼容破坏。每条用例会为提交前代码与提交后代码分别创建独立工作树并安装依赖，各自执行 `verify --upstream`：

1. 提交前代码 + 旧宿主版本：记录该仓库原本就存在的报错（对照基线，排除仓库存量问题）。
2. 提交前代码 + 新宿主版本：对比第 1 步，多出来的报错即为本次宿主升级引入的新破坏。
3. 提交后代码 + 新宿主版本：核对第 2 步多出来的报错在作者适配后是否全部消失。

对于存在真实破坏的升级，要求第 2 步检出新增报错且第 3 步全部消除
对于无破坏的例行升级，要求第 2 步与第 1 步相比不出现任何新增报错。
若历史提交缺失、目标宿主版本从 npm 包仓库下架或依赖安装失败导致无法完成三次验证，直接判失败以便及时修剪失效用例。

### 1.2. 定时巡检

`corpus-probe.yml`

以清单中全部真实插件仓不断更新的最新提交（`HEAD`）为输入，检验项目面对真实外部生态时不崩溃、各接入模式裁决一致。
由于输入随外部仓库持续浮动，该测试与固定输入的回归测试分离，避免外部改动干扰对工具自身改动的判断。
第三方插件仓通常未接入 `dsh-seam`，默认以零配置模式执行。

1. 零配置 `verify` 留存基线
2. 首次 `scan --write` 写入 `coupling.json` 耦合面快照并核对版本溯源元数据
3. 再次 `scan --write` 确认幂等且字节不变
4. `scan --check` 通过
5. 读取快照再次 `verify` 并核对裁决与零配置基线一致
6. 最后删除新建快照将工作区复原

若清单中收录了已接入其他模式的插件仓库，则改为只读校验仓内已提交的快照、同步文件与 `scan --check`（测试套件模式追加 `--implicit`），不改动仓内文件。
第三方仓库自身的兼容性违约（`exit 1`）与依赖安装失败只作生态观测记录。只有工具链断言失败、工作区未复原、`verify` 返回未能完成验证（`exit 2`）或子进程被中止，以及仓库无法克隆时才判失败。

## 2. 相关文件

- `plugins.json`：真实插件仓库清单与历史回归用例配置列表。
- `lib/`：测试脚本共享模块。
- `probe-corpus.mjs`：定时巡检入口，批量拉取清单中的插件仓库并执行最新提交探测。
- `probe-history.mjs`：历史回归入口，负责历史适配提交的回归验证与本地候选发现。

### 2.1. `plugins.json`

`plugins.json` 是定时巡检与历史回归共用的配置文件，具体示例直接见同目录下的 `plugins.json`，结构定义如下：

```ts
interface PluginsFile {
  // 真实插件仓库列表（也兼容直接写仓库 URL 字符串，等价于 { repo, level: 0 }）
  plugins: Array<PluginEntry | string>
}

interface PluginEntry {
  // 插件仓库的 Git 克隆地址
  repo: string

  // 接入 dsh-seam 的级别（对应主文档三种使用模式，声明与仓内实际状态不符直接判失败）：
  //   0 = 零配置模式
  //   1 = 单文件契约模式
  //   2 = 测试套件模式
  level?: 0 | 1 | 2

  // 显式覆盖是否以 --recursive 多包模式扫描，默认自动判断（存在非根插件子包即多包）。
  // 当根目录本身是发布的插件、同时 pnpm-workspace.yaml 含内部子包（如 dsh-TUI）时设 false
  recursive?: boolean

  // 单包模式下显式指定多份 tsconfig 路径（非空数组，用于未挂入 references 的独立配置），与 recursive: true 互斥
  tsconfigs?: string[]

  // 历史回归用例列表，未配置则仅参与定时巡检
  history?: HistoryCase[]
}

interface HistoryCase {
  // 适配前 / 适配后的完整 Git commit 哈希，分别对应回放的两份工作树
  from: string
  to: string

  // 升级前 / 升级后的目标 DSH 宿主版本号，传给 verify --upstream
  dshFrom: string
  dshTo: string

  // 期望结论（默认 "detected"）：
  //   "detected" = 宿主升级对旧代码耦合面引入了真实破坏（旧代码在 dshTo 下相对 dshFrom 出现新增报错，且在 to 提交上全部消除）
  //   "routine"  = 宿主升级未破坏旧代码耦合面（旧代码在 dshTo 下相对 dshFrom 无新增报错，存量报错不变；
  //                只看耦合面是否有新增破坏，与提交标题或版本跨度无关，例如仅适配新特性、改文案或更新依赖声明的提交也属于此类）
  expect?: 'detected' | 'routine'

  // 按错误特征精确锁定升级引入的新增报错分布（仅 "detected" 可用，非空数组）：
  //   match 为非空子串（如 TS 错误码或下架包名）且组内互不重复，count 为正整数；
  //   要求每条新增报错恰好归属一项且各组条数严格一致（无未列出的多余报错、无多规则重叠命中）
  expectErrors?: Array<{ match: string; count: number }>

  // 人工可读备注：记录对应 PR / 提交背景、实际破坏点与适配方式
  note?: string
}
```

### 2.2. `probe-corpus.mjs`

```sh
node ci/probe-corpus.mjs                                 # 全量巡检（逐仓浅克隆并安装依赖）
node ci/probe-corpus.mjs --only dsh-ops,dsh-TUI          # 定向跑指定仓库
node ci/probe-corpus.mjs --report corpus-report.txt      # 额外将汇总报告写入文件
```

常用参数：

- `--only <name1,name2>`：按仓库名（逗号分隔）定向筛选，未命中任何仓库直接报 `exit 2`。
- `--list <file>`：指定插件清单路径，默认 `ci/plugins.json`。
- `--workspace <dir>`：指定克隆工作目录，默认使用系统临时目录。
- `--report <file>`：将汇总报告同步写入指定文件（供 CI 上传产物）。

### 2.3. `probe-history.mjs`

```sh
node ci/probe-history.mjs --check                                            # 全量历史回归（完整克隆）
node ci/probe-history.mjs --check --only dsh-TUI                             # 单仓历史回归
node ci/probe-history.mjs --check --workspace ../dsh-plugins --only dsh-TUI  # 复用本地克隆加速回放
node ci/probe-history.mjs --discover --only dsh-TUI                          # 扫描 ../dsh-plugins/ 发现候选提交
```

常用参数：

- `--check`（默认模式）：按清单中的 `history` 用例执行回放并校验断言；支持 `--only`、`--list`、`--workspace`、`--report`（含义同 `probe-corpus.mjs`，其中 `--workspace` 下已存在同名仓库时会直接复用而非重新克隆）。
- `--discover`：遍历 `../dsh-plugins/` 中的本地克隆，自动筛选锁文件中 DSH 版本发生变化的提交并试跑，输出可填入 `plugins.json` 的候选 JSON；支持 `--only`、`--list` 与 `--max <N>`（最多回溯的提交数，默认 `400`）。

## 3. 测试运行

### 3.1. GitHub Actions

三个 workflow 均支持手动触发（`workflow_dispatch`）；`history-regression.yml` 与 `corpus-probe.yml` 支持可选输入 `only`（逗号分隔仓名，留空跑全量），按仓拆成 `matrix` 并行执行，最后由 `summary` 汇总写入 Step Summary 并上传合并报告产物：

- `platform-test.yml`：`push` 或手动触发，在 Linux 与 Windows 上运行 `npm run check`。
- `history-regression.yml`：修改核心代码（`cli.mjs`、`payload/**`、`package*.json`）或历史回归配置/脚本（`ci/plugins.json`、`ci/probe-history.mjs`、`ci/lib/probe.mjs`）的 `push` / `pull_request` 自动触发，或手动触发。
- `corpus-probe.yml`：每日定时（UTC 19:30 / 北京时间 03:30）自动触发，或手动触发。

### 3.2. 本地运行

- 自身测试：运行 `npm run check`（离线执行类型检查、全部机制单测与 `ci/` 脚本语法检查）。
- 真实项目巡检与历史回归：直接运行第 2.2、2.3 节的 `probe-corpus.mjs` 与 `probe-history.mjs` 命令（需联网；脚本启动时若本仓缺少 `node_modules/typescript` 会自动 `npm ci`）。
