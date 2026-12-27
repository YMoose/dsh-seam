# `dsh-seam` 核心设计

[docs/problem-scope.md](problem-scope.md) 按检验载体与管辖边界将插件兼容性问题空间划分为装配层、`tsc` 编译层与 Cordis 运行层。本文在此基础上说明 `dsh-seam` 的设计与实现机制。

## 1. 问题空间与工具结果空间边界 —— 工具行为契约

`dsh-seam` 作为验证工具，核心任务是在当前命令与运行模式承诺覆盖的闭合检查子集内回答：「被测插件与目标上游版本是否兼容？」

在 [problem-scope.md](problem-scope.md) 定义的完整兼容性问题空间中，不同接入模式与运行方式各自对应明确界定的闭合检查子集：
- 离线验证（零配置模式与单文件契约模式的 `verify`）：覆盖装配层与 `tsc` 编译层的静态检查，不执行 Cordis 运行层；
- 跨版本预演（`verify --upstream` / `--types-root`）：在不改动本地 `package.json` 的前提下评估升级影响，覆盖与离线验证相同的静态检查，但将 `engines.dsh` 版本区间越界移出阻断子集（语法非法仍阻断，版本越界仅提示升级需同步调整 `engines.dsh`），回答的是「假设升级时同步调整 `engines.dsh`，插件与目标版本是否兼容」；
- 测试套件模式：在静态层之外，通过 `scan --check --implicit` 增加隐含依赖标识对账，并通过 `tests/seam/` 在插件仓测试进程中辅助隔离挂载与事件驱动校验；
- 真实完整宿主环境下的安装与启动检查、被测插件包自身编译生成的入口文件校验与未出现在 `inject` 中的仅本地声明上游接口扩展成员等，始终不在 `dsh-seam` 的阻断子集内。

在当前模式承诺覆盖的闭合检查子集内部，结论只有两个值：子集内全部条件通过即为`兼容`（不担保该子集之外的风险）；违反子集内任一条件即为`不兼容`。实现工具时，工具不能保证每次运行都能顺利进入问题空间求得结果，存在一个`未能完成验证`的可能，这说明工具对外输出的结果空间是一个包含当前检查子集的超集。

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
      label="当前模式承诺覆盖的检查子集";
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

在结果空间定义下，以「检出违约或无法完成验证（触发阻断）」为阳性（Positive）、以「未检出异常（验证通过）」为阴性（Negative），结果空间的两圈边界直接划定了真阴性与真阳性的界限，同时工具以退出码分别编码结果空间的状态：
- 真阴性（True Negative，验证通过）：进入问题空间且当前模式承诺覆盖的闭合检查子集全部通过，得出 `兼容`（`exit 0`）。
- 真阳性（True Positive，有效阻断）：分为两层准确检出
  - 问题空间内检出违约（`exit 1`）：被测插件确实违反了当前模式承诺覆盖的兼容条件或契约门禁，工具准确检出并报错阻断；
  - 问题空间外检出未能完成验证（`exit 2`）：无法完成有效验证是阻塞性异常，应拒绝在残缺前提下放行，所以应由工具准确检出该异常并阻断，此类异常同样属于有效检出的真阳性。

任何越过上述界限的判定均属工具缺陷（Bug），应严格守住真阴性与真阳性的界限，消除假阴性与假阳性：
- 假阴性（False Negative，误判为阴性 `exit 0` 的越界放行）：
  - 问题空间内漏报违约（`真实 exit 1 → 误判为 exit 0`）：在当前模式承诺覆盖的闭合检查子集内，被测插件实际存在不兼容或契约违约，工具却因漏扫文件或漏检报错，误判为 `exit 0`；
  - 问题空间外空洞真值（`真实 exit 2 → 误判为 exit 0`）：实际处于未能完成验证状态（如 0 目标空跑、缺依赖跳过、用户定义测试损坏），工具却因“未收集到报错”越界放行为 `exit 0`。
- 假阳性（False Positive，误判为阳性 `exit 1` 或 `exit 2` 的越界阻断与错位归因）：
  - 问题空间内误报违约（`真实 exit 0 → 误判为 exit 1`）：被测插件在当前模式承诺覆盖的检查子集内实际兼容，工具却因误拦合法写法、工具版本号解析错误（如误比对 `+build` 构建元数据）或格式噪音，误判为 `exit 1`；
  - 跨空间归因栽赃（`真实 exit 2 → 误判为 exit 1`）：实际处于问题空间外的未能完成验证状态（如断网、无 `npm`、输入损坏），工具却将其跨界算到问题空间内的插件不兼容 `exit 1` 头上；
  - 工具失能或门禁误拦（`真实 exit 0 → 误判为 exit 2`）：插件兼容且环境就绪，工具却因自身缺陷或门禁误触报错中止，误判为未能完成验证 `exit 2`；
  - 违约坠入工具异常（`真实 exit 1 → 误判为 exit 2`）：被测插件实际存在契约违约（本应正常裁决报 `exit 1` 并定位 `file:line`），工具在处理时却因未捕获边界抛出内部异常或误判为前置条件失败 `exit 2`，掩盖了真实的违约结论。

## 2. 工具执行步骤划分结果空间

问题空间之外的工具结果空间，按验证工具自身的执行步骤来划分层次并界定边界。本章以核心命令 `scan`（含 `scan --check`）与 `verify` 为主线，说明兼容性验证如何通过以**耦合面数据**交接的两步完成：
1. 收集数据
2. 执行验证
   1. 准备环境
   2. （进入问题空间）执行裁决

