# ArkReverse 实施计划、任务分解与验收门槛

版本：0.5 · 初版日期：2026-09-11 · 修订：2026-11-02 · 软件版本：0.1.0 预览版

## 2026-11-02 版本冻结更新

T57–T69 的按需/无头实现及 T70 已有双样本测量进入本次 Git 基线。工作线程回收固定为每线程 256 单元；64 单元仅保留实验报告，不进入冻结配置。此次不重复钱包/浏览器全量分析。

桌面端补齐运行时依赖闭包、profile 配置加载顺序、启动错误信息、项目废纸篓删除、不同 HAP 独立项目选择、按需可读源码接线及 if 括号修复。HarmonyAppAnalyzerDemo 识别 14 个文件、160 个函数；EntryAbility 的 8 个函数中 5 个有输出，3 个未支持并展示原因。用户已确认界面修复效果。

软件 0.1.0 的具体完成状态以仓库根 DEVELOPMENT.md、CHANGELOG.md 为准。T51/T55/T56 仍需干净机器验证、正式签名、公证与安装包；T70 历史测量不替代本版成品的干净机发布验收。下一阶段优先入口/输出一致性、项目生命周期、删除后的共享对象回收和按需诊断/继承/映射接线，之后按收益扩展语义规则。

CLI/MCP 与批量导出当前仍输出核心生成 JS，桌面可读整理层属于派生展示；该差异是明确待办，不能把旧版 T44 的完成状态扩大为新版三入口可读文本完全一致。

本计划配套 [系统设计与开发规格](arkreverse-system-design.zh-CN.md)，保留 [原始调研](design/arkts-decompiler-design.zh-CN.md) 作为技术背景。任务 ID 可直接转为 issue；任务表中的状态和证据链接反映当前实际进展。

当前执行状态（2026-10-31）：T01–T28 的主要纵向能力、T33/T34 的类继承与引用基础、T36 多纪元 profile、T38–T44 桌面工作台已经形成首版。HwWallet 与 Huawei Browser 两个真实应用已完成旧全量链路，其中 Browser 包含 214,219 个函数和 9,976,632 条指令。T57–T68 的按需/无头主线已经接通：新项目由 CLI、MCP 或 Electron 导入时只建立轻量源码目录和 baseline 索引，源码、Panda 指令和控制流在请求时生成，普通流程不再物化 Raw/CFG/SIR/AST；全量源码通过流式导出生成。T69 的旧项目迁移核心和双样本只读演练也已完成：不完整 Wallet 被安全拒绝，完整 Browser 可在仅源码模式回收约 4.13 GB。真实 Browser 暂不执行删除，因为它仍是 T70 新旧性能对照基线。下一项是 T70 双样本性能与发布门。

## 0. 2026-10-29 架构迁移主线

### 0.1 目标与不变项

本轮不是重写反编译语义，也不是删除当前已验证能力。以下部分继续复用：

- profile/版本识别、指令语义目录、Raw 解码、CFG/SIR/恢复 pass、来源映射算法。
- 项目锁、原子对象存储、WorkerSupervisor、任务状态、注释 overlay。
- 源码目录/类结构恢复、搜索/Xref 语义、Electron 工作台。

需要替换的是**编排和持久化边界**：

```text
旧默认：import → Raw 全量 → CFG 全量 → SIR 全量 → source 全量 → index
新默认：import → lightweight baseline/index → 按请求临时 Raw/CFG/SIR → final JS cache
全量导出：baseline → dependency batches → transient decompile → final source files
```

GUI、CLI、MCP 必须共用新的 `ApplicationService + DecompilerSessionService`。MCP 不得调用桌面 HTTP 页面或复制 CLI 子进程输出来实现查询。

### 0.2 任务清单

