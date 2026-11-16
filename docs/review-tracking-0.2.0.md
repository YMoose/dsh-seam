# dsh-seam 0.2.0 评审追踪台账

> **目的**：两轮 review 的全部发现 × 修复批次的单一事实底册。后续批次（L 系列 / 批 4 / 批 5 / 发版线）开工时以此为准，不再依赖会话记忆。
>
> **来源**：
> 1. 前次外部 review 正文 22 项（用户提供原文；提出时基线 `v0.1.0..93cb281`）；
> 2. 《dsh-seam 0.2.0 发版评审报告（两轮 review 合并）》（`review-0.2.0.md`，2026-11-15，评审基线 `93cb281`）——对前次 22 项逐一复核（成立 14 / 部分成立 6 / 已修复 1 / 不成立 1）并新增本轮五线深评发现；
> 3. 修复批次提交链（批 1 `4a02767` → 批 2 `56056f4` → 批 3 `021471b..d4a8731`）。
>
> **编号体系**：`A/B/C/四` 与 `P0/P1/P2` 为 review-0.2.0.md 编号；`R/G/L/D/H + 取舍①-⑤` 为内部批次规划标签。两套并存时以报告编号为主键。

---

## 1. 状态总览

| 分类 | 数量 | 说明 |
|---|---|---|
| 已修复（含报告复核前已修的 B1） | **12** | 见 §2，全部带 commit 与锁定测试 |
| 批 3 新实锤、待补 | **1** | A4 后半：合法 JSON 但非契约对象 → 裸栈（`{}`/`[1,2]`/`"str"`/`null` 四形态实测） |
| 存续 · L 系列（挂起待讨论） | ≈3 | P1-1/B6 `$` 前缀 + L0 判别拓宽两形态 |
| 存续 · 批 4（CI 完成性） | ≈6 | P1-5/C2、C1、C4、C7、C3、B3 |
| 存续 · 批 5（卫生池，含取舍⑤） | ≈10 | P1-2/B10、B8②、C6①、A3、B4、B9、双实现等 |
| 存续 · 设计悬置 | 2 | B7 反向 borrowed 环境依赖；幂等 generatedAt 与决策 8 的张力（决策 20 定案边界） |
| 存续 · 发版线（原对话，用户叫停中） | 1 | P0-3 版本号 / README 计数 / design.md 变更记录 |

测试基线：批 3 后本仓 **100/100**（批 1 前 87→批 3 后 100）；消费仓 dsh-log-enhance **313/312**、check/verify exit 0、零 ambient 噪音；CI 双平台（ubuntu + windows）批 1 起绿。

---

## 2. 已修复（按修复时间序）

