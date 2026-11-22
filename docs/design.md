# `dsh-seam` 核心设计

[docs/problem-scope.md](problem-scope.md) 将插件兼容性问题空间按生命周期切分为**装配层**、**`tsc` 编译层**与 **Cordis 运行层**。本文在此基础上说明 `dsh-seam` 的设计与实现机制。

## 1. 问题空间与工具结果空间边界 —— 工具行为契约

`dsh-seam` 作为验证工具，核心任务是回答：**「被测插件与目标上游版本是否兼容？」**

在问题空间内部，结论只有两个值：满足各层级全部兼容条件即为`兼容`；违反任一层条件落入兼容边界之外即为`不兼容`。实现工具时，工具不能保证每次运行都能顺利进入问题空间求得结果，存在一个`未能完成验证`的可能，这说明工具对外输出的**结果空间**是一个包含**问题空间**的超集。

```dot
digraph ConclusionSpace {
  rankdir=TB;
  node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11, margin="0.18,0.1"];
  edge [style=invis];

  subgraph cluster_conclusion {
    label="工具结果空间";
    fontname="sans-serif";
    fontsize=12;
    style="rounded";
    color="#475569";
    margin=16;

    subgraph cluster_problem {
      label="问题空间";
      fontname="sans-serif";
      fontsize=11;
      style="rounded,dashed";
      color="#0f766e";
      margin=12;

      TrueState [label="兼容", fillcolor="#ecfdf5", color="#059669"];
      FalseState [label="不兼容 / 契约违约", fillcolor="#fef2f2", color="#dc2626"];
      { rank=same; TrueState; FalseState; }
    }

    UnverifiedState [label="未能完成验证", fillcolor="#fffbeb", color="#d97706"];

    TrueState -> UnverifiedState;
    FalseState -> UnverifiedState;
  }
}
```

在结果空间定义下，以「检出违约或前置异常（触发阻断）」为**阳性（Positive）**、以「未检出异常（验证通过）」为**阴性（Negative）**，结果空间的两圈边界直接划定了**真阴性**与**真阳性**的界限，同时工具以退出码分别编码结果空间的状态：
- **真阴性（True Negative，验证通过）**：落在问题空间内且得出 `兼容`（`exit 0`）。
- **真阳性（True Positive，有效阻断）**：分为两层准确检出
  - 问题空间内检出违约（`exit 1`）：被测插件确实违反了兼容条件或契约门禁，工具准确检出并报错阻断；
  - 问题空间外检出未能完成验证（`exit 2`）：无法完成有效验证是阻塞性异常，应拒绝在残缺前提下放行，所以应由工具准确检出该异常并阻断，此类异常同样属于有效检出的真阳性。

任何越过上述界限的判定均属工具缺陷（Bug），应严格守住真阴性与真阳性的界限，消除假阴性与假阳性：
- **假阴性（False Negative，误判为阴性 `exit 0` 的越界放行）**：
  - 问题空间内漏报违约（`真实 exit 1 → 误判为 exit 0`）：被测插件实际存在不兼容或契约违约，工具却因漏扫目标或探针过宽越界放行为 `exit 0`；
  - 问题空间外空洞真值（`真实 exit 2 → 误判为 exit 0`）：实际处于未能完成验证状态（如 0 目标空跑、缺依赖跳过、登记表损坏），工具却因“未收集到报错”越界放行为 `exit 0`。
- **假阳性（False Positive，误判为阳性 `exit 1` 或 `exit 2` 的越界阻断与错位归因）**：
  - 问题空间内误报违约（`真实 exit 0 → 误判为 exit 1`）：被测插件实际兼容，工具却因探针过窄、环境坐标错位或非语义格式噪音越界判为不兼容 `exit 1`；
  - 跨空间归因栽赃（`真实 exit 2 → 误判为 exit 1`）：实际处于问题空间外的未能完成验证状态（如断网、无 `npm`、输入损坏），工具却将其跨界算到问题空间内的插件不兼容 `exit 1` 头上；
  - 工具失能或门禁误拦（`真实 exit 0 → 误判为 exit 2`）：插件兼容且环境就绪，工具却因自身缺陷或门禁误触报错中止，误判为未能完成验证 `exit 2`；
  - 违约坠入工具异常（`真实 exit 1 → 误判为 exit 2`）：被测插件实际存在契约违约（本应正常裁决报 `exit 1` 并定位 `file:line`），工具在处理时却因未捕获边界抛出内部异常或误判为前置条件失败 `exit 2`，掩盖了真实的违约结论。

## 2. 工具执行步骤划分结果空间