| ID | 工作与主要落点 | 依赖 | 完成证据 |
|---|---|---|---|
| T57（已完成） | 冻结旧基线与新契约：记录 Wallet/Browser 当前时间、RSS、目录体积和代表源码 hash；定义 `ExecutionMode`、`SourceUnitKey`、`BaselineKey`、`CodeCacheKey` | 现有首版 | `benchmarks/baselines/2026-10-29-legacy-full-pipeline.json`；协议 8 项正反例；只读采集未修改旧项目 |
| T58（已完成） | 源码单元与轻量目录：从模块/record/类/函数恢复稳定 `SourceUnit`，把目录、继承、函数 locator 与跨函数最小上下文从全量产物中剥离 | T57 | `source-units.json` 不含 JS/SIR；Browser 两个 ABC 共 214,219 个函数，与旧源码分母一致；主 ABC 10,266 单元、11,368 类、3,040 条继承，约 3.5 秒生成 |
| T59（已完成） | ABC 随机读取接口：按 `EntityKey` 直接读取 RawFunction/异常表/字符串引用，支持 Panda 指令分页；不要求 Raw manifest 已存在 | T57,T58 | Wallet/Browser 各抽取 1,000 个函数逐字段对照全通过；各约 3 秒；33,752 指令大函数 34 页精确一致，单函数缓存后约 3.5 秒 |
| T60（已完成） | `BaselineIndexer v2`：单次扫描实体、继承、字符串、模块和静态引用；整数实体 ID、紧凑 usage edge/site pack；可恢复检查点 | T58,T59 | Browser 214,219 函数冷构建约 9 分 59 秒；主包+组件数据库 305.8 MB；2,404,917 个引用位置；符号/字符串/双向 Xref 无源码可用；从 189,824 检查点恢复和 U+2028 协议回归均通过 |
| T61（已完成） | `DecompilerSessionService`：以源码单元为事务，从 ABC 临时构建 Raw/CFG/SIR/AST，生成最终 JS 后显式释放 workset | T58–T60 | Wallet `MainAbility` 21/23、Browser 代表文件 14/16，无旧 Raw/CFG/SIR 即可生成且语法有效；取消走统一释放；Browser 连续 20 次释放后 RSS 基本稳定；证据见 `benchmarks/baselines/2026-10-30-decompiler-session-t61.json` |
| T62（已完成） | 最终代码缓存：磁盘保存 JS、紧凑来源/跳转元数据、质量摘要和诊断；内存只保留小型 LRU；完整缓存失效键；用户重命名独立于基础缓存并只重跑目标 SourceUnit | T61 | Browser 冷生成 572 ms/磁盘命中 1 ms，Wallet 552 ms/2 ms；语义/规则/pass/打印器失效、只读不落盘、失败无半缓存均通过；overlay 使用独立 ID，不覆盖基础缓存，拒绝跨单元键、非法名和保留字，且只采用用户明确名称；证据见 `benchmarks/baselines/2026-10-30-final-source-cache-t62.json` |
| T63（已完成） | 按需低层视图：Panda 直接解码；CFG 临时生成并返回有界切片；调用图复用 baseline 有界投影；只有显式 debug 请求可保存低层产物 | T59,T61 | Browser/Wallet Panda 首页分别 59/42 ms，CFG 分别 42/41 ms，普通请求持久化数均为 0；Panda/块/边/诊断均有硬上限；CLI、MCP、工作台已共用该服务；证据见 `benchmarks/baselines/2026-10-30-low-level-views-t63.json` |
| T64（核心完成，待全量门） | 流式全量导出：依赖感知分批、有限并发、逐 SourceUnit 原子写入、checkpoint、取消/恢复；最终只输出源码/元数据/报告 | T60–T62 | 强连通依赖批次、1–16 并发、原子源码+Brotli 元数据、检查点校验、取消恢复和篡改重生成均通过；代表单元保留完整函数分母且无 Raw/CFG/SIR/AST 文件。Wallet/Browser 全量质量与 RSS 归入 T70；证据见 `benchmarks/baselines/2026-10-30-streaming-export-t64.json` |
| T65（核心完成） | 分层搜索：符号/路径/字符串/Xref 直接查 baseline；已缓存源码全文即时查；全应用源码全文是显式渐进任务 | T60,T62,T64 | 缓存搜索只读取校验后的 `source.js`；渐进搜索有界并发、可取消并复用最终缓存；结果明确报告缓存/生成/缺失/搜索单元、`enumerationComplete` 和全应用覆盖状态；证据见 `benchmarks/baselines/2026-10-30-layered-source-search-t65.json` |
| T66（已完成） | MCP composition root：新增 `@arkreverse/mcp-server`，锁定官方 Server SDK，stdio 首发，项目根授权、结构化错误和 stdout 纯净 | T57,T61（公开 API 先稳定） | 官方 Server/Client SDK 均锁定 2.4.0；独立二进制不依赖 Electron；进程内及真实 stdio 官方客户端均完成 initialize/list tools/list resources；项目根经过 `realpath` 并拒绝兄弟目录/符号链接逃逸；与 T67 合计 10 项 MCP 契约/集成测试通过 |
| T67（已完成） | MCP 工具与资源：项目、应用导入、文件树、源码、Panda、搜索、Xref、图、导出、job status/cancel；大文本走 resource URI；关闭连接取消任务并回收项目会话 | T61–T66 | 12 个工具、1 个静态资源和 5 个资源模板；导入只允许在授权根内创建新项目并调用轻量准备服务；分页/响应/图规模有硬上限；官方客户端驱动真实 HAP/ABC，MCP 源码与核心直接反编译的 SourceId、文本完全一致；只读查询不落缓存；任务所有权、取消、报告门控与有界保留通过；证据见 `benchmarks/baselines/2026-10-30-headless-mcp-t67.json` |
| T68（已完成） | CLI/桌面迁移：新项目默认 baseline + on-demand；CLI `source/disasm/export --stream/analyze-debug/mcp`；桌面取消自动全量 10 阶段 | T61–T67 | CLI、MCP、Electron 共用 `LightweightProjectPreparationService` 和 `HeadlessProjectSession`；目录在索引前发布；桌面文件树、源码、Panda、CFG、baseline 搜索/Xref/调用图、重命名和流式导出已接入；旧全量命令仅显式 debug/兼容使用；Electron 不成为 MCP 依赖；跨入口回归通过 |
| T69（核心完成，真实清理待 T70 后） | 旧项目迁移与回收：识别现有全量项目，复用最终源码/索引，按预览→精确计划号执行方式回收可重建中间层；不自动删除用户数据 | T62,T68 | `LegacyProjectMigrationService` 与 CLI `migrate plan/execute` 已完成；执行前写元数据备份和执行日志，执行后复验源码/索引（索引内含注释）摘要，输入对象保留用于重建；失败/中断有日志；Wallet 不完整项目被拒绝，Browser 标准模式已无可回收层、仅源码模式可回收 4,131,393,727 B；为保留 T70 旧基线未执行真实删除；证据见 `benchmarks/baselines/2026-10-31-legacy-migration-t69.json` |
| T70 | 双样本性能与发布门：比较旧/新首次可用、首次/热打开、Xref、Panda、全量导出、RSS、项目体积 | T57–T69 | 性能报告和回归门；达标后才把旧 10 阶段主流程降为仅 debug/兼容 |

### 0.3 严格实施顺序