只有当各步骤均正常执行并进入问题空间完成裁决时，结果才会落入问题空间之内的 `exit 0` 或 `exit 1`。任一步骤未能正常走完，结果均落入问题空间外的未能完成验证 `exit 2`。多包递归模式（`--recursive`）汇总各子包退出码时按 `exit 2 > exit 1 > exit 0` 取最高优先级，避免某子包已判违约掩盖另一子包未能完成验证。

### 2.1 耦合面数据

耦合面数据是从单个插件包中提取出的结构化数据集合，作为收集数据与执行验证之间的交接物，包含：

1. **环境装配与版本溯源数据**（供准备环境使用）：
   - 插件引用的目标 `@deepseek-ai/*` 依赖包集合
   - 耦合面快照的格式版本（`schemaVersion`）
   - 生成工具版本（`generator`）
   - 可选的显式编译配置路径列表（仅当显式通过 `--tsconfig` 指定时记录在 `coupling.json` 中）
2. **问题空间三层耦合数据**（供执行裁决使用，对应 [problem-scope.md §2](problem-scope.md#2-按检验载体与管辖边界划分问题空间)）：
   - 装配层：插件 `package.json` 配置与依赖版本数据
   - `tsc` 编译层：
      - 显式耦合清单：显式导入（`import`）、包内独立 `.d.ts`、针对真实上游包的 `declare module` 接口扩展清单（覆盖 `.ts` 源码与包内独立 `.d.ts`）、事件监听、上游字段读取路径、依赖服务注入清单（`injectedServices`）；
      - 在兼容性良好的上游版本下建立的参照基线：记录 `ctx.xxx` 属性在旧版上游 `.d.ts` 中是否存在定义（即 `Context` 已声明/未声明属性）、插件包在 `declare module` 中重声明的成员在旧版上游 `.d.ts` 中是否存在上游声明锚定，以及未写判空保护的字段读取在旧版上游 `.d.ts` 中是否为非空类型（即未受空值保护的直接读取，`nonNull`）。
   - Cordis 运行层：源码中绕过静态类型检查的写法、本地自定义模块声明、`Context` 未声明属性（按属性名归并）与出现在 `inject` 中的仅本地声明 `Context` 扩展成员（按属性名归并）构成的隐含依赖（及可选的与之关联的用户定义测试）

耦合面数据既可在内存中直接交接（零配置模式），也可将环境装配与版本溯源数据及 `tsc` 编译层数据持久化为插件包根目录下的 `coupling.json` 耦合面快照。

### 2.2 收集数据

「收集数据」分两步完成：先在工作区中定位出作为检验基本单元的待检插件包，再从每个插件包中收集后续环境准备与问题空间裁决所需的耦合面数据。

#### 2.2.1 定位待检插件包

问题空间（装配层、`tsc` 编译层、Cordis 运行层）的兼容性检验以单个 **DSH 插件 npm 包**为基本操作单位——每个插件包独立拥有自己的 `package.json` 依赖声明、源码与类型接触面。因此收集数据的第一步是在文件系统中定位出待检插件包，即找到插件包根目录。

**定位插件包根目录**
   工具通过检查 `package.json` 的依赖段（`dependencies`、`devDependencies`、`peerDependencies`、`optionalDependencies`）是否声明 `@deepseek-ai/*` 依赖，或是否包含 `dsh` / `engines.dsh` 字段来识别 DSH 插件包：
   - 单包模式：直接检查目标目录的 `package.json`，确认其为 DSH 插件包根目录；
   - 多包递归模式（`--recursive`）：统一解析外层仓库的 `package.json#workspaces` 与 `pnpm-workspace.yaml` 枚举全部候选子包目录，筛选出其中的 DSH 插件包根目录集合，并在执行前单次打印候选子包（逐项列出已命中插件子包与被跳过的非插件子包，防止有命中插件包时的“部分漏扫”被静默掩盖）；

**未能完成验证（`exit 2`）的触发条件**
   - 命令行存在未知命令、未知选项或互斥参数，或显式传入的文件/目录路径不存在；
   - 目标目录的 `package.json` 缺失或 JSON 语法损坏；
   - 未定位到合法的待检插件包：
     - 单包模式下，目标目录的 `package.json` 既未声明任何 `@deepseek-ai/*` 依赖、也未包含 `dsh` 或 `engines.dsh` 字段（包括指向非插件普通目录，或在 monorepo 仓库根目录未加 `--recursive` 直接执行单包命令——此时若检测到子目录存在插件子包，终端打印 `--recursive` 引导提示）；
     - 多包递归模式（`--recursive`）下，从 workspace 枚举并筛选出的待检插件子包数量为 0。

#### 2.2.2 提取插件包数据

定位到待检插件包后，工具收集编译单元与独立 `.d.ts`，并获取后续验证所需的耦合面数据：

**耦合面数据的提取方式**
   - 解析插件 `package.json` 与配置文件：读取 `package.json`（及测试套件模式下的用户定义测试），提取装配层耦合数据、目标 `@deepseek-ai/*` 依赖包声明与用户定义测试已关联的隐含依赖标识；
   - 收集编译单元与独立 `.d.ts`，确定本次扫描或单独编译的源码集合与编译选项：
      - 编译配置按以下优先级确定：
         1. 命令行显式传入 `--tsconfig`（与 `--recursive` 互斥），`scan --write` 时将该相对路径列表写入 `coupling.json`；
         2. 未传 `--tsconfig` 但 `coupling.json` 已记录显式编译配置时，自动沿用（含 `--recursive` 下的各子包）；
         3. 其余情况默认读取根 `tsconfig.json`（含 `references`）；无 `tsconfig.json` 时回退默认编译选项并收集根目录 `*.d.ts`、`src/`、`types/`。
      - 每个编译单元仅剔除构建产物目录（`outDir` / `declarationDir`）与 `dsh-seam sync` 写入的工具同步文件，不做测试或脚本路径猜测。需隔离测试或脚本时，由插件仓拆出独立 `tsconfig` 并通过 `--tsconfig` 指定。
   - 获取 `tsc` 编译层数据：
      - 源码扫描（`scan` 命令，或无 `coupling.json` 的零配置模式 `verify`）：对各编译单元在本地环境分别构建 `ts.Program`，结合 AST 遍历与 `TypeChecker` 类型分析，提取 `tsc` 编译层数据与隐含依赖，同时记录快照格式版本与生成工具版本。
         - 空值保护：仅追踪同函数内的不可变局部别名链并检查其最终使用位置，任一使用位置未受空值保护即记为非空读取约束，带显式类型注解的局部绑定直接按注解判定，跨函数/闭包、可变重赋值及容器存取不再继续追踪，在越界处按已使用记为非空读取约束。
         - 模块来源：普通 `.ts` 源码及含顶层 `import`/`export` 的独立 `.d.ts` 对 `@deepseek-ai/*` 的引用与扩展一律按真实上游包提取为静态耦合面与目标上游包集合；不含顶层 `import`/`export` 的包内独立 `.d.ts` 中的 `declare module` 按 `package.json` 依赖段声明区分归类（不随本地 `node_modules` 提升状态静默切换）：目标包已在 `package.json` 依赖段声明时按真实上游包处理；既未在 `package.json` 声明也未在本地 `node_modules` 安装时，以单个 `declare module` 声明为单位提取为隐含依赖（不按源码中对该模块的各处调用重复拆条，且不纳入普通 `.ts` 脚本文件中的 `declare module`）；未在 `package.json` 声明但本地 `node_modules`（含父级 workspace）已存在该包时，在数据提取阶段拒绝继续。
      - 读取 `coupling.json` 耦合面快照（存在 `coupling.json` 的 `verify` 命令）：直接读取插件包根目录的 `coupling.json` 耦合面快照作为参照基线与目标 `@deepseek-ai/*` 依赖包清单，不再依赖本地 `node_modules` 重复提取类型基线；同时仅基于当前编译单元的纯源码语法树（AST）核对包内独立 `.d.ts` 清单（`declarationFiles`）、显式导入（`imports`）及针对真实上游包的 `declare module` 接口扩展清单（`augmentations`）是否相对快照发生漂移——只升级本地 `node_modules`、未改动插件源码时不会误判漂移，照常以快照中的旧基线验证新上游；若插件源码结构已变更而快照未同步，则在前置阶段拒绝继续。

**未能完成验证（`exit 2`）的触发条件**
   - `coupling.json` 耦合面快照损坏、结构非法，或在 `scan --check` 时缺失；
   - `coupling.json` 耦合面快照与当前源码结构不同步：`verify` 读取磁盘快照时，经纯源码 AST 核对发现包内独立 `.d.ts` 清单、显式导入或 `declare module` 接口扩展清单相对快照存在增删或挪动（提示先运行 `scan --write` 同步快照）；
   - 命中的 `tsconfig` 配置（含 `references` 与 `coupling.json` 记录的配置）缺失、路径越出插件包根目录或配置损坏；
   - 编译单元源码或包内独立 `.d.ts` 存在语法错误；
   - 包内独立 `.d.ts` 与未声明提升依赖冲突：无顶层 `import`/`export` 的包内独立 `.d.ts` 对未在 `package.json` 声明的 `@deepseek-ai/*` 模块编写了 `declare module`，但本地 `node_modules`（含父级 workspace）已存在该包；
   - 开启 `--check --implicit` 隐含依赖门禁时，仓内不存在任何用户定义测试文件或测试文件语法损坏，即使当前源码隐含依赖数为 0 亦判 `exit 2`；
   - `scan --write` 检测到已有高于当前工具支持版本的快照格式版本（对称拒绝覆写以防销毁未知字段）。

### 2.3 执行验证

耦合面数据提取完毕后，工具进入执行验证阶段：先利用耦合面数据中的环境装配与版本溯源数据准备环境，环境就绪后正式跨入问题空间执行裁决。

#### 2.3.1 准备环境

准备供比对的目标上游依赖包（`node_modules`）并加载 TypeScript 编译器内核。

**环境装配与编译器内核加载**
   - 向上查找本地 `node_modules` 与拼装跨版本混合符号链接树：
      1. 从插件包根目录向父目录定位最近的 `node_modules/@deepseek-ai`（兼容 workspace 依赖提升）。
      2. 在 `--upstream <ver>` 或 `--types-root` 跨版本验证时，按耦合面数据中的目标 `@deepseek-ai/*` 依赖包集合，同版拉取（或从指定目录加载）目标版本的 `@deepseek-ai/dsh-*` 业务包及其所有 `@deepseek-ai/dsh-*` 间接依赖，缺失时不回退至旧版本或本地副本。其中 `--upstream` 模式下某子包在目标版本不存在时按来源分类处理：
         - 被静态耦合面直接引用的子包先记入缺失清单、留待后续裁决阶段判 `exit 1`（不在此阶段中止为 `exit 2`）
         - 仅声明于 `package.json` 未被静态耦合面引用的子包输出提示并跳过
         - 目标版本上游包自身的间接依赖在 npm 包仓库（npm registry）中缺失则无法装配完整目标依赖树，直接判 `exit 2`。
      3. 通过符号链接将新拉取的 `@deepseek-ai/dsh-*` 与本地已安装的 `@deepseek-ai/cordis` 等独立版本号基础框架包拼装到同一棵临时 `node_modules/@deepseek-ai/` 目录树中，并开启 `preserveSymlinks`（`@deepseek-ai/dsh-*` 的 `.d.ts` 中编写的 `declare module '@deepseek-ai/cordis'` 会从该业务包所在目录出发寻找同级 `node_modules/@deepseek-ai/cordis`，只有将两者拼入同一目录树且开启 `preserveSymlinks` 阻止软链解析回原真实路径，各业务包的声明合并才能挂载到同一个 `Context` 接口实例上）。编译插件源码时，仅将 `@deepseek-ai/*` 模块说明符重定向到该临时目录树解析（同时忽略插件 `tsconfig#paths` 中指向本地 `@deepseek-ai/*` 的映射），其余第三方依赖与插件内部路径别名（如 `@/*`）照常按插件本地配置解析。
   - 校验版本信息：读取 `coupling.json` 耦合面快照时，核对其快照格式版本是否受当前工具支持。
   - 加载/回退编译器内核：为保证类型收窄语义及 `.d.ts` 语法兼容性与插件实际构建环境一致，单包检查优先加载插件包自身安装的 `typescript`（支持 5.x / 6.x 经典内核与 `>= 7.1.2` Go 原生稳定 Compiler API），插件包未安装或遇到尚未暴露受支持 Compiler API 的过渡版 `typescript@7.0.x` 时，自动回退至工具侧与宿主水位对齐的 5.x/6.x 编译器内核，并在终端输出中披露实际加载的编译器版本与来源（`plugin` 或 `tool`；发生回退时明确提示）。

**未能完成验证（`exit 2`）的触发条件**
   - 本地未安装 `node_modules/@deepseek-ai`：离线验证（未传入 `--types-root` 或 `--upstream`）时，插件源码引用了 `@deepseek-ai/*` 或 `package.json` 声明了 `@deepseek-ai/*` 依赖，但本地（含父级 workspace）不存在 `node_modules/@deepseek-ai` 目录
   - 本地缺少所需的 `@deepseek-ai/*` 上游依赖包：离线验证（未传入 `--types-root` 或 `--upstream`）时，本地 `node_modules` 缺少源码 `import`、`declare module` 或 `coupling.json` 耦合面快照中记录的某个 `@deepseek-ai/*` 包（若该模块为无真实上游 npm 包的宿主运行期注入模块，须将对应 `declare module` 放入包内独立 `.d.ts` 文件）
   - 本地 `node_modules` 与插件 `package.json` 声明不同步：离线验证时，本地 `node_modules` 中实际安装的 `@deepseek-ai/dsh-*` 版本不满足插件 `package.json` 自身声明的版本要求（本地依赖未更新，提示重新安装依赖后再验证）
   - 本地 `node_modules` 中 `@deepseek-ai/dsh-*` 版本未同版对齐：离线验证时，本地 `node_modules`（含嵌套副本与父级 workspace 提升目录）实际混装了多个不同版本的 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`（本地依赖树无法代表单一宿主版本，提示对齐锁文件并重新安装依赖后再验证）
   - `--types-root` 目录内 `@deepseek-ai/dsh-*` 版本不一致：跨版本验证传入的 `--types-root` 目录中包含多个不同版本的 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`
   - `--types-root` 目录缺少所需的 `@deepseek-ai/*` 依赖包或间接依赖：跨版本验证传入的 `--types-root` 目录中缺少插件静态耦合面引用的 `@deepseek-ai/dsh-*` 子包、基础包，或目标版本上游包自身 `dependencies` 中声明的 `@deepseek-ai/dsh-*` 间接依赖（本地自备目录缺包无法区分目标版本真实下架与目录未准备完整，故按环境输入不完整拒绝继续；区别于 `--upstream` 经 npm 包仓库按同版探测确认缺包）
   - 宿主机无法启动 `npm` / `tar` / `git` 子进程（`ENOENT` / exit 127），npm 包仓库（npm registry）网络超时或非 `E404` 故障
   - 命令行 `--upstream <spec>` 传入的目标版本在 npm 包仓库（npm registry）中不存在，或目标版本上游包自身的 `@deepseek-ai/dsh-*` 间接依赖在 registry 中缺失（无法装配完整目标依赖树）
   - `coupling.json` 耦合面快照的格式版本不受当前工具支持（高于支持版本，或校验/验证遇到不兼容的旧版）
   - 插件包与工具侧均无受支持的 `typescript` 内核（需要 5.x / 6.x 或 `>= 7.1.2`）。

#### 2.3.2 执行裁决

数据收集与环境准备就绪后，工具正式进入 [problem-scope.md](problem-scope.md) 定义的兼容性问题空间，工具对应的执行机制如下：

**装配层检查机制**
   - 离线静态核对（默认 `verify` 随 `tsc` 编译层一并执行，不触发网络请求）：
      - `@deepseek-ai/dsh-*` 依赖组：离线模式下校验插件 `package.json` 自身声明的 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 版本号是否一致（精确声明间不冲突，且与同包其他范围声明兼容）；本地 `node_modules` 不同步或跨版本混装已在环境准备阶段拒绝继续；
      - 目标宿主版本：校验 `engines.dsh` SemVer 范围语法合法性，并在离线模式下以本地已同步且同版对齐后的单一宿主版本（未单独安装 `@deepseek-ai/dsh` 主包时取同版对齐后的 `@deepseek-ai/dsh-*` 版本）作为当前被测目标宿主核对准入范围（与 `tsc` 编译层基于该单一本地版本验证类型兼容的口径一致）；跨版本预演（`--upstream` / `--types-root`）下目标版本超出当前 `engines.dsh` 区间时仅终端提示升级需同步调整 `engines.dsh`，不作阻断；
      - `package.json#dsh.client.inject` 字段格式合法性校验。因 DSH 前端加载器将 `package.json` 中 `dsh.client.inject` 视作提示性加载排序声明、运行时遇到缺项会跳过，目标版本或 registry 中未找到时仅在终端输出提示，不作阻断；
      - `package.json#dsh.client.external` 声明合法性校验：核对字段必须为包名或包内子路径字符串数组（拒绝非字符串、空白项、本地路径与残缺 `@scope` 包名），且不得引用自身包名或 `<自身包名>/client`；
      - `package.json#dsh.bundle.patch` 字段格式与包内补丁文件存在性校验：核对字段必须为非空字符串或元素均为非空字符串的数组（相对路径不得越出插件包根目录），且指向的补丁文件在包内实际存在（不解析补丁文件内部的 YAML / `!!js` 语法，也不模拟宿主 profile 合并）。
   - 联网存在性探测（`verify --upstream` 显式触发）：
      - 宿主注入模块存在性探测：向 npm 包仓库（npm registry）查询 `package.json#dsh.client.inject` 引用包是否存在——其中 `@deepseek-ai/dsh-*` 按目标宿主版本查询，其余外部包按根包名查询（带子路径的说明符均先提取根包名），本地相对/绝对路径输出提示并跳过 registry 探测；
      - 前端硬性外部模块存在性探测：对 `package.json#dsh.client.external` 中的 `@deepseek-ai/dsh-*` 条目提取根包名并按目标宿主版本查询 npm 包仓库（npm registry），目标版本不存在该包（`E404` / `ETARGET`）时直接判 `exit 1` 阻断；非 `@deepseek-ai/*` 条目（同仓插件或平台静态基座模块）跳过 registry 探测且不作阻断。

**`tsc` 编译层检查机制（单独编译与参照基线核对）**
   直接基于插件自身的编译单元执行 `ts.Program` 单独编译，并补齐原生 `tsc` 的盲区（对应 [problem-scope.md §2.2.3](problem-scope.md#223-在插件仓直接跑原生-tsc无法覆盖的问题)）：
   - 单独编译与 `Context` `TS2339` 归因（防止跨配置/跨包 `declare module` 污染、区分上游删字段与未声明属性，并完成跨版本全量类型检查）：为每个编译单元分别构造 `ts.Program`（开启 `skipLibCheck: true`，不混入其他 `tsconfig` 或其他子包的声明合并。若需排除测试与脚本文件，由插件仓拆出独立生产 `tsconfig` 配合 `--tsconfig` 指定），由 TypeScript 编译器直接校验源码中的模块导入、字段与方法读取、函数与事件监听的参数和返回值、判别字面量以及源码内联 `declare module`。遇到 `Context` 属性缺失诊断（`TS2339`）时，对照参照基线中记录的 `Context` 已声明属性区分阻断性的上游删字段与非阻断的 `Context` 未声明属性（终端披露）；除 `Context` 未声明属性外，编译单元内的所有其他类型错误均作为不兼容报错（要求插件源码本身可编译，不做启发式过滤）；
   - 未受空值保护的直接读取核对（拦截上游非空字段变为可空时的静默放行）：在目标版本的源码 `ts.Program` 上，对照参照基线中标记为未受空值保护的直接读取路径（`nonNull`），检查目标版本下该读取位置经控制流收窄后的类型是否变为含 `null` 或 `undefined`，一旦变可空即按源码精确 `file:line` 报错；当编译单元自身未开启 `strictNullChecks` 时，仅为该项核对临时开启 `strictNullChecks` 构造核对 Program（不改变前一项单独编译的严格度）；
   - 包内独立 `.d.ts` 检查 `ts.Program`（避免 `skipLibCheck: true` 一并跳过包内手写声明文件的引用断裂）：构造仅装载编译单元显式导入与插件包手写独立 `.d.ts` 且关闭 `skipLibCheck` 的 `ts.Program`，按文件路径过滤掉外部 `node_modules` 诊断，单独检出插件包手写声明文件的内部引用断裂；沿用编译单元自身的 `tsconfig#typeRoots` 与 `tsconfig#types` 配置——当 `tsconfig#types` 显式声明时仅保留目标环境中实际存在的条目（避免缺失类型包触发 `TS2688`），未显式配置时不覆写 `types`，由实际加载的 TypeScript 内核按其默认规则决定是否自动发现 `@types/*`（TS 5.x 自动加载、TS 6.x / 7.x 默认不自动加载），外部 `node_modules/@types/*` 内部的诊断仍按文件路径过滤；
   - 本地 `declare module` 扩展成员的基线核对与披露：扫描各编译单元内插件自身源码（含 `.ts` 与包内独立 `.d.ts`，不含已归入隐含依赖的本地自定义模块声明）中针对真实 `@deepseek-ai/*` 包编写的 `declare module` 接口成员，按「声明所在文件 + `模块#接口.成员`」跨编译单元汇总检查合并后接口（含其继承的父接口）上该成员的全部声明位置：只要该文件在包含它的任一编译单元中，该接口自身或其父接口上存在来自 `node_modules/@deepseek-ai/` 的同名成员声明即视为有上游声明锚定（多 `tsconfig` 共享同一声明文件不误报，另一编译单元独立文件中的未锚定手抄声明不漏报）；若在包含它的全部编译单元中均无来自 `node_modules/@deepseek-ai/` 的声明，先对照参照基线核对——若扫描基线时该文件内的该成员存在上游声明锚定，则在目标版本中判定为上游删除该成员并阻断（防止插件本地重声明掩盖上游删字段）；否则按以下规则分流：属于出现在 `inject` 声明中的 `Context` 属性时按属性名归并为隐含依赖（零配置与默认 `scan --check` 仅提示，测试套件模式 `--check --implicit` 纳入 `defineSeamTest` 门禁），其余成员（未在 `inject` 声明的 `Context` 成员及 `Events`、`SlotMap` 等其他接口成员）在终端按 `模块#接口` 显式披露（不阻断，也不纳入 `--implicit` 门禁）；
   - 耦合面快照漂移比对（`scan --check`）：将当前源码新扫出的目标依赖包、显式编译配置与 `tsc` 编译层数据，与已有 `coupling.json` 耦合面快照做对比。

**Cordis 运行层检查机制**
   进入 Cordis 运行层后，验证脚本与 DSH 耦合面测试库（`tests/seam/`）按职责分离协同完成检查：
   - 隐含依赖标识对账（`scan --check --implicit`）：将源码扫描出的每处隐含依赖按其行号无关的唯一标识与用户定义测试逐条比对（绕过静态类型检查的写法基于文件路径、外层函数链、种类与规范化表达式生成；本地自定义模块声明按独立 `.d.ts` 路径与单个 `declare module` 模块名生成；`Context` 未声明属性以 `undeclared-context` 按属性名归并生成，出现在 `inject` 中的仅本地声明 `Context` 扩展成员以独立种类 `local-context-inject` 按属性名归并生成），确保源码中每处隐含依赖均关联了 `defineSeamTest`，且测试中无残留已失效的旧条目；
   - 真实 `new Context()` 插件挂载与用户定义测试执行（DSH 耦合面测试库 `tests/seam/`）：在真实 Cordis `new Context()` 上协同插件仓已安装的官方测试包（如 `dsh-*-testkit`），为 `coupling.json` 的 `injectedServices` 与插件对象 `plugin.inject` 中尚未加载的其余依赖服务补齐测试 Mock 服务，挂载被测插件并运行用户定义测试（包括触发事件驱动插件回调、省略可选服务验证降级处理），同时校验每条用户定义测试至少执行过一次插件挂载或事件派发（拦截空函数 `() => {}` 假通过）。这项检查仅验证「标识关联 + 至少产生一次插件挂载或事件派发」，不校验目标隐含依赖所在的具体代码行是否被执行，也不强制用例必须接入真实上游服务（若用例完全基于手写 `stubs` 运行，仅能验证插件与手写 `stubs` 之间的内部自洽）；真实对象交互与业务断言质量由插件仓自身测试保证。浏览器端 UI 渲染（如 `@deepseek-ai/dsh-client-test-runtime` 与 React 组件测试）及无需挂载 Cordis 的独立纯函数，暂由插件仓自身的 DSH 与 React 测试直接覆盖。

**未能完成验证（`exit 2`）的触发条件**
   - 装配层执行联网探测（`verify --upstream` 探测 `package.json#dsh.client.inject` / `dsh.client.external` 模块存在性）时，宿主机无法启动 `npm` 子进程，或遇到 npm 包仓库（npm registry）网络超时及非 `E404` 故障；
   - 单独编译或独立 `.d.ts` 检查发现源码存在语法错误；
   - `ts.Program` 编译或验证引擎运行期间触发未预期的工具内部异常。

**裁决结果（`exit 1` 与 `exit 0`）**

   上述 `exit 0 / 1 / 2` 三值退出码契约适用于 `dsh-seam` 自身 CLI 命令（`scan` / `verify` / `sync`）：
   - `不兼容 / 契约违约`（`exit 1`）：任一已执行层检出不兼容即阻断（`verify` 已完成源码编译但检出违约时，仍一并在终端输出下述按职责边界不作阻断的接触面披露，不因存在阻断报错而吞掉其余披露）：
      - 装配层：`package.json` 中 `@deepseek-ai/dsh-*` 依赖声明版本冲突、`engines.dsh` 语法非法或离线准入失配、`package.json#dsh.client.inject` 字段格式非法、`package.json#dsh.client.external` 声明非法（格式错误或引用自身包名）或 `verify --upstream` 目标版本缺失所引用的 `@deepseek-ai/dsh-*` 根包、`package.json#dsh.bundle.patch` 字段格式非法/路径越界/补丁文件缺失，或 `verify --upstream` 目标版本缺失插件静态耦合面直接引用的 `@deepseek-ai/dsh-*` 子包；
      - `tsc` 编译层：单独编译出现类型错误（不含 `Context` 未声明属性）、参照基线标记为未受空值保护的直接读取字段在目标版本变为可空、参照基线中有上游声明锚定的本地 `declare module` 重声明成员在目标版本失去上游定义、包内独立 `.d.ts` 引用断裂或声明合并冲突，或 `coupling.json` 耦合面快照发生漂移；
      - Cordis 运行层：`scan --check --implicit` 检出未关联 `defineSeamTest` 的隐含依赖或已失效的测试条目。
   - `兼容`（`exit 0`）：当前模式承诺覆盖的闭合检查子集全部通过且具备非空正向证据（不担保子集之外的运行期或宿主启动风险），同时在终端披露静态层按职责边界不作阻断的接触面与提示：
      - 装配层提示：跨版本预演下目标版本超出当前 `engines.dsh` 区间，`dsh.client.inject` 引用包在目标版本中未找到或为本地路径跳过探测；
      - `tsc` 编译层披露：未出现在 `inject` 中的仅本地声明上游接口扩展成员（按 `模块#接口` 披露，不阻断也不纳入 `--implicit` 门禁）、已识别的隐含依赖（零配置模式与默认 `scan --check` 下披露不阻断，测试套件模式 `--check --implicit` 下须全部关联 `defineSeamTest`）；
      - 无源码耦合面提示：通过插件包准入、耦合面位于 `package.json` 或运行层且无 TypeScript 源码耦合面的插件。

   **外部测试运行器结果边界（`vitest` / `node --test`）**
   - 用户定义测试接入 `tests/seam/` 后由插件仓自身的 `vitest` 或 `node --test` 运行，遵循测试框架自身的通过（退出码 `0`）与失败（非零退出码，通常为 `1`）二值结果；无论失败原因是未产生真实的插件挂载或事件交互、回调抛错、业务断言失败，还是运行前置条件未就绪（如缺少 `coupling.json`、`schemaVersion` 不匹配、缺少官方测试包或挂载预检失败），均以测试抛错失败呈现，不单独区分 `exit 2`。

## 3. 渐进式接入

`dsh-seam` 提供由浅入深的不同接入方式。

### 3.1 零配置模式

此模式插件仓库无须接入任何工具文件，直接运行 CLI 命令完成检查。由于没有任何文件落盘、也未接入仓库内测试，参照基线只在内存中即扫即验。验证范围限于静态层（装配层与 `tsc` 编译层），由 `tsc` 编译层归入隐含依赖的接触面以及无 TypeScript 源码耦合面的插件仅在终端输出提示，不报告错误。

### 3.2 单文件契约模式

此模式插件仓库在插件包根目录下维护一份 `coupling.json` 耦合面快照。这一步跨过了耦合面数据的落盘边界，补齐了无落盘时缺失的能力：持久化 `tsc` 编译层数据以锚定已知良好上游版本下的参照基线（防止先升级本地 `node_modules` 再验证时，被上游删除的 `Context` 已声明属性因失去旧版参照被误判为 `Context` 未声明属性而漏放、本地重声明过的上游已有成员被删除因失去旧版参照而被掩盖，或非空变可空失去旧版参照基线），并在 CI 中由 `scan --check` 守护快照与源码同步，使上游耦合变更在 PR diff 中直接可见。

在问题空间上，由于仍未引入插件自身的运行时测试断言，其裁决边界依然限制在静态层。

#### 3.2.1 `coupling.json` 耦合面快照

`coupling.json` 耦合面快照是耦合面数据中的环境装配与版本溯源数据以及 `tsc` 编译层数据在插件包根目录下的持久化文件，始终依托所在插件包根目录执行验证，与插件包内的源码、`package.json` 及手写独立 `.d.ts` 协同工作。快照遵循以下版本与结构校验规范：

- 版本与生成器信息：记录 `schemaVersion`、`generator: { dshSeam, typescript }` 与 `generatedAt`（`scan --write` 落盘时保持幂等写入：目标依赖包、显式编译配置与 `tsc` 编译层数据未变时不重写文件刷新 `generatedAt` 时间戳），排障时可直接区分“上游接口变更”与“扫描工具或编译器升级”。遇到高于当前支持版本的 `schemaVersion` 时，验证与写入命令均在前置阶段对称拒绝执行（`exit 2`）并提示升级工具；遇到不兼容的旧版或缺失 `schemaVersion` 的快照时，校验与验证命令前置拒绝（`exit 2`）并提示重新运行 `scan --write` 迁移，`scan --write` 允许原地升级为当前格式。
- 结构校验：读取 `coupling.json` 时核对必需字段与字段类型是否合法，损坏、缺必需字段或结构非法前置拒绝（`exit 2`）并提示修复或重新运行 `scan --write`。

### 3.3 测试套件模式（接入 DSH 耦合面测试库 + 编写用户定义测试）

此模式需要插件仓库在维护 `coupling.json` 耦合面快照的基础上，通过 `sync` 将 DSH 耦合面测试库（`tests/seam/`）与验证脚本接入到插件仓库，并由开发者在插件仓库中编写用户定义测试（如 `tests/seam.test.ts`）。

裁决边界由此从静态层跨入动态层（Cordis 运行层），验证脚本与耦合面测试库职责分离：
- 验证脚本（`scan --check --implicit` / `verify`）负责静态快照校验、源码单独编译验证与隐含依赖标识对账（核对源码中的隐含依赖是否均已在用户定义测试中关联 `defineSeamTest`、且无失效条目）；
- DSH 耦合面测试库（`tests/seam/`）专注于 Cordis 运行层，向开发者提供运行时测试原语，并在运行测试（`Vitest` 或 `node:test`）时执行真实 `new Context()` 插件挂载与用户定义测试。

#### 3.3.1 DSH 耦合面测试库

DSH 耦合面测试库（`tests/seam/`）由 `dsh-seam sync` 从工具仓 `payload/` 单向复制到插件仓库（连同供本地离线调用的 CLI 验证脚本 `scripts/`；工具自身测试代码仅留在 `dsh-seam`，不写入插件仓库）。同步前检查插件仓目标同步路径是否存在未提交修改，存在未提交修改、目标目录非 Git 仓库或源仓 `payload/` 存在未提交改动时拒绝覆盖（`exit 2`），并在同步时清理目标同步目录中已废弃的旧同步文件而不触碰插件仓自有脚本。

> 传入 `--update` 时联网查询 `dsh-seam` 远端最新正式 SemVer tag，与插件仓当前已同步的工具版本比对，存在新版时自动拉取更新；网络不可达、远端无正式 tag 或存在上述未提交修改时返回 `exit 2`。

1. 零额外工具依赖（按需协同插件仓已安装的上游包与官方测试包）：
   通过 `npx github:YMoose/dsh-seam#<tag>` 直接运行或同步（文档与 CI 固定具体 `#<tag>` 或 commit，不拉取浮动分支）。同步到插件仓库的脚本与测试库在编译期仅依赖 `@deepseek-ai/cordis`、`typescript` 与 Node.js 内置模块，不在插件仓引入任何第三方工具库依赖；插件仓在 `devDependencies` 中按自身耦合面安装的 `@deepseek-ai/dsh-*` 上游包与官方测试包（如 `@deepseek-ai/dsh-agent-loop-testkit`、`@deepseek-ai/dsh-tool-testkit`），可在测试中通过 `Context` 组合或运行时动态加载直接协同。
2. 测试框架适配（优先适配 `Vitest`，兼容 `node:test`）：
   优先与 DSH 宿主及主流插件仓使用的 `Vitest` 管线结合（无需额外 `tsc -> dist-test` 编译步骤，与插件仓已有的 DSH 前端 / React 等 Vitest 测试共用同一套运行管线），同时原生兼容零依赖的 Node.js `node:test` 管线。
3. 提供协同官方测试包与耦合面数据的测试原语：
   为避免在测试中伪造宿主业务逻辑导致与上游实际行为脱节，测试库基于真实的 `@deepseek-ai/cordis` `Context` 实例、插件仓已安装的官方测试包（`dsh-*-testkit`）与上游包，以及 `coupling.json` 耦合面快照，提供测试原语：
   - 插件挂载（`mountPlugin`）：以空 `Context` 实例（`new Context()`）为基础，先按测试需要加载已安装的真实 `@deepseek-ai/dsh-*` 服务或官方测试包（如 `@deepseek-ai/dsh-agent-loop-testkit`。若测试无需真实上游服务则不加载）。再对照 `coupling.json` 的 `injectedServices`（含 `apply` 内 `ctx.inject` 声明的可选服务）与插件对象 `plugin.inject`，将其中尚未加载的其余依赖服务补齐为带调用记录（`calls`）的测试 Mock 服务（显式传入 `services` 时仅按传入清单补齐）。未在 `stubs` 中声明的方法调用与属性访问直接报错，支持顶层共享 `stubs` 及按用例覆盖，也支持通过 `omit` 故意省略服务以验证缺失降级。最后按插件对象 `plugin.inject` 执行预检（必需服务仍缺失时立即报错）并挂载插件，在测试结束时幂等执行 `dispose()`。
   - 事件驱动与回调执行校验：既支持通过官方测试包执行真实场景动作（如发送消息、调用 `@deepseek-ai/dsh-tool-testkit` 的 `executeToolFixture` 执行工具）由真实上游模块自然产出事件，也支持在未加载对应上游模块时直接调用 `emit` / `parallel` / `waterfall` 派发事件，使得被测插件源码中的 `ctx.on(...)` 事件回调函数真正执行。测试库自动校验目标回调函数在测试中确实被触发执行（防止回调一次未跑而空跑通过），且一旦回调函数在执行中抛出异常即直接判测试失败。
4. 测试运行期插件挂载与用户测试执行：
   在测试运行期，测试库读取 `coupling.json` 耦合面快照、当前 `node_modules` 环境与用户定义测试，执行真实 `new Context()` 插件挂载验证与用户定义的隐含依赖测试用例，并校验每条用户定义测试至少触发过一次上述挂载或事件派发原语（浏览器端 UI 渲染及无需挂载 Cordis 的独立纯函数仍由插件仓自身的 DSH 与 React 测试覆盖）。

#### 3.3.2 用户定义测试

用户定义测试指插件开发者借用 DSH 耦合面测试库原语编写、用于关联隐含依赖并执行运行时验证的测试文件（如 `tests/seam.test.ts`）。当源码中存在由 `tsc` 编译层归入隐含依赖、无法在编译期证明兼容性的接触面时，需要插件开发者在用户定义测试中完成：

1. 关联目标隐含依赖并编写运行时测试（`defineSeamTest`）：
   提供隐含依赖的唯一标识，通过其关联源码中的对应隐含依赖并编写调用测试库原语的测试函数，供 `scan --check --implicit` 执行标识对账，并在运行测试时执行断言。
2. 调用测试库运行验证：
   在同一测试文件中调用耦合面测试库，传入上述隐含依赖测试，运行 `vitest` 或 `node --test` 时，测试库结合本仓 `coupling.json` 与当前运行环境，自动执行真实 `new Context()` 插件挂载验证与隐含依赖运行时测试，并校验每条测试均产生了真实的插件挂载或事件交互。