| 报告项 | 一句话 | 修复 | 锁定 |
|---|---|---|---|
| B1 | `--upstream` 回落可选到超前版本 | `603c7dc`（评审基线前） | `verify-upstream.test.ts:74-76` 向量 |
| P0-1 / A1 | Windows 5 红（路径分隔符 + `import(win32)`） | `34e8886`+`e2e4697`：windows CI job（红基线）+ 平台中立断言 + file-URL imports | platform-test 双平台 CI |
| P0-2 / A2 | 登记表非数组静默当空清单 | `4a02767` 批 1 **G1**：corrupt state fails `--check` | 批 1 机制测试 |
| 原文#4（报告未单列） | 事件载荷非空约束被无守卫快捷分支丢弃（`pin:true` 加宽仍 3/3 绿） | `4a02767` 批 1 **G2**：fast path 不再绕过 `Exclude` 检查 | 批 1 机制测试 |
| B1 残留 / P2 semver | `+build` metadata 破坏回落上界 | `4a02767` 批 1 **G3** = 决策 21：入口拒绝不可解析目标 | 决策 21 已落地 |
| P1-4 | Windows npm spawn ENOENT + 把工具故障译成「上游下架请改 manifest」（§2.5-2 红线首例） | `4a02767` 批 1 **G4** = 决策 21：`shell:true` + 三态判定（cannot run / cannot query / E404 才是 registry 结论） | 决策 21 + PATH 摘除实测 |
| 原文#6（报告未单列） | 合法空值保护假红（`=== null`/`?.`/`!`/truthy 家族） | `56056f4` 批 2 = **决策 22**：三态词汇表 + 忠实重放（取舍①锁定） | `guard-null.test.ts` 五形态 + 三向诚实性锚 |
| P1-3 / B5 | 嵌套键序漂移假红（`--check` 裸 `JSON.stringify`） | `32eedc2` 批 3 = **决策 20**：canonicalize 深排对象键、数组保序；幂等写入保持字节级（定案取舍） | `coupling-gate.test.ts` 三向（重排绿 / 哨兵红 / 归位幂等） |
| B8①（悬置决策①） | ambient `.d.ts` 内诊断双层静默（skipLibCheck 抑制 + 主循环吞） | `021471b` 批 3 **D1** = **决策 19 A0**：第二轻量 program 收集，advisory 列出不阻断；语料两仓实测零噪音 | `ambient-diagnostics.test.ts` |
| A4 前半 | 契约缺失/损坏裸栈；skip 分支排在文件检查前（无依赖+路径错=exit 0 假绿） | `a192730` 批 3 **G5**：输入门四查先于一切环境判定，逐目标隔离 | `verify-input-gate.test.ts` |
| —（报告未提，批 3 repro） | verify 的 root 锚进程 cwd 而非包根：从仓根跑子包 → ambient 不可见 + TS1287 假红 | `a192730` 批 3 **L5**：包根 = `dirname(coupling)` 且自带 `package.json`；临时/外部回退全局 root（M6/M8、cli Level 0 语义保留） | `verify-input-gate.test.ts` L5 用例 |
| 原文·多版本缺口#4（报告未单列） | 空隐含依赖证据全绿（`fragments:[]` 占坑 / `delegations:[]` 靠 `!==undefined` / `tests:[]` 零迭代） | `d926dd0` 批 3 **G6**：空值落入「无证据」红 | `implicit-evidence.test.ts` 三形态 |

---

## 3. 存续项（按归属线）

### 3.1 批 3 收尾（一处，待补）

| 项 | 内容 | 修法方向 |
|---|---|---|
| **A4 后半**（批 3 实测新实锤） | 合法 JSON 但非契约对象：`{}` / `[1,2]` / `"str"` → `engine.js:246` `Object.entries(undefined)` 裸栈；`null` → `verify:182` 裸栈 | G5 输入门补「是对象」检查（一行 + 用例四形态） |

### 3.2 L 系列（用户挂起，干完批 3 后讨论）

| 项 | 内容 | 判别规则（讨论时用） |
|---|---|---|
| P1-1 / B6 | `\b$name\b` 的 `$` 是正则锚 → `$event`/`$agent` 字段面整条漏记（`analyze:565/1308`） | 序列化 bug，直接修域 |
| 原文#5 后半 | L0 判别拓宽漏记两形态：`(event.type as string) === 'private/a'`、`const kind: any = event.type; kind === 'private/b'` → 0 嫌疑 | 若属 §5「白名单不收录域」→ 边界问题走 §3.4；若属识别域内 → bug |

### 3.3 批 4（CI 完成性 + 取舍④）

| 项 | 内容 |
|---|---|
| P1-5 / C2 | 安装失败降级双向不符声明：L1/L2 可被网络抖动打红（borrowed 段依赖 node_modules，dsh-log-enhance 为真实触发面）；L0 断言面缩水为静默观测 |
| C1 | history job 缺本仓 `npm ci` 自愈（与 `ci/README.md:69` 承诺冲突；pin TS7 语料触发决策 17 假红风险） |
| C4 | 基线一致断言可恒真（`(no probes line) === (no probes line)`；baseline 退出码不查） |
| C7 | history 零案例判绿（corpus 有 exit 2 保护，history 无） |
| B3 | `--recursive --upstream` 先联网装配后打印发现表 + `discoverPluginPackages` 跑两次（AGENTS §2.1 字面） |
| 取舍④ | G8 正向锚合成仓方案（原文：「history fixture 全 expect: routine，扫描器退化 0/0 仍满足 NEW=∅」——正向检测断言缺失） |

### 3.4 批 5（卫生池 + 取舍⑤）