T57–T59 于 2026-10-29 完成，T60–T67 的相应核心、组合根或协议接线于 2026-10-30 完成，T68 三入口迁移和 T69 迁移核心于 2026-10-31 完成。Browser 是成功的完整旧流水线基线；当前保留的 Wallet 项目在旧 `raw-graph` 阶段失败，因此作为失败/局部基线单独记录，不能冒充完整性能结果。旧任务没有留下有效 RSS 采样，报告明确写为 `unavailable`，不把数据库中的占位 0 当成真实峰值。随机读取服务按已验证 locator 懒打开函数，只保留当前一个解码函数；NDJSON 只以 LF 字节分帧，U+2028/U+2029 保留为字符串内容。T61 将函数、类、模块绑定和字面量数组提炼为紧凑恢复摘要，Raw/CFG/SIR/AST 只存在于单个源码单元事务中；Wallet `MainAbility` 的质量分母与旧全量链路一致。T62 的基础缓存只含最终源码和紧凑元数据；重命名视图不进入基础缓存，按原始实体身份作用于目标源码单元，不猜测名称。T63 的普通低层查看只返回有界内存结果，只有显式 debug 模式和已配置调试存储同时存在时才允许落盘。T67/T68 的 MCP、CLI 与桌面适配层只调用 Application API；MCP 只读会话可临时生成但不写缓存，桌面写会话可保存最终源码缓存。T69 的执行必须使用刚生成的精确计划号，并在删除前落盘元数据备份和日志；Browser 的真实回收必须等 T70 对照采样完成后再执行。T70 仍须独立记录核心与原生子进程的有效 RSS。

```mermaid
flowchart LR
    T57 --> T58 --> T59 --> T60
    T60 --> T61 --> T62
    T59 --> T63
    T62 --> T64 --> T65
    T61 --> T66 --> T67
    T65 --> T68
    T67 --> T68 --> T69 --> T70
```

不得先做一个返回旧项目文件路径的“假 MCP”。T61 是主线决策门：如果代表源码文件仍必须依赖全应用 SIR，则先把真正需要的跨函数信息提炼为紧凑 `RecoverySummary`（模块绑定、类/继承、闭包父链、函数创建关系），再继续；不能把整个旧恢复上下文改名为 baseline。

### 0.4 阶段门槛

| 门 | 必须证明 | 未通过时 |
|---|---|---|
| G1 随机读取 | 不生成 Raw 全量快照即可精确读取任意函数和 Panda 页 | 停止 MCP/GUI 迁移，先修 RawBackend locator |
| G2 单元反编译 | 两个真实应用的代表文件可由 ABC + compact context 独立生成 | 补最小跨函数摘要，不允许回退全应用 SIR |
| G3 最终缓存 | 热打开、失效、原子提交、RSS 回落均可验证 | 不接桌面/MCP，先修生命周期和缓存键 |
| G4 流式导出 | 全量结果分母不降低，取消恢复有效，无全量中间落盘 | CLI 继续标实验性，不替换旧导出 |
| G5 三入口一致 | GUI/CLI/MCP 输出 hash、质量状态、来源查询一致 | 以核心 API 为准，禁止在 adapter 层修不同结果 |
| G6 双样本收益 | 首次可用时间、峰值 RSS 或落盘体积有明确收益且无正确性回归 | 保留兼容开关，分析瓶颈后再决定默认切换 |

### 0.5 MCP 首版边界

- 仅本地 stdio；不提供监听公网的 HTTP 开关。
- MCP Server 可作为独立命令启动，不加载 Electron、React 或工作台资源。
- 启动权限分为 `read-only | analysis-write | manage`，并在 tool 列表和每次写请求中一致执行；请求不能自行升级权限。
- 工具结果默认小于 256 KiB；源码、反汇编和报告通过 resource URI/分页读取。
- `get_source` 允许返回 `cache_hit | generated | queued`；长任务使用 job 工具，不让一次调用无限等待。
- 启动时显式配置允许的项目根；导入和导出路径必须经过同一文件安全策略。
- AI 得到的是原始名、恢复名、质量状态和证据，不允许 MCP adapter 猜变量名或提高恢复置信等级。
- 远程 Streamable HTTP 在认证、授权、配额、审计和多客户端 job 所有权完成后另行设计。

### 0.6 预估工作量

以一名熟悉当前仓库的开发者估算，T57–T63 约 12–18 人日，T64–T65 约 6–10 人日，T66–T67 约 5–8 人日，T68–T70 约 7–12 人日，总计约 30–48 人日。这里最大的未知量是 T61 所需的跨函数恢复上下文，不以 MCP 外壳代码量估算整体工期。

## 1. 开发顺序和资源假设

先打通一个动态工具链的读取和建图，再交付 CLI 低级分析，随后增加可靠源码恢复。UI 可以基于已锁定协议和录制结果提前开发，但不得替代真实内核验收。ArkUI 高级语法、静态源码恢复独立立项，不能成为 v0.1 发布的隐性必需项。

排期假设四名核心开发者：

| 角色 | 人数 | 主要责任 |
|---|---|---|
| A：编译器/原生后端 | 1 | 上游构建、原始读取、AbcKit、来源映射、原生生命周期 |
| B：编译器/反编译算法 | 1 | SIR、效果、CFG、SSA、异常/闭包/高级恢复 |
| E：工程与测试基础设施 | 1 | TS 服务、IPC、DB、CLI、工具链/语料 runner、CI |
| F：桌面/前端 | 1 | Electron、工作台、三视图、查询、交互、打包 |

涉及关键语义的任务由 A/B 交叉评审。QA/发布测试按需投入，纳入阶段余量。表中“人日”是初始工程估算，不包含尚未暴露的上游缺陷；排期在 P0 出具结果后重估，不按任务行机械相加为日历时间。

建议目标：P0 两周；v0.1 CLI 分析预览版在第 9–12 周；v0.2 桌面测试版在第 16–20 周；限定动态支持范围的 v1.0 在第 24–30 周。只有一名开发者时，先缩到单 profile + CLI + 基础语义，不能沿用四人排期。完整 ArkUI 与静态 ArkTS 不包含在这一稳定版时间承诺中。

## 2. 阶段依赖和里程碑