问题空间之外的工具结果空间，按验证工具自身的执行步骤来划分层次并界定边界。本章以核心命令 `scan`（含 `scan --check`）与 `verify` 为主线，说明兼容性验证如何通过以契约数据（`coupling.json`）交接的两步完成：
1. 收集数据
2. 执行验证
   1. 准备环境
   2. （进入问题空间）执行裁决

只有当各步骤均正常执行并进入问题空间完成裁决时，结果才会落入问题空间之内的 `exit 0` 或 `exit 1`。任一步骤未能正常走完，结果均落入问题空间外的未能完成验证 `exit 2`。

### 2.1 契约数据（`coupling.json`）

契约数据是从单个插件包中提取出的结构化数据集合，作为收集数据与执行验证之间的交接物，包含：

1. **兼容性问题空间的三层宿主插件耦合数据**（供「执行裁决」使用）：
   - 装配层耦合数据：`package.json` 中的 `engines.dsh` 宿主准入范围、`@deepseek-ai/dsh-*` 依赖版本规格、`dsh.*` 宿主注入声明（如 `dsh.client.inject` 与 `dsh.bundle.patch`），以及 `baseline.json`（若存在）中的已安装包 `integrity` 摘要；
   - `tsc` 编译层耦合数据（对应 `coupling.json` 主体字段）：显式导入的上游包与符号（`packages`）、容器注入服务（`inject`）、注册的事件 hook（`hooks`）、属性读取路径（`fieldPaths`）及其前置类型收窄守卫与未判空非空约束（`pin: true`）、联合类型判别分支（`discriminants`）、源码内 `declare module` 接口扩展（`augmentations`）及跨插件借用锚定状态（`borrowed` / `SegmentDisposition`）；
   - Cordis 运行层移交数据：源码中绕过静态类型检查写法的隐含依赖嫌疑清单（`implicitSuspects`），以及受管套件模式下插件仓维护的隐含依赖认领登记表（`tests/contracts/implicit-seams.ts`）。
2. **环境装配与版本溯源数据**（供「准备环境」使用）：
   - 目标 `@deepseek-ai/*` 依赖包集合：汇总 `package.json` 依赖声明以及 `packages`、`fieldPaths`、`discriminants` 与 `augmentations` 中引用的上游包名集合，供跨版本验证时拉取对应上游包拼装混合依赖树；
   - 协议版本与生成工具版本：`coupling.json` 头部的 `schemaVersion`、扫描期工具与编译器版本 `generator: { dshSeam, typescript }`（在受管套件模式下本地运行同步脚本时，`generator.dshSeam` 从 `.dsh-seam.json` 的 `source.ref` 读取）及 `generatedAt`。

### 2.2 收集数据

「收集数据」分两步完成：先在工作区中定位出作为检验基本单元的待检插件包，再从每个插件包中收集后续环境准备与问题空间裁决所需的数据。

#### 2.2.1 定位待检插件包

问题空间（装配层、`tsc` 编译层、Cordis 运行层）的兼容性检验以单个 **DSH 插件 npm 包**为基本操作单位——每个插件包独立拥有自己的 `package.json` 依赖声明、源码与类型接触面。因此收集数据的第一步是在文件系统中定位出待检插件包，即找到插件包根目录。

**定位插件包根目录**
   - 单包模式：直接读取目标目录 `package.json` 的 4 个依赖段（`dependencies`、`devDependencies`、`peerDependencies`、`optionalDependencies`），确认其为声明了 `@deepseek-ai/*` 依赖的插件包根目录；
   - 多包递归模式（`--recursive`）：统一解析外层仓库的 `package.json#workspaces` 与 `pnpm-workspace.yaml` 枚举全部候选子包目录，筛选出声明了 `@deepseek-ai/*` 依赖的待检插件包根目录集合，并在执行前单次打印候选子包（逐项列出已命中插件子包与被跳过的非插件子包，防止有命中插件包时的“部分漏扫”被静默掩盖）；

**未能完成验证（`exit 2`）的触发条件**
   - 命令行存在未知命令、未知选项或互斥参数，或显式传入的文件/目录路径不存在；
   - 目标目录的 `package.json` 缺失或 JSON 语法损坏；
   - 未定位到声明 `@deepseek-ai/*` 依赖的待检插件包：
     - 单包模式下，目标目录的 `package.json` 未声明任何 `@deepseek-ai/*` 依赖（包括指向非插件普通目录、无 `@deepseek-ai/*` npm 依赖的纯静态清单仓库，或在 monorepo 仓库根目录未加 `--recursive` 直接执行单包命令——此时若检测到子目录存在插件子包，终端打印 `--recursive` 引导提示并返回 `exit 2`）；
     - 多包递归模式（`--recursive`）下，从 workspace 枚举并筛选出的待检插件子包数量为 0。