| 项 | 内容 |
|---|---|
| P1-2 / B10（=取舍⑤） | `--write` 静默覆盖未知 schemaVersion（读拒绝、写销毁的单向门，未知字段丢失） |
| B8② | `engine.ts:1349-1376` 建树在 try 外，异常残留 `dist-test/dsh-types-*`；`--upstream` 临时目录仅 exit hook 无信号处理 |
| A3 | 豁免只给计数不逐条具名（AGENTS §2.4 字面） |
| C6① | `cli-manifest.test.ts:235` 断言恒真（正则缺冒号，死代码） |
| B4 | `--json` 无元数据头 → L0 ephemeral 契约按 legacy 放行、无溯源 |
| B9 | types-root ↔ 本地版本替代关系双向不披露（缺 dsh-\* 静默回落 / 手动目录混入 cordis 覆盖本地） |
| P2·双实现 | schema 校验 ×2（engine/verify 文案一中一英）、semver 比较器 ×3、history 解析终端文本（建议 verify 出机器可读输出） |
| P2·裸栈家族 | `analyze:1706` package.json 损坏；`check-compat:52`、`write-baseline:50` |
| P2·小项 | bump FIELDS 漏 `optionalDependencies`；本地路径 origin 写绝对路径无警告；`@types/node` 22 vs engines≥24.9；`DSH_LOG_ENHANCE_*` 别名清退（0.3） |

### 3.5 设计悬置（须 §3.4 边界流程）

| 项 | 内容 | 状态 |
|---|---|---|
| 悬置②（B7 反向 / P1-5 同根） | `borrowed` 登记依赖扫描期 node_modules：干净检出 → `borrowed=[]` 入契约 → verify 时真实借用被误标 `[anchored -> borrowed] 'X' was anchored`（文案失实）假红。报告建议：coupling 记录「borrowed 检测环境缺失」标记 + verify 提示重扫 | 未决，与批 4 一并讨论 |
| 决策 20 定案边界 | 键序重排后 `--write` 判变 → 刷新 `generatedAt`，与决策 8「generatedAt 表示内容实际变化时间」有张力 | 已定案接受（字节级幂等的代价），可记入 §5 已知边界 |

### 3.6 发版线（原对话，用户叫停中）

P0-3：`package.json` 0.1.0、README 9×`#v0.1.0`、计数（"52 项"/"15 项决策"）、design.md 变更记录缺 0.2.0 条目。发版顺序建议见报告 §6（P0-1/2、P1-4、P1-3 已完成，P1-1/2/5 与 P2 高价值子集在其后，P0-3 最后）。

---

## 4. 待决取舍登记

| # | 内容 | 状态 |
|---|---|---|
| ① | 守卫忠实重放：探针颜色 ≡ 源码颜色 | **已锁定**（批 2 测试锚定） |
| ② | L0 拓宽深度（原文细节已随 review-0.2.0.md §3.2 L0 判别两形态部分找回） | 待 L 系列讨论 |
| ③ | 显式 files 装配集合 | **实体已明确 = B2**：①显式 coupling 不参与 `--upstream` 装配（`cli.mjs:831-843`）；②`dshSeriesPackagesOf`（:626-638）漏 augmentations-only 引用 → 该面多版本验证静默回落本地（错绿） | 待批 4/5 讨论 |
| ④ | G8 正向锚合成仓（正向检测断言） | 待批 4 |
| ⑤ | H5 = P1-2/B10 写入门禁 | 待批 5 |

---

## 5. 报告结论与当前实际的偏差说明

- 报告 §1「不具备直接发 0.2.0 条件」的三类阻塞中，P0-1/P0-2 已解，P0-3 属发版线动作；5 项 P1 中 P1-3/P1-4 已解。
- 报告 §4 贯穿主题「红=真问题纪律稀释」：假红源已修 3/5（判空家族=批 2、键序=批 3、Windows npm 误诊=批 1）；CI 假红（P1-5）与 borrowed 空登记假红（悬置②）在批 4 域。
- 报告 §3.4 悬置决策①（ambient）已按 §3.4 流程定案为决策 19 A0 并落地；悬置②未决。
- 报告未单列、由用户原文 + 批次修复记录补全的三项：事件载荷 pin（批 1 G2）、空值保护假红（批 2）、空证据假绿（批 3 G6）。