```mermaid
flowchart LR
    P0["P0：后端可行性与协议"] --> P1["P1：输入和原始分析"]
    P1 --> P2["P2：基础语义与源码"]
    P2 --> P3["P3：异常、闭包、模块及高级动态语义"]
    P1 --> UI["P5a：工作台开发"]
    P3 --> REL["P5b：稳定、性能与发布"]
    UI --> REL
    P3 --> ARK["P4a：ArkUI 独立能力"]
    P0 --> STA["P4b：静态后端独立可行性"]
```

P4 沿用初步调研的高级语言阶段，P5 拆成可提前进行的 UI 与最终发布。P3 的复杂 async/generator 可逐项延后，但必须从发布支持集合移除，不得留作“已支持但偶发失败”。

| 阶段 | 建议时段 | 可评审交付 | 进入下一阶段的硬门槛 |
|---|---|---|---|
| P0 | 第 1–2 周 | 一个固定工具链、最小 backend、特征样本、兼容/来源报告 | 实际打开、枚举、建图；异常/闭包缺口被定位；明确 Go/Conditional/No-go |
| P1 | 第 3–5 周 | 可导入 ABC/HAP/APP/HSP 的 CLI，原始实体/指令/诊断和断点存储 | 完整输入有完整分母；所有函数状态可见；损坏/取消可恢复 |
| P2 | 第 6–11 周 | 基础 JS 源码、CFG、效果模型、来源和批量导出 | 支持集合行为用例全通过；未知语义正确降级；产出 v0.1 |
| P3 | 第 12–21 周，按能力拆交付 | 复杂异常、闭包、模块/类和逐项异步支持 | 每个能力组独立通过；真实样本不丢实体；桌面可用 |
| P5a | 第 5–20 周 | 桌面三视图、检索、引用、批注和导出 | 无 UI 端解析副本；与 CLI 稳定输出 hash 一致 |
| P5b | 第 22–24 周，加风险余量 | 支持矩阵、安装包、升级/取消恢复、性能和发布报告 | 所有声明组合在干净机器通过，不支持组合明确禁用 |
| P4a/P4b | 分别单独估算 | ArkUI/静态原型及能力表 | 不共享其他目标的通过状态，达标后才加入发行包 |

P0 即可用 2–3 人推进，不必等待 UI 全职到位。后端适配和语义恢复是关键路径，不应让其承担全部 UI 与发布工作。

P1 的 TS 工作由 E 主责、F 协助约 6–8 人日，避免三周计划完全堆在一个工程角色上。P5a 先交付项目树和三视图；依赖 T34 的调用图随后接入，不能要求完整调用图早于其内核事实就绪。

## 3. P0：前两周的具体任务

### 3.1 任务清单

| ID | 工作与落点 | 角色 / 人日 | 依赖 | 完成证据 |
|---|---|---|---|---|
| T01 | 创建 pnpm/CMake 最小工程、质量脚本和目录；保留原调研 | E / 1–2 | 无 | **已完成**：本地 `pnpm check` 通过；CI workflow 已创建，待首次 GitHub run |
| T02 | 选取可构建开源动态链路，锁定全 manifest、工具与构建选项 | A / 2–3 | 无 | **已完成**：7.0 Release 的 28 项和 macOS 的 5 个预编译归档已固定 |
| T03 | 构建 AbcKit/原始读取依赖，导出 macOS arm64 最小 SDK | A / 3–5 | T02 | **当前范围已完成**：[macOS 构建报告](../reports/p0/t03-backend-build.md)；Linux 延后到发布适配 |
| T04 | 编译最小特征样本集并记录原始行为 | B / 2–3 | T02 | **完成**：12 类 fixture 均有源码、固定 ABC、锁定编译配方和预期轨迹，12/12 通过 Node/Ark 原始行为校验；当前恢复基线为 5 verified / 7 known-gap，见 [T04 报告](../reports/p0/t04-controlled-corpus.md) |
| T05 | raw 原型：头、全部实体、代码 PC、操作数、异常与调试信息 | A / 2–3 | T03,T04 | **当前范围完成**：正式 Raw Snapshot、稳定身份、覆盖率和三组真实 ABC 验证通过；见 [assembler 报告](../reports/p1/raw-snapshot-assembler.md) |
| T06 | graph 原型：完整元数据遍历、单函数建图、phi/边/输入输出复制 | B / 2–3 | T03,T04 | **完成**：正式 Graph Snapshot、type/users、稳定图 key、覆盖率、部分图保留、payload、普通 Phi→EdgeKey 与 CatchPhi→throwable NodeKey 已实现 |
| T07 | 评估实体和 PC 来源；实现必要的最小 side-table 实验 | A+B / 3–5 | T05,T06 | **当前范围完成**：锁定后端完整 pandasm 标识精确绑定 Raw EntityKey；backend PC 精确绑定 Raw InstructionKey，并区分 lowered/expanded/synthetic |
| T08 | 协议/生命周期实验：framing、精确值、打开释放、超时杀进程 | E / 2–3 | T03,T06 | TS↔C++ 正反例、连续 1,000 次会话/图释放与 RSS 曲线 |
| T09 | 输出 P0 决策和后续支持清单；锁定第一条基线 | A+B+E / 1–2 | T05–T08 | `reports/p0/decision.md`、`compatibility.json`、`profile.json` 和问题列表 |

这些任务的并行是开发团队排期建议，不表示本文已调用任何代理或在后台执行构建。

### 3.2 日程建议