#### 2.2.2 提取插件包数据

定位到待检插件包后，工具从插件包文件中提取契约数据（或直接读取磁盘上已保存的契约数据（`coupling.json`））：

**契约数据的提取方式**
   - 解析包清单与配置文件：读取 `package.json`（及可选的 `baseline.json`、受管套件模式下的 `.dsh-seam.json#source.ref` 与 `tests/contracts/implicit-seams.ts`），提取装配层耦合数据、目标 `@deepseek-ai/*` 依赖包声明、工具版本溯源与隐含依赖认领登记表；
   - 调用 TypeScript 编译器扫描源码（或读取已保存的契约数据（`coupling.json`））：
      1. 在插件包根目录 `*.d.ts`、`src/`、`types/`（不含构建产物目录）下收集业务源码与仓内手写独立 `.d.ts`；
      2. 调用 TypeScript 编译器对生产源码与独立 `.d.ts` 构建隔离的 `ts.Program`，结合 **AST 语法树遍历**（定位显式导入、服务注入、事件 hook、属性读取路径、源码内联 `declare module` 以及绕过静态类型检查的 `implicitSuspects`）与 **`TypeChecker` 类型分析**（通过 `checker.getTypeAtLocation` 对比各属性读取位置在控制流分析下的收窄后类型与声明类型，提取前置类型收窄守卫与未判空非空约束 `pin: true`，并查询合并后的 `Context` 符号表判定 `SegmentDisposition` 锚定状态），同时记录 `schemaVersion` 与 `generator` 版本信息。

**未能完成验证（`exit 2`）的触发条件**
   - 契约数据（`coupling.json`）或配置文件缺失、JSON/TS 语法损坏或非合法对象结构（如 `coupling.json` 缺 `fieldPaths` 对象、受管套件模式下 `implicit-seams.ts` 缺失或导出非数组）。
   - 契约数据（`coupling.json`）中的包名、类型名与属性标识符未通过代码合成白名单校验。
   - `scan --write` 检测到磁盘已有高于当前工具支持版本的 `schemaVersion`（对称拒绝覆写以防销毁未知字段）。

### 2.3 执行验证

契约数据提取完毕后，工具进入执行验证阶段：先利用契约数据中的环境装配与版本溯源数据准备环境，环境就绪后正式跨入问题空间执行裁决。

#### 2.3.1 准备环境

装配供比对的目标上游依赖树并加载 TypeScript 编译器内核。

**环境装配与编译器内核加载**
   - 向上查找本地 `node_modules` 与拼装跨版本混合符号链接树：
      1. 从插件包根目录向父目录定位最近的 `node_modules/@deepseek-ai`（兼容 workspace 依赖提升）。
      2. 在 `--upstream <ver>` 或 `--types-root` 跨版本验证时，按契约数据（`coupling.json`）汇总的目标 `@deepseek-ai/*` 依赖包集合（及命令行显式传入的契约数据文件），调用 `npm` 子进程（统一启用 `shell: true` 兼容 Windows `npm.cmd` 与 POSIX）拉取目标版本 `@deepseek-ai/dsh-*` 业务包。
      3. 通过符号链接将新拉取的 `@deepseek-ai/dsh-*` 与本地已安装的 `@deepseek-ai/cordis` 等独立版本号基础框架包拼装到同一棵临时 `node_modules/@deepseek-ai/` 目录树中，并开启 `preserveSymlinks`（在 `NodeNext` 模块解析下，`tsconfig.paths` 无法拦截外部依赖包内部的模块寻址；`@deepseek-ai/dsh-*` 的 `.d.ts` 中编写的 `declare module '@deepseek-ai/cordis'` 会从该业务包所在目录出发寻找同级 `node_modules/@deepseek-ai/cordis`，只有将两者拼入同一目录树且开启 `preserveSymlinks` 阻止软链解析回原真实路径，各业务包的声明合并才能挂载到同一个 `Context` 接口实例上）。
   - 校验契约数据 `schemaVersion`：核对契约数据（`coupling.json`）的 `schemaVersion` 是否受当前工具支持。
   - 加载/回退编译器内核：为保证类型收窄语义及 `.d.ts` 语法兼容性与插件实际构建环境一致，单仓检查优先加载插件包自身安装的 `typescript`，脱离插件仓或遇到尚未暴露经典 Compiler API 的 `typescript@7.0.x`（Go 原生重写版，`7.0.x` 根导出仅为 4 行版本存根）时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核。