| 工作日 | A | B | E/F |
|---|---|---|---|
| D1–D2 | 锁定 manifest、构建环境 | fixture 设计、原始语义用例 | 最小工程、协议 Schema 草案 |
| D3–D4 | 上游构建和 SDK 导出 | 编译/运行特征样本，图 API 试验 | 帧读写和假 worker 测试；UI 数据契约审阅 |
| D5 | raw 实体/指令/异常读取 | graph snapshot 与生命周期 | 精确值编码，CLI 调试入口 |
| D6–D7 | 来源 side table、Mac 构建 | handler、phi、环境关系检查 | 真实 worker 接入、取消/崩溃回收 |
| D8 | 干净目录加载、依赖体积 | 原始/分析实体核对、缺口缩小 | 循环运行、RSS、协议录制 |
| D9 | 修正关键适配问题 | 复查复杂特征和降级方案 | 汇总 metrics 和环境信息 |
| D10 | 与 B/E 完成决策评审 | 明确 P2/P3 可支持集合 | 固化 lock、报告与下一阶段任务 |

若 T03/T07 超过时间盒，D10 仍需提交失败证据和下一步成本，不把“继续试试”当作通过。

### 3.3 P0 最小特征语料

1. 常量、基本算术与返回。
2. if/else 和合流 phi。
3. 循环携带值和多出口循环。
4. 属性 getter 与连续两次读取。
5. 有 this 的方法调用与副作用参数。
6. 类、构造和原型关系。
7. 嵌套可变闭包。
8. 循环每次创建的捕获变量。
9. try/catch。
10. try/finally 覆盖返回。
11. 两模块导入导出及实时绑定。
12. async 或 generator 的最小挂起/恢复样本。

能编译的配置至少包含默认和去调试/优化变体，真实选项以工具链帮助与实际 argv 记录。某功能目标编译器本身不支持则标为不适用，并补一个其他适用样本，不能伪造 ABC。

### 3.4 P0 实验步骤与报告格式

固定操作顺序：

```text
解析已锁定的工具链 manifest
→ 检查下载对象、二进制和 ISA 的 SHA-256
→ 编译 fixture，保存实际 executable/argv/env whitelist/cwd
→ 在匹配运行时记录原始轨迹
→ raw 原型读取，导出原始实体和 PC
→ AbcKit 原型读取和建图，导出导入信息
→ 对齐实体、来源、异常、phi、环境与模块槽位
→ 关闭图和文件，重复运行观察内存/错误状态
→ 在干净运行目录做 SDK 加载自测
→ 生成 capability 与 decision 报告
```

工具命令不预设所有版本有相同 flags；`recipes/<profile>/` 记录实际验证后的参数数组。每项实验报告包含 input hash、host、toolchain hash、步骤、预期、观察、pass/fail/not_applicable、证据对象和后续 issue。

### 3.5 Go / Conditional / No-go 条件

| 决策 | 条件 | 下一步 |
|---|---|---|
| Go | 基线能稳定读取和建图；函数唯一关联；普通 SSA/调用可访问；来源/异常缺口有已验证处理路径 | 进入完整 P1/P2，P3 根据特征能力开放 |
| Conditional Go | 原始读取可用，部分图/映射信息不足，但基础语义链可验证 | 明确关闭受影响功能；先交付原始视图与基础源码；单列适配成本 |
| No-go for source | 不能稳定建图，或不能将图可靠关联原始函数，且两周内无有限修复方案 | 停止承诺该 profile 的源码版；继续原始工具，评估匹配版本或有限 builder 适配 |
| No-go for profile | 原始格式也无法可靠读取 | 不列为已支持；保留样本和识别报告，选择另一条可验证链路 |

No-go 不自动触发从零重写所有解析器和 SSA；需新 ADR，列出具体缺口、复用替代、样本规模和预算。

## 4. P1：可用的原始分析产品

| ID | 实现内容 / 主要文件 | 角色 / 人日 | 依赖 | 验收 |
|---|---|---|---|---|
| T10 | 项目锁、内容存储和原子提交；`storage/artifact-store` | E+F / 3–4 | T01,T08 | **已完成**：[交付报告](../reports/p1/project-storage-service.md)；同内容去重、不同位置保留、锁接管、迁移备份和崩溃恢复均已测试，并通过 HwWallet 75.8 MB HAP 实测 |
| T11 | Archive worker、条目清单/提取、路径与累计额度 | A / 4–6 | T08 | **核心库已完成**：路径/符号链接/CRC/体积/比例/嵌套限制与原子提取；独立 worker 待 T08 |
| T12 | HAP/APP/HSP 包模型、配置与 ABC 候选发现 | E+F / 3–5 | T10,T11 | **首个切片已完成**：[交付报告](../reports/p1/package-inspection.md)；内容存储与共享模块解析待 T10 |
| T13 | raw backend 产品化、分页实体/字符串/指令/异常表 | A / 5–7 | T05,T09 | **快照核心完成**：枚举状态、未知边界停止、正式导出已实现；服务端分页仍待 T16/T17 |
| T14 | profile registry/resolver、doctor 和能力握手 | E / 2–4 | T09,T13 | **已完成**：[交付报告](../reports/p1/profile-registry-and-doctor.md)；正式 manifest、组件摘要、精确纪元选择、运行时/分析范围分离、CLI doctor 和 Raw/Graph 能力握手均已验证 |
| T15 | 调度器、超时、取消、attemptId、worker 重启和断点 | E / 4–6 | T08,T10,T14 | **已完成**：[交付报告](../reports/p1/worker-supervisor.md)；持久队列、条件提交、崩溃重试、超时、强制取消、RSS/输出限制和中断恢复均已测试，杀死 HwWallet 分片 worker 后已有结果保留且剩余项继续 |
| T16 | SQLite schema、原始索引、分页/搜索、首次迁移 | E+F / 3–5 | T10,T13 | **已完成**：[交付报告](../reports/p1/sqlite-global-index.md)；schema 7、迁移备份、Raw 流式索引、FTS、正反引用、压缩来源包和断点恢复已通过 HwWallet 155,311 函数全量验证，查询存储由 12.39GB 降至 3.36GB |
| T17 | CLI import/inspect/function/search 和原始导出 | E+F / 3–4 | T12–T16 | **项目命令与正式导出已补齐**：[查询报告](../reports/p2/project-query-api.md)、[导出报告](../reports/p2/project-export-and-verify.md)；`project create`、`import`、`analyze`、`resume`、`status`、`cancel`、`function`、`search`、`xref`、`export`、`verify` 共用项目服务；指令/异常表分页接口仍待补齐 |
| T18 | P1 端到端、损坏输入、枚举完整性报告 | A+E / 3–4 | T17 | **主流水线首版完成**：[交付报告](../reports/p1/project-analysis-pipeline.md)；10 阶段可持久恢复，小型真实 ABC 已完整闭环，Wallet HAP 已完成导入和双 ABC 版本选择；损坏整包、配额和 Wallet 全流水线仍需正式验收 |

P1 最小演示：导入一个含多个代码实体的 HAP，列出全部已知函数，搜索一个字符串并跳到其原始引用，展示带异常表的函数，终止 worker 后继续查看已存数据，导出清单和反汇编。

P1 发布门槛：不得把“已发现”当“完整”；所有枚举出的函数体必须有 waiting/decoded/partial/failed 等状态；无法枚举区域必须报告。还没有源码的函数允许显示“仅反汇编”。

## 5. P2：基础反编译和 v0.1

| ID | 实现内容 / 主要文件 | 角色 / 人日 | 依赖 | 验收 |
|---|---|---|---|---|
| T19 | ImportedGraph/SIR/Origin 模型、序列化、不变量检查 | B / 4–6 | T06–T09 | **首个完整切片已完成**：[交付报告](../reports/p2/sir-import.md)；自有模型可脱离 SDK 构造和测试，错误图会在导入或 SIR 构造边界被拒绝 |
| T20 | 动态 A 级指令族 lowerer 和 effect summary | A+B / 8–12 | T19,T13 | **A 级首版及 widgets 高频扩展已完成**：[交付报告](../reports/p2/dynamic-a-lowering.md)；锁定目录 332 个 variant 中 215 个有 reviewed 规则、117 个保守回退；widgets 实际出现的 18,090 个操作全部归类，效果、operand 角色及正反例可验证 |
| T21 | 支配/后支配、SCC、自然循环、活跃性、边类型 | B / 5–7 | T19 | **核心事实层已完成**：[交付报告](../reports/p2/cfg-analysis.md)；菱形、无限循环、多入口不可约区、Phi 边活跃性和真实 fixture 已覆盖 |
| T22 | 表达式调度、临时值 materialization、受限简化 | B / 4–6 | T20,T21 | **保守调度层已完成**：[交付报告](../reports/p2/expression-scheduling.md)；操作次序逐项保留，getter/call/动态转换物化，同值 Phi 别名受验证器约束 |
| T23 | sequence/if/switch/loop、break/continue 与 CFG 降级 | B / 6–8 | T21,T22 | **结构事实层已完成**：[交付报告](../reports/p2/control-flow-structuring.md)；region tree 和全部 EdgeId transfer 可验证，不可约区与证据不足分支显式降级 |
| T24 | SSA 并行赋值、临界边、作用域与 AST builder | B / 4–6 | T23 | **语言无关 AST 计划已完成**：[交付报告](../reports/p2/ssa-ast-builder.md)；Phi 按 EdgeId 并行赋值，复制环与临界边可验证，生成 binding 采用最小安全结构 scope |
| T25 | JS target AST adapter、literal 编码、低级 writer、span 对齐 | E / 5–7 | T19,T24 | 语法检查通过；UTF-16 范围和来源精度可回查 |
| T26 | corpus runner：编译、原始运行、重编译、轨迹比较 | A+E / 5–7 | T04,T20,T25 | 区分工具链与反编译失败；负零/对象身份和事件顺序可比 |
| T27 | Result 契约、质量统计、引用与混合导出 | E / 3–5 | T16,T25 | **生产闭环完成**：[基础契约](../reports/p2/function-result-contract.md)、[全量来源映射](../reports/p2/full-production-source-mapping.md)；155,311 个逐函数结果、581 万生成范围、统一 SQLite 与工作台双向查询均已接入 |
| T28 | v0.1 验收、基础语料与真实包评审 | 全体 / 4–6 | T20–T27 | **两个真实应用完成纵向闭环**：[Raw Bytecode CFG](../reports/p2/raw-bytecode-cfg.md)覆盖 Wallet ABC12；[Huawei Browser ABC13](../reports/p2/browser-abc13-real-sample-review.md)覆盖 2 个 ABC、214,219 个函数和 9,976,632 条指令，并完成源码工程、FunctionResult、来源映射、搜索与 Xref；无源码 oracle 的语义等价仍不作过度声明 |

真实包没有源码 oracle 时只用于覆盖、可读性、实体完整性、性能和失败诊断，不能被计入语义等价通过集合。首轮可用自建 Stage 应用和官方可再构建样例，用户的商业 SDK 样本在拿到后单独建立 profile 验证。

P2 演示必须包含“成功”和“降级”两条路径：基础函数生成可编译 JS，并能定位原始指令；包含未知操作的函数保留 `.arkir` 与原因，批量任务继续完成。

## 6. P3：复杂动态语义分批开放