**未能完成验证（`exit 2`）的触发条件**
   - 未找到目标 `@deepseek-ai/*` 依赖环境：本地（含父级 workspace）未安装 `node_modules/@deepseek-ai`，且未通过 `--types-root` 或 `--upstream` 指定外部类型目录
   - 宿主机无法启动 `npm` / `tar` / `git` 子进程（`ENOENT` / exit 127），npm 包仓库（npm registry）网络超时或非 `E404` 故障
   - 命令行 `--upstream <spec>` 传入的目标版本在 npm 包仓库（npm registry）中不存在
   - 磁盘契约数据（`coupling.json`）的 `schemaVersion` 高于当前工具支持版本
   - 插件仓与工具侧均无暴露经典 Compiler API 的 `typescript` 内核。

#### 2.3.2 执行裁决

数据收集与环境准备就绪后，工具正式进入 [problem-scope.md](problem-scope.md) 定义的兼容性问题空间，工具对应的执行机制如下：

**装配层检查机制**
   - 版本号与包完整性比对：按 SemVer 规范将依赖版本规格解析为具体版本号，核对
      - `@deepseek-ai/dsh-*` 依赖组：查看是否同版对齐
      - 已安装包 `integrity` 哈希：查看是否发生同版本重发（`bump --check`）
      - 目标宿主版本：查看是否满足 `engines.dsh` 准入范围（`compat`）
   - 宿主注入模块存在性探测：向 npm 包仓库（npm registry）查询 `package.json#dsh.client.inject` 引用包是否存在。

**`tsc` 编译层检查机制（探针代码合成与双 `ts.Program` 隔离编译）**
   对于原生 `tsc` 编译盲区，工具不直接编译插件整仓源码，而是根据提取的契约数据（`coupling.json`）在内存中合成探针并构造不同功能的 `ts.Program`：
   - 内存探针代码合成（解决盲区 1）：将契约数据（`coupling.json`）中的耦合面合成为等价 TypeScript 探针——对未受空值保护的直接读取生成 `Exclude<T, null | undefined>` 非空类型检查（不使用在 `unknown` 上会退化放行的 `NonNullable<T>`），对带前置守卫的读取按契约数据（`coupling.json`）记录的收窄条件等强重放；
   - 探针编译 `ts.Program` 与 `TS2339` 归因（解决盲区 2）：开启 `skipLibCheck: true`，仅装载合成探针中的生产代码显式导入与仓内接口扩展；当编译报 `TS2339`（属性不存在）时，对照扫描期记录的基准锚定状态（`SegmentDisposition`）区分非阻断的跨插件服务借用（`~ borrowed`）与阻断性的上游删字段（`[anchored -> borrowed]`）；
   - 仓内独立 `.d.ts` 检查 `ts.Program`（解决盲区 3）：构造仅装载插件仓手写独立 `.d.ts` 且关闭 `skipLibCheck` 的 `ts.Program`，按文件路径过滤掉外部 `node_modules` 诊断，单独检出插件仓手写声明文件的内部引用断裂；
   - 契约数据漂移比对（`scan --check`）：对内存新扫出的契约数据与磁盘上的契约数据（`coupling.json`）做对比。

**Cordis 运行层检查机制（受管套件模式）**
   - 在真实 `new Context()` 容器实例下验证插件挂载，并按语法特征（路径前缀、确认 ID、所在函数与表达式特征，不绑死易随代码增删偏移的行号）核对 `implicit-seams.ts` 是否认领了全部绕过静态类型检查的写法且绑定了非空运行时测试。

**未能完成验证（`exit 2`）的触发条件**
   - 装配层执行联网查询（探测 `package.json#dsh.client.inject` 模块存在性，或 `bump --check` 查询远端版本与 `integrity` 哈希）时，宿主机无法启动 `npm` 子进程（`ENOENT` / exit 127），或遇到 npm 包仓库（npm registry）网络超时及非 `E404` 故障；
   - 探针代码合成、`ts.Program` 编译或验证引擎运行期间触发未预期的工具内部异常。

**裁决结果（`exit 1` 与 `exit 0`）**
   - **`不兼容 / 契约违约`（`exit 1`）**：任一已执行层检出不兼容、契约数据（`coupling.json`）发生漂移、存在未认领的隐含依赖，或已认领条目的运行时测试证据为空容器 / 断言失败；
   - **`兼容`（`exit 0`）**：全部已执行检查通过且具备非空正向证据，同时静态层按职责边界不作阻断的接触面在终端输出暴露。