| ID | 实现内容 | 角色 / 人日 | 依赖 | 独立验收门槛 |
|---|---|---|---|---|
| T29 | throw-site、handler、catch-phi、单/嵌套 try/catch | A+B / 6–9 | T07,T21,T24 | 所有抛出点作用域正确；来源不足的区域降级 |
| T30 | CompletionRecord 与 finally、返回/跳转覆盖 | B / 7–10 | T29 | return/throw/break/continue 的清理顺序与覆盖行为一致 |
| T31 | 环境父链、cell/逃逸、分支与循环捕获 | A+B / 8–12 | T20,T24 | 共享可变捕获和每次迭代新 cell 均正确；未知环境不合并 |
| T32 | 模块 binding、实时绑定、初始化关系和包上下文 | A+E / 5–8 | T12,T19,T31 | 多 HAP/HSP、循环/缺失依赖均真实展示 |
| T33 | class/构造/原型/super、对象与数组复杂语义 | A+B / 6–10 | T20,T31 | **类继承纵向切片已完成**：[实现报告](../reports/p2/class-hierarchy-and-source-boundary.md)；父类证据已贯通恢复上下文、源码树、可读 `extends`、SQLite Xref 与工作台。字段初始化、副作用顺序和私有字段仍按本项原门槛继续实现 |
| T34 | 有界调用目标分析、交叉引用和模块摘要缓存 | B+E / 4–6 | T31–T33 | **持久化与 Raw 精确引用已完成**：[索引报告](../reports/p1/sqlite-global-index.md)；间接调用候选推导和跨函数摘要仍待语义分析接入，虚调用不得伪造唯一目标 |
| T35 | async/generator 状态机最小规则与反例 | A+B / 10–15 | T29–T33 | 正常、拒绝、throw/return/close 与事件顺序；仅通过的模式开放 |
| T36 | 第二个动态编译配置/profile 的兼容性接入 | A / 5–8 | T28,T29 | **三纪元精确 profile 已完成**：[版本报告](../reports/p1/profile-registry-and-doctor.md)、[ABC13 浏览器真实样本](../reports/p2/browser-abc13-real-sample-review.md)；ABC12、ABC13 与 ABC24 使用独立 buildId、兼容证据和能力矩阵，共享同一锁定 ISA 源的事实被显式声明；未知纪元仍拒绝回退 |
| T37 | 复杂语义回归和规则开关复查 | 全体 / 4–6 | T29–T36 | 关闭高级规则能回到准确低层结果；无已知 verified 回归 |

T35 风险最高，可进一步拆 `async-minimal`、`generator-minimal`、`iterator-close`。若稳定版前不能完成，支持表明确移出对应模式，并保留反汇编/IR 能力，不能降低必要 fixture 门槛。

## 7. P5a：桌面工作台并行建设

| ID | 实现内容 | 角色 / 人日 | 依赖 | 验收 |
|---|---|---|---|---|
| T38 | Electron Main/Preload/Utility、白名单 API、打包骨架 | F / 4–6 | T08,T14 | **首个完整切片已完成**：[Electron macOS 外壳报告](../reports/p2/electron-macos-shell.md)；Renderer 无 Node 能力，Main/Preload/Utility 分层、项目与文件原生选择、最近项目、退出清理和 arm64 `.app` 均已实现；打包后小型 ABC 10/10 阶段通过 |
| T39 | 项目树、导入、任务进度和函数摘要 | F / 4–6 | T12,T15,T38 | **工作台首版完成**：[任务控制报告](../reports/p2/workbench-task-control.md)；正式项目支持系统文件选择导入、10 阶段持久进度、真实 worker 取消、继续/重试和结果刷新。尚缺单个大工作项内部的事件流进度 |
| T40 | Monaco 三视图、SourceAst→PC 双向定位 | F / 6–8 | T25,T27,T39 | **首版双向交互完成**：[全量来源映射](../reports/p2/full-production-source-mapping.md)；底层生成源码与字节码已支持多范围选择、高亮、结果切换、精度显示和跨视图状态；Monaco 替换与可读化派生 span 仍待后续 |
| T41 | CFG/局部调用图、区域折叠、后台布局 | F / 4–6 | T21,T34,T40 | **首版完成**：[局部调用图](../reports/p2/local-call-graph.md)、[CFG 区域折叠](../reports/p2/cfg-region-folding.md)；调用事实支持双向有界展开、循环去重、调用点聚合和三态可信度，CFG 支持强连通/可达性/顺序链区域、非语义大图分组、逐区展开和 Web Worker 布局 |
| T42 | 搜索、引用、诊断和历史 run | F / 4–6 | T16,T27,T34 | **首版完成**：[查询报告](../reports/p2/project-query-api.md)；服务与工作台已支持全局实体/字符串搜索、函数详情、入向/出向引用、三态筛选、诊断筛选、当前/历史批次、流水线失败和源码跳转；调用图属于 T41，诊断/历史 CLI 子命令仍可按需要补充 |
| T43 | 语义重命名、注释、撤销和打印 overlay | F+E / 4–6 | T25,T40 | **实体级首版完成**：[overlay 报告](../reports/p2/annotation-overlay.md)；名称/批注独立持久化，支持合法性与作用域冲突校验、清除、撤销、查询/Xref/目录树/可读源码和导出；按实体身份变换，不改原件、不替换字符串。局部变量 SymbolId 重命名仍待后续 |
| T44 | 导出界面和 CLI/GUI 一致性端到端测试 | F+E / 3–5 | T27,T40–T43 | **首版完成**：[导出报告](../reports/p2/project-export-and-verify.md)；CLI/工作台复用同一原子 ExportService，支持 `source`/`mixed`/`analysis`、导出前空间预估、稳定分析快照与逐文件复验；导出锁定 overlay revision，并携带 `annotations.json` |

F 可先用 T08 录制数据开发 T38/T39，但 T40–T44 验收必须连接真实应用服务和原生后端。

## 8. P4：独立高级能力

### 8.1 ArkUI

| ID | 工作 | 估算 | 完成条件 |
|---|---|---|---|
| T45 | 锁定 transform 与样例宿主，收集基础组件编译对 | 4–6 人日 | 源、transform 后内容、ABC、配置和 UI 行为记录完整 |
| T46 | 一个 Component/State/Build 规则组、负例和展开视图切换 | 8–12 人日 | 角色关系全匹配；相似业务代码不会被误识别 |
| T47 | 受限 ArkTS writer、匹配前端检查、状态更新验收 | 6–10 人日 | 高级输出合法且框架宿主用例通过；没有宿主则仅实验性展示 |

第一批约 4–6 周、1–2 名相关开发者，实际取决于宿主和工具链可用性。复杂组件、自定义装饰器、不同状态管理模式另拆任务，不将“一条规则成功”扩大为“支持 ArkUI”。

### 8.2 静态 ArkTS

| ID | 工作 | 估算 | 完成条件 |
|---|---|---|---|
| T48 | 静态链路构建、识别、原始读取和图能力实验 | 5–10 人日 | 独立 P0 报告，验证实际公开接口与缺口 |
| T49 | 静态类型/宽度/转换/装箱/分派语义最小集合 | P0 后估算 | 完整静态 fixture 与行为验证；不共享动态数值 handler 的默认语义 |
| T50 | 静态受限源码输出和能力表 | 依赖 T49 范围 | 对应前端/运行时验收；不依赖动态测试通过作为结论 |

T49/T50 不能在没有 T48 的情况下作可信排期。可读原始信息与源码恢复分别发布。

## 9. P5b：稳定性与发行

| ID | 实现内容 | 角色 / 人日 | 依赖 | 发布门槛 |
|---|---|---|---|---|
| T51 | 后端包 manifest、依赖收集、hash、自测和离线安装 | A+E / 4–6 | T36 | 干净机器无需源码树可加载；错误包不能安装 |
| T52 | SQLite/项目迁移、锁、备份、崩溃恢复回归 | E / 3–5 | T37,T44 | 原件/注释不丢；无法迁移明确停止；无半结果 |
| T53 | 大样本基线、RSS、取消/超时和图切片调优 | A+B+F / 5–8 | T37,T44 | 系统设计 17 节目标实测；偏离者说明并修订支持额度 |
| T54 | 原生 fuzz/sanitizer、损坏语料和回归固化 | A / 4–6 | T13,T19 | 声明范围的自有适配无已知崩溃；发现缺陷有最小样本 |
| T55 | 桌面安装包、Node/Electron ABI、签名与卸载 | F+E / 4–7 | T44,T51 | 实际发行 OS 上安装/打开/导出/退出/升级通过 |
| T56 | README、支持矩阵、已知限制、发布检查和版本冻结 | 全体 / 3–5 | T51–T55 | 能力逐项对应报告；没有“最新鸿蒙全兼容”式声明 |

Windows 构建及实际运行若未验证，发行表直接列为未发布。不能因为 Electron 支持 Windows 就默认后端也支持。

## 10. 每个开发任务的统一完成定义

一个任务只有同时满足以下条件才可关闭：

1. 代码在指定模块，依赖方向正确，新增协议/模型有版本规则。
2. 针对它解决的风险有具体 fixture；语义类任务必须有副作用/异常反例，不能仅快照。
3. 成功、未支持、取消/失败路径的结果契约明确；不静默丢对象。
4. 对应检查通过；结果与工具链 hash 写入报告。
5. 新能力更新 `capabilities` 与支持矩阵；仍实验性的能力不写 verified。
6. 影响已有项目或缓存时有迁移/失效策略，用户注释不被覆盖。

UI 文案或纯布局调整只做适当交互/视觉检查，不为低影响改动写镜像测试。原生语义、协议边界、取消恢复和持久化必须有针对性测试。

## 11. 第一批应建立的 issue

可以直接按此顺序启动，无需先做完整 UI 或所有目录空壳：

1. **T01 工程基线**：最小 pnpm/CMake、CLI hello、原生 hello、CI 和目录约束。
2. **T02/T03 动态后端基线**：可复现工具链与最小 SDK，不以本机环境作为隐含依赖。
3. **T04 特征语料**：十二类小程序先运行，形成后端可行性的客观输入。
4. **T05/T06 raw 与 graph snapshot**：不做源码美化，先把信息和缺口读清楚。
5. **T07 来源映射实验**：以具体实体和 PC 证据决定可恢复深度。
6. **T08 进程与协议实验**：精确值、半帧、释放、崩溃和取消。
7. **T09 P0 决策**：固定支持集合、风险和 P1/P2 实际工期。

开始 P1 之前应能把一个 ABC 的 **原始函数、图函数、代码位置、能力缺口、运行环境** 摆在同一份报告里。做不到这一点时，不应进入大量高级恢复规则开发。

## 12. 发布候选的实际验收演示

使用已锁定的公开/自建样本，按下列顺序演示并留存报告：

1. 在干净机器安装应用和后端，`doctor` 通过；不依赖开发目录。
2. 导入多 HAP/HSP 的 APP，核对条目和函数清单、缺失外部依赖。
3. 从字符串或系统模块引用定位函数，在源码、IR、反汇编间双向定位。
4. 对 getter/receiver/phi/闭包/finally 代表 fixture 展示原始与重建轨迹一致。
5. 打开未知 opcode、未支持异步和损坏输入，证明诊断/低级结果可用。
6. 在批量分析中取消并终止 worker，重开项目，证明已完成函数和标注保留。
7. 重命名一个被多个函数引用的符号，验证作用域、引用和导出一致。
8. 切换另一个 verified profile，显示历史 run 与新结果分别保存。
9. CLI 与桌面用相同配置导出，核对稳定内容 hash 和质量分布。
10. 展示性能报告、支持矩阵和已知缺口，所有数字都能找到对应输入和工具链记录。

若某项不属于该发行版范围，应在发行前从能力声明和演示适用表明确排除；属于范围但失败的项目必须修复或推迟发行，不能以“基本可用”替代验收。
