# ArkReverse 鸿蒙应用逆向工具：系统设计与开发规格

文档版本：0.4 · 初版日期：2026-09-10 · 修订：2026-11-02 · 软件版本：0.1.0 预览版

### 0.1 实现基线补充（2026-11-02）

按需无头核心、轻量 SQLite 基线、源码单元缓存、流式导出、CLI 与 stdio MCP 已实现；Electron 通过 Utility 适配相同服务。桌面渲染层当前采用原生 JavaScript/CSS，Monaco/React 仍属于设计选项，不代表已经接入。

打包后必须先配置 analysis-runtime 的绝对路径，再载入依赖该路径的分析模块；内部模块从入口依赖递归收集，启动时校验 profile 组件。顶部打开新 HAP 按输入来源选择独立工作区，同名异来源不复用；任务面板的直接导入仍作用于当前工作区。

最终代码缓存保存核心生成 JS 与紧凑元数据。桌面可读代码为派生展示，不能套用底层源码的精确字符偏移；CLI/MCP 与导出尚待统一可读视图。旧结果移到废纸篓只移走对应 analyses 目录，共享对象和索引的回收尚未实现；按需工作区删除覆盖整个工作区。64 单元线程回收优化暂不采用，冻结值为 256。

当前能力、发行限制和下一步以仓库根 DEVELOPMENT.md、CHANGELOG.md 为准。原始目标规格与旧全量流水线验收保留为历史记录，不可直接作为新默认流程已全部验收的依据。

基础材料：[初步调研](design/arkts-decompiler-design.zh-CN.md)。配套执行文档：[实施计划与验收任务](arkreverse-implementation-plan.zh-CN.md)。本轮执行边界由 [ADR-0004：无头核心、MCP 与按需/流式分析模式](adr/0004-headless-mcp-and-analysis-modes.md) 固定。

本设计初版编写时仓库尚无实现；截至 2026-10-30，桌面端、CLI、全应用反编译、来源映射、索引和两个真实样本闭环已经存在，轻量源码目录、ABC 随机读取和 `BaselineIndexer v2` 也已通过 Huawei Browser 全量验证。本文仍同时包含目标规格和待迁移设计，具体完成状态以配套实施计划为准。上游事实附一手资料链接；没有链接的架构、算法组织、阈值和排期是本项目的设计决定。上游 `master` 用于核实方向，开发必须另行锁定提交和工具链，不能作为兼容版本承诺。

阅读导航：[范围](#1-设计结论与交付范围) · [选型](#3-技术选型与版本管理) · [架构图](#4-总体框架视图) · [组件](#5-组件职责接口与边界) · [数据模型](#8-数据模型稳定身份与来源关系) · [反编译内核](#9-反编译内核从图到源码的具体实现) · [IPC](#11-应用服务-apiipc-与任务调度) · [代码结构](#15-代码文件结构设计) · [验收](#16-正确性测试与验收体系)。

## 1. 设计结论与交付范围

### 1.1 产品定位

构建一个本地运行、无头核心优先的鸿蒙应用静态分析与反编译平台，产品名 **ArkReverse**，命令名 `arkreverse`，内部包名前缀 `@arkreverse/`。Electron 工作台、CLI 和 MCP Server 是同一核心服务的三个正式入口；MCP 不是桌面端自动化，也不依赖桌面进程存在。

用户可以导入 ABC、HAP、APP 和 HSP，查看包结构、模块、函数、字符串、调用关系、原始反汇编、控制流图以及恢复后的源码；对名称和分析结果做批注；导出可追溯的源码与报告。

核心使用闭环是：

1. 导入应用，看到输入身份、模块清单和实际匹配的后端。
2. 从入口、字符串、系统 API 引用或函数名进入分析。
3. 阅读恢复代码，同时能回到原始指令、异常区域和数据流证据。
4. 遇到未支持语义，继续阅读低级表示并看到具体原因。
5. 保存重命名、注释和浏览状态，下次打开接续分析。
6. 用 CLI 对相同输入流式批量处理，得到与桌面端一致的最终源码。
7. 通过无头 MCP 按函数、文件和引用查询，供 AI 在不加载完整项目的前提下读取和继续分析。

默认产品行为分为三种执行模式：

| 模式 | 主要入口 | 主行为 | 默认长期保存 |
|---|---|---|---|
| `interactive` | 桌面、MCP、CLI 单函数/单文件 | 建立全局轻量目录与引用索引；源码、Panda 指令和图按需生成 | 最终 JS、紧凑来源映射、引用摘要和诊断 |
| `batch-export` | CLI/MCP 全量导出 | 依赖感知分批，生成一个源码单元就提交并释放中间工作集 | 最终源码、manifest、质量报告和可选紧凑索引 |
| `debug` | 开发诊断 | 允许选择性保留 Raw/CFG/SIR/pass 证据 | 受预算和期限约束的中间产物 |

### 1.2 首期和后续版本

| 版本 | 明确交付 | 明确边界 |
|---|---|---|
| P0 原型 | 一个锁定动态工具链的读取、枚举、建图、来源映射和行为验证实验 | 验证技术可行性，不能当作通用工具发布 |
| v0.1 分析预览版 | 单一动态 profile；包导入；所有已枚举实体的状态；反汇编；基础 CFG；基础语义反编译；CLI | 面向开发者；复杂异常、闭包、异步允许低级降级 |
| v0.2 桌面测试版 | 三视图联动、搜索、交叉引用、注释、取消恢复；扩大异常、闭包和模块覆盖 | 保留支持矩阵；异步等能力按测试组逐项开放 |
| v0.3 无头架构版 | 轻量基线、按需源码/Panda/图、流式导出、独立 stdio MCP、CLI/桌面迁移 | 仅本地 MCP；旧全量流水线保留为 debug/兼容 |
| v1.0 稳定版 | 至少两个明确验证的动态编译配置、可复现后端包、稳定项目格式、桌面/CLI/MCP 一致性、回归与性能门槛 | 不承诺所有 HarmonyOS 版本、任意混淆、完整原始源码或源码可直接安装 |
| 独立扩展线 | ArkUI 高级语法、静态 ArkTS 源码恢复、资源索引解码、原生工具桥接 | 每条扩展有自己的后端能力表、样本和验收，不借用动态后端通过率 |

默认优先动态 ArkTS/JavaScript ABC。JS 和动态 ArkTS 的输出语法选择按已恢复能力决定，不把所有输出统一改成 `.ets`。静态输入尽早识别并保留原始内容；只有匹配解析器实测通过后才展示其反汇编。

### 1.3 第一阶段不实现的功能

- 设备调试、Hook、注入、内存抓取、解密或脱壳。
- 修改 ABC、重新签名、重打包、自动生成可安装应用。
- `.so`、AOT `.an` 等机器码的独立反编译器。
- 恢复已删除的注释、绝对可靠的原始变量名、所有源类型和源码目录。
- 云端分析服务、多人协同和第三方插件执行平台。
- 依赖大模型猜测程序语义的主反编译流程。

这些功能不进入首期依赖链。资源和原生文件仍有包内位置、哈希、大小、格式识别及可识别引用，便于后续接入。

## 2. 对初步调研的落实与修订

| 初步调研方向 | 本设计的具体落实 |
|---|---|
| 优先 AbcKit | 使用其公开 C API 的版本适配层；P0 实测决定可支持能力；官方对象只存在于原生工作进程 |
| 保留 RawArtifact | 原始字节不可变保存；原始实体身份与分析运行身份分离；原始读取和图分析使用不同进程实例 |
| C++ + TypeScript | C++17 自有分析内核；TypeScript 应用服务与打印器；Electron + React 桌面端；Node CLI |
| 图留在原生进程 | 完整 SIR 在函数分析期间常驻原生内存；跨进程传最终 AST、摘要和分页图切片 |
| 版本化协议 | JSON Schema 单一契约源；4 字节长度帧；明确大整数、浮点位模式、UTF-16 字符串和错误编码 |
| 可解释的降级 | 任务状态、解码、语义、结构、可输出语法、验证六个维度分别记录；低级表示有独立文件格式 |
| ArkUI 模式化恢复 | 规则匹配器编译在 C++ 内核；profile 仅启用已编译规则和锁定夹具，不运行下载来的脚本 |
| 可执行回归 | 从自有源程序编译到 ABC，再反编译、重编译和比较运行轨迹；不自动执行用户导入的应用 |

两个应提前解决的风险：

1. **AbcKit 图不等于原始指令流。** 官方实现说明包含重新发射、建图和清理步骤，且静态支持被标记为实验性，因此原始 PC、图节点和源语句必须分别建模，不能凭节点序号关联。[AbcKit 实现说明](https://github.com/openharmony/arkcompiler_runtime_core/blob/master/libabckit/doc/implementation_description.md)
2. **官方库可以构建，不等于已经形成可分发 SDK。** 上游给出 Linux、Windows 交叉构建和 macOS 构建入口；本项目必须验证最小依赖集合、宿主架构和干净机器加载，才能确定发行平台。[AbcKit 构建入口](https://raw.githubusercontent.com/openharmony/arkcompiler_runtime_core/master/libabckit/README.md)

## 3. 技术选型与版本管理

### 3.1 技术栈

| 层次 | 决定 | 使用范围与原因 | 约束 |
|---|---|---|---|
| 原生业务代码 | C++17 | 贴近官方库，RAII 管理图和文件；标准库完成常规容器和算法 | 上游用其锁定编译器/标准构建；通过适配 SDK 隔离，不能强行降级上游标准 |
| ABC 原始读取 | 同一 profile 的 `libpandafile` 与 ISA 解码组件 | 获取原始偏移、代码、异常表、字面量和元数据 | 不将反汇编文本作为内部主协议 |
| 图导入 | AbcKit 公开 C API | 枚举语义实体、导入 CFG/SSA | 适配函数名、错误处理和生命周期按锁定头文件编译验证 |
| 结构分析 | 自有紧凑图模型与专用算法 | 支配、后支配、SCC、循环、区域、异常及 SSA 消除 | MVP 不引入 LLVM，也不为少量遍历引入 Boost 全家桶 |
| 容器解析 | libarchive，独立 `arkr-archive` | 流式读取 ZIP 类容器、枚举和按条目提取 | 只启用需要的格式；路径、体积和嵌套策略由项目负责 |
| 原生 JSON | nlohmann/json | 实现协议和固定结果序列化 | 统一 tagged value，不让浮点/大整数走隐式转换 |
| 开发及 CLI 运行时 | Node.js 24 LTS | 调度、文件管理、打印、索引和 CLI | 锁补丁版本；桌面使用 Electron 自带 Node，分别做兼容测试 |
| MCP Server | 官方 TypeScript Server SDK，首版 stdio | 无头 AI 工具与资源入口；复用 ApplicationService | 固定 SDK/协议版本；stdout 仅协议，日志走 stderr；远程 HTTP 后置 |
| TS 工程 | TypeScript strict + pnpm workspace | CLI、服务、协议、打印器、桌面共仓 | P0 锁定 pnpm/TS 精确版本，不写浮动 `latest` |
| 协议定义 | JSON Schema 2020-12 + Ajv 8 | Schema 为事实源，生成 TS 类型，C++ 解码器实施同样约束 | C++ 由共享正反例做契约测试；不同时手写第二份 Schema |
| JS/TS AST 与打印 | 锁定版本的 TypeScript Compiler API | 自有 AST 转目标 AST 后打印，再解析验证与建立生成位置映射 | 使用公开 factory/printer/parser；不执行会改变结构的 transform |
| ArkTS 打印 | 自有受限 ArkTS writer | 明确节点集合、优先级和语法版本 | 用匹配官方前端检查；P0 不承诺复用其内部 printer API |
| 持久化 | SQLite + FTS5，`better-sqlite3` | 单项目索引、查询、注释和任务状态；大产物单独存文件 | 只在应用服务持有写连接；Electron 和 CLI 分别构建 native addon |
| 桌面 | Electron + React + Vite | 本地文件、后台进程和复杂代码阅读界面统一在 TS 生态 | 隔离 renderer；打包后无需用户另装 Node |
| 源码视图 | Monaco Editor | 源码、反汇编、IR 文本与定位 | 虚拟文档只读；重命名和注释通过语义操作提交 |
| 图视图 | Cytoscape.js + dagre 布局适配 | 按函数/区域显示 CFG 与局部调用图 | 布局在 Web Worker；节点上限与聚合由工作台控制 |
| 测试 | CTest + GoogleTest；Vitest；Playwright | 原生算法、TS 协议/服务、桌面关键工作流 | fixture 驱动；不把快照相同当语义正确 |
| 健壮性 | ASan/UBSan + libFuzzer | 自有协议、解析适配、模型导入、printer 边界 | 适合的平台构建 sanitizer 版本，正常发行不启用 |
| 构建发布 | 上游 GN/Ninja + 自有 CMake/Ninja；Electron Forge | 官方依赖沿其构建链，自有业务独立组织，桌面统一打包 | 后端作为独立包；不让 CMake 接管整个 OpenHarmony 源码树 |

Node 官方当前将 24 列为 LTS，可作为新项目 CLI 基线。[Node 发布表](https://nodejs.org/en/about/previous-releases)。libarchive 提供存档读写能力，具体容器分类和额度是本文设计。[libarchive](https://libarchive.org/)。首版 JS adapter 复用工程已锁定的 TypeScript Compiler API，减少一组并行 AST 依赖；它只负责目标 AST、打印和语法解析，不替本项目解决 ArkTS 扩展语法和字节码来源关联。

SQLite 的 WAL 可以让读写并行，但仍只有一个 writer，因此使用项目级唯一写入服务。[SQLite WAL](https://www.sqlite.org/wal.html)。FTS5 用于文本检索，不替代实体主键和精确字节搜索。[FTS5](https://sqlite.org/fts5.html)。Monaco 和 Cytoscape 分别负责文本及图显示。[Monaco](https://microsoft.github.io/monaco-editor/)、[Cytoscape.js](https://js.cytoscape.org/)

Ajv 使用支持 draft 2020-12 的专用入口，所有 Schema 统一 draft，不混用默认实例的不同草案。[Ajv Schema 支持](https://ajv.js.org/json-schema.html)。原生 JSON 库负责序列化容器和基本值，精确目标语言值仍执行本文的显式编码契约。[nlohmann/json](https://json.nlohmann.me/)

### 3.2 版本锁定的实际交付

不在尚未构建时编造 AbcKit 提交号或宣称兼容某个商业 SDK。P0 必须生成：

- `toolchains/manifest.lock.xml`：`repo` 工程涉及的所有仓库修订，固定到提交。
- `toolchains/dependencies.lock.json`：编译器、链接器、sysroot、构建参数、下载 URL、哈希及许可证清单。
- `profiles/<profile-id>/profile.json`：目标格式、能力、规则集和实测证据。
- `profiles/<profile-id>/isa.lock.json`：ISA 输入文件哈希与生成器版本。
- `pnpm-lock.yaml`、根 `package.json#packageManager`、Node 版本文件：TS 工具链。
- `native/dependencies.lock.cmake`：独立依赖版本、源码哈希和构建选项。
- `reports/p0/compatibility.json`：每个样本、宿主与能力的实测结果。

初始 profile 的暂用名字为 `dynamic-baseline`，不是 SDK 身份。P0 完成后重命名为包含真实修订短号的 ID。发布校验禁止 `unresolved`、空提交和浮动分支进入后端包。

### 3.3 平台路线

当前 MVP 只在 macOS arm64 构建与验收，使用本机原生 GN/Ninja 与 CMake 工具链，不引入 Docker。Linux x86_64 和 Windows x86_64 均移到后续发布适配阶段，分别验证构建、进程退出、路径、动态库加载和打包后，才能加入支持表。

上述是开发顺序，OS 最低版本和 Linux glibc 基线在 P0/P5 的干净机器测试中锁定。上游支持入口不能直接替代该测试。

## 4. 总体框架视图

### 4.1 逻辑架构

```mermaid
flowchart TB
    UI["Electron 工作台"] --> SERVICE["无头 Application Service"]
    CLI["CLI"] --> SERVICE
    MCP["MCP Server"] --> SERVICE
    INPUT["ABC / HAP / APP / HSP"] --> INGEST["导入与内容寻址存储"]
    SERVICE --> INGEST
    INGEST --> BASELINE["轻量基线扫描：目录、实体、继承、引用、字符串"]
    BASELINE --> INDEX["紧凑全局索引"]
    SERVICE --> SESSION["Decompiler Session Service"]
    SESSION --> RAW["Raw 随机读取 / Panda 按需反汇编"]
    SESSION --> PIPE["函数/源码单元临时流水线"]
    RAW --> PIPE
    PIPE --> FINAL["最终 JS + 紧凑来源元数据 + 诊断"]
    FINAL --> CACHE["最终代码磁盘缓存 + 小型内存 LRU"]
    CACHE --> SERVICE
    INDEX --> SERVICE
    SERVICE --> BATCH["流式全量导出协调器"]
    BATCH --> SESSION
    BATCH --> EXPORT["源码目录、manifest、质量报告"]
    PIPE -. debug only .-> DEBUG["选定 Raw/CFG/SIR/pass 证据"]
```

### 4.2 实际进程架构

```mermaid
flowchart LR
    subgraph Desktop["桌面模式"]
        R["Renderer：React / Monaco / Cytoscape"]
        P["Preload：白名单 bridge"]
        M["Electron Main：窗口、文件对话框、生命周期"]
        H["Utility Process：无头服务 composition root"]
        R --> P --> M --> H
    end
    C["Node CLI composition root"] --> S["Application + Decompiler Service"]
    MCP["MCP stdio composition root"] --> S
    H --> S
    S --> W["Worker Supervisor"]
    W --> A["arkr-archive：容器解析"]
    W --> B["arkr-backend：会话、Raw 随机读取"]
    W --> G1["arkr-backend：按需分析实例 1"]
    W --> G2["arkr-backend：按需分析实例 2"]
    S --> DB["SQLite 轻量索引 / 最终代码缓存 / 对象存储"]
```

图中的桌面、CLI 与 MCP 是替代入口，composition root 不共享进程，但依赖相同服务接口。**同一项目同一时刻只有一个写入服务**；其他入口只能显式只读打开，或连接未来的同一个本地服务实例，不能各自竞争写库。

桌面 Main 只转发经过验证的操作，不承担数据库、打印或分析。应用服务放到 Utility Process，原生 backend 使用普通可执行程序子进程，避免把不稳定的 ABC 解析库加载到 Electron 进程。Electron 官方提供 Main、Renderer、Preload 和 Utility Process 模型，可支撑该部署划分。[Electron 进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model)

### 4.3 进程、线程和生命周期

- 一个后端进程只加载一个 profile 对应的原生依赖集合，不混装不同 AbcKit 动态库。
- 每个后端进程同一时间只拥有一个 ABC 文件会话；不同 ABC 之间先完整释放再切换。
- 官方 API 操作全在一个执行线程串行调用；I/O 线程只收发、校验帧并设置取消标志，不读取官方对象。
- 一个文件可交给多个 analysis 实例分别打开；代价是重复元数据内存，因此默认两个分析实例，内存不足自动降为一个。
- `raw` 与 `analysis` 是同一版本程序的独立实例。分析崩溃不会丢掉已完成的原始索引。
- 自有函数 SIR 建好后释放官方图；上下文不足的数据必须在释放前复制。文件对象在其所有图都释放后才关闭。
- 不强行中断正在执行的官方调用。协作取消失败后终止整个进程，作废该进程的 session 和全部未完成句柄。
- 源码生成、分析和语法检查默认不执行被分析程序；行为运行只在测试 runner 的受控夹具流程中启用。

### 4.4 两种正常执行路径

交互式查询不会启动全应用 10 阶段流水线：

```text
open/import → baseline catalog + usage index → UI/MCP 可查询
get_source(file/class/function) → cache lookup → transient decompile → final cache → return
get_disassembly(function) → direct ABC read/decode → page result → release
get_graph(function) → transient graph/SIR → bounded slice → release
```

全量导出是独立的显式任务：

```text
enumerate source units → dependency-aware batches → parallel decompile
→ write final source atomically → release unit workset → update checkpoint
→ finalize manifest/report
```

两条路径共享缓存键、结果契约和反编译核心。批量模式不得通过反复调用桌面 HTTP 页面实现，交互模式也不得为了“项目完整”而隐式触发全量源码生成。

## 5. 组件职责、接口与边界

所有下述接口名称是本项目拟定义的接口，不是对官方 API 名称的保证。

| ID / 组件 | 输入 → 输出 | 详细职责 | 不承担的职责 | 关键失败与处理 |
|---|---|---|---|---|
| C01 `ProjectService` | 项目目录、用户操作 → 项目会话 | 创建/打开、schema 迁移、独占锁、关闭、恢复任务、设置和批注事务 | 不解析 ABC，不认识 opcode | 锁冲突明确退出；迁移先备份，不原地覆盖输入 |
| C02 `ArtifactStore` | 输入文件流 → ArtifactRef | 流式 SHA-256、不可变对象、临时文件原子提交、读取额度和导出复制 | 不把文件路径当身份；不自动上传 | 写入失败清理临时对象；哈希不匹配不提交 |
| C03 `ArchiveImporter` | 容器对象 → Entry 清单与条目对象 | `arkr-archive` 调用、分页枚举、嵌套额度、条目按需提取、原始路径保存 | 不将包中路径直接写到宿主路径 | 损坏/超限条目独立诊断；保留可读清单 |
| C04 `PackageModelBuilder` | 条目、清单内容 → PackageGraph | Stage 元数据、包/模块关系、ABC 候选、资源/原生清单、缺失 HSP 标记 | 不因扩展名假设字节码目标；不解码全部资源格式 | 配置未知保留原文；多同名模块显示冲突 |
| C05 `ProfileResolver` | 文件头、用户提示、已装后端 → ProbeDecision | 兼容候选、受限探测、证据分类、能力协商、显式覆盖 | 不根据 API level 猜 ISA；不因一个 probe 成功承诺完整支持 | 歧义保留候选；默认降级原始视图，允许用户指定候选重试 |
| C06 `WorkerSupervisor` | JobSpec → 进度与结果片段 | 进程启动、握手、队列、亲和调度、超时、取消、RSS 监控、崩溃重启 | 不解释图语义；不替后端修正结果 | 当前任务失败落盘；其余排队任务继续 |
| C07 `RawBackend` | 原始 ABC → RawArtifact / RawFunction | 文件结构检查、实体枚举、代码/异常/调试表读取、指令长度和操作数解码 | 不复原高级语法；不使用 AbcKit 重发射内容替代原件 | 未知指令长度停止本代码段；保留剩余字节及解码边界 |
| C08 `AbcKitAdapter` | 文件与 FunctionKey → ImportedGraph | 官方元数据枚举、函数匹配、建图、图信息复制、错误和生命周期包装 | 不泄漏指针到其他进程；不调用写回接口 | 按函数记录建图失败；未知对应关系不绑定到相似名字 |
| C09 `OriginMapper` | 原始实体、导入映射 → OriginGraph | 实体对齐、节点来源集合、精度传播、变换记录、反向索引 | 不把行号等同 PC；不按指令数量猜对应 | 精度下降显式可见；无法对齐时仅函数或未知来源 |
| C10 `SemanticLowerer` | ImportedGraph + profile → SIR | 动态/静态语义映射、隐式操作数、调用约定、效果、handler、环境及模块槽位 | 不提前把动态操作泛化成普通数学运算 | OpaqueOp 保留完整已知输入输出和原始操作；构造屏障 |
| C11 `AnalysisManager` | SIR → AnalysisFacts | 定义使用、支配、SCC、循环、活跃性、环境、保守类型、别名和引用候选 | 不修改持久化输入；不跨版本共享不兼容事实 | 有界固定点；不收敛时扩大到 unknown，生成诊断 |
| C12 `RecoveryPipeline` | SIR / Facts → RegionTree / SourceAst | 条件与循环、phi 处理、异常、闭包、模块、异步及 ArkUI 规则 | 不为了好看丢指令、删未知副作用或伪造类型 | 规则不满足则回滚当前候选，保留前一层结果 |
| C13 `PrinterService` | SourceAst / AnalysisDoc → PrintedArtifact | JS/TS 转 Babel；受限 ArkTS；低级 IR/CFG 文本；解析回查、生成范围索引 | 不在打印时重新推导语义；不使用原始名字做不转义代码拼接 | AST 不可表示则输出 `.arkir`；打印/检查失败留诊断 |
| C14 `IndexService` | 批次原始数据和函数结果 → SQLite 索引 | 函数/字符串/引用/诊断、分页搜索、正反来源定位、项目聚合状态 | 不长期保存全部原生图指针；不将候选调用显示为确切调用 | 每函数/批次事务；孤儿对象由维护任务回收 |
| C15 `AnnotationService` | EntityKey、显示名/注释 → overlay | 名称合法性、作用域冲突、注释历史、生成视图 overlay revision | 不改输入字节码；不将用户标注变成编译器已知信息 | 原始实体变化时标记待重新关联，不自动迁移 |
| C16 `ExportService` | 已提交结果快照 → 导出目录 | manifest、源码、IR、反汇编、来源图、摘要和用户批注，路径防碰撞 | 不声称导出目录就是完整 DevEco 工程 | 临时目录完成后提交；冲突默认不覆盖 |
| C17 `Workbench` | 查询结果 → 交互视图 | 导入流程、树、搜索、三视图、调用图、问题列表、标注和状态 | 不直接读写磁盘、不 spawn、不访问 SQLite | 功能按能力启用，失败区域可切换低级视图 |
| C18 `CorpusRunner` | fixture + toolchain lock → Verdict | 编译、重编译、运行轨迹、差分、最小化回归、性能基准 | 不默认运行用户任意输入；不把 Node 结果替代 Ark | 编译/宿主/外部依赖/反编译错误分别归因 |
| C19 `BaselineIndexer` | ABC 元数据/指令引用 → CompactCatalog | 单次轻量扫描实体、目录、继承、字符串和静态引用；分配整数 ID；提交完整基线 revision | 不构建全应用 CFG/SIR，不生成全应用源码，不保存完整反汇编文本 | 默认每 128 个函数原子提交检查点；中断从最近批次恢复；基线未完成时明确分母状态 |
| C20 `DecompilerSessionService` | SourceUnit/Function 请求 → 最终源码或有界低层视图 | 会话复用、随机读取、最终缓存查询、临时流水线、Panda/CFG 按需生成、工作集释放 | 不拥有 UI/MCP 协议，不把临时对象暴露为持久身份 | worker 崩溃隔离当前单元；提交前失败不污染最终缓存 |
| C21 `BatchExportCoordinator` | 导出规范 → 目录/manifest/质量报告 | 依赖感知分批、有限并发、原子逐单元写入、检查点、取消和恢复 | 不保存 Raw/CFG/SIR，不把项目缓存目录直接当导出目录 | 已提交源码单元可复用；恢复时校验输入和缓存键 |
| C22 `McpServer` | MCP tools/resources → Application API | stdio 生命周期、参数 schema、分页、资源 URI、任务取消、错误映射和只读/写入能力声明 | 不解析 ABC、不访问 SQLite 表、不复制反编译规则、不依赖 Electron | 客户端断开取消在途请求；stdout 污染视为协议错误；任意路径受项目授权边界限制 |

依赖方向固定为：`Desktop/CLI/MCP → Application Service → DecompilerSession/Ports`；原生为 `worker → backend adapters / core pipeline`，`core pipeline → model`。`model` 不依赖 AbcKit、SQLite、Electron、MCP SDK 或 Babel；`printer` 不依赖原生库。MCP 只依赖公开 Application API，不得直接依赖 `indexer` 或 `storage` 的实现类。

## 6. 输入、包模型与导入流程

### 6.1 输入处理矩阵

| 输入 | 处理方式 | 首期输出 |
|---|---|---|
| `.abc` | 流式保存、读取魔数/头字段、匹配原始和图后端 | 文件、实体、指令、函数状态和可用源码 |
| `.hap` | 容器枚举、配置关联、扫描 ABC 候选 | 包树、模块信息、所有发现的 ABC、资源和原生文件 |
| `.app` | 枚举内部包，形成 APP → HAP/HSP → entry 层级 | 每层独立哈希和容器位置；不把多个包合并成同名目录 |
| `.hsp` | 作为共享模块容器导入 | 独立实体空间、导入导出边和依赖缺失情况 |
| 多个相关文件 | 显式加入同一项目，再由包身份和导入信息关联 | 本地可解析模块集合和未解决外部依赖 |
| `.har` | 首期作为存档清单；遇到实际 ABC 可送入通用路径 | 不默认认为 HAR 是运行时 ABC 容器或可恢复独立原始模块 |
| `.so` / `.an` | 记录哈希、路径、格式；后续可读头部/导出符号 | 无独立机器码反编译承诺 |
| 加密、截断、未知文件 | 保存原始对象与识别诊断 | 文件头/十六进制和失败原因；不自动换版本强行解析 |

HAP、HAR、HSP 对应不同模块复用和打包方式，因此 PackageGraph 与字节码 AnalysisModule 不能混成一个概念。[OpenHarmony 应用程序包概述](https://github.com/openharmony/docs/blob/master/zh-cn/application-dev/quick-start/application-package-overview.md)

### 6.2 层次与身份

```text
Project
  ImportRoot                          一次加入项目的根输入
    ArtifactOccurrence                包内一次出现：容器链 + 条目序号
      Artifact                        按字节 SHA-256 去重
        PackageUnit                   HAP/HSP 等逻辑包
          ApplicationModule           配置定义的模块
        BytecodeFile                  某个原始 ABC
          CodeModule/Record           ABC 内部代码模块或记录
            Class / Namespace / Function / Literal / String
```

同一 ABC 可在两个包内出现：共享原始对象和单文件分析缓存，但分别保留包路径、应用上下文和模块解析关系。不能去重后丢掉第二个包内位置。模块解析缓存另外包含 PackageGraph hash。

### 6.3 导入步骤

1. `ProjectService` 获取项目锁，创建 import job 和根 occurrence。
2. `ArtifactStore` 边复制边计算 SHA-256，完成后才发布对象。
3. 根据有限文件头初筛；后缀只作为提示。容器识别失败不尝试以目录方式执行其中内容。
4. Archive worker 分页枚举所有条目，先存名字、类型、大小、序号和状态，不全量展开。
5. 对实际存在的 `module.json`、`pack.info` 等清单按格式适配器解析；兼容旧配置的工作单独建规则，未知键保留原文。
6. 检查 ABC 候选，包括常见代码目录，但不硬编码只有 `ets/modules.abc`。配置引用、后缀和受限 magic 检查共同发现。
7. ProfileResolver 对候选执行受限识别；选择后 `BaselineIndexer` 只枚举元数据和引用，尽早提交完整包/模块/源码目录树。
8. 基线按 ABC/record 分批提交整数实体目录、继承、字符串、静态引用和函数 locator；不生成全应用 RawFunction、CFG、SIR 或源码。
9. 默认只反编译用户/MCP 请求的源码单元、入口及有限预取邻域；请求结束后释放中间工作集。
10. 用户显式“导出全部”或 CLI/MCP 创建 batch-export 任务时，由独立协调器按依赖分批生成最终源码，不切换到旧式全量中间物化流水线。
11. 结束后输出基线状态、源码缓存状态、未知条目和未完成任务；进度区分基线扫描、按需源码和批量导出。

`enumeration=complete` 之前只显示“已发现 N 个函数”，不能宣称完整分母。结构损坏导致无法枚举的区段单独报告字节范围。

### 6.4 容器与本地文件边界

默认限额是可调整产品设置，P0/P1 用实测修订：输入 2 GiB；单条目展开 512 MiB；累计展开 4 GiB；条目数 100,000；嵌套深度 4；累计展开/压缩比 200。任一达到即停相应提取并报告限额，用户显式提高后可重试。

包内路径原样存储，提取到由内部对象 ID 决定的路径，不直接使用条目名称。拒绝绝对路径、盘符、`..` 越界、NUL、符号/硬链接以及特殊设备。重复名字、大小写差异、Unicode 归一化冲突依靠条目序号区分。校验实际读到的字节数，不仅信任声明大小；额度跨所有嵌套包累计。

首期资源能力为清单、文本和常见图片预览。`resources.index` 留作专用版本适配器任务；未验证前不把数值资源 ID 猜成名称。预览 SVG/HTML 作为文本；普通图片采用大小/像素额度，避免将样本内容作为页面执行。

## 7. 后端与兼容性设计

### 7.1 Profile 数据规格

```typescript
interface BackendProfile {
  schemaVersion: 1;
  id: string;
  buildId: string;                   // 全部构建输入的内容摘要
  host: { os: string; arch: string; abi: string; minVersion: string };
  upstream: {
    manifestSha256: string;
    runtimeCoreCommit: string;
    frontendCommit: string;
    abckitApiVersion: string;
    patchsetSha256: string;
  };
  targets: Array<"dynamic-js" | "dynamic-arkts" | "static-arkts">;
  versionPolicy: {
    runtimeRange: { min: string; max: string; excluded: string[] };
    analysisEpochs: Array<{ abcVersion: string; formatTableSha256: string;
      semanticTableSha256: string; capabilities: CapabilitySet }>;
  };
  formatRules: FormatProbeRule[];     // 头字段、字节序、有效范围及探测器 ID
  isa: { sourceSha256: string; decodeTableSha256: string };
  capabilities: CapabilitySet;
  semanticTableSha256: string;
  recoveryRulesSha256: string;
  testedConfigurations: TestedConfiguration[];
  toolchainRefs: string[];            // 有工具链者才可运行对应验收
}
```

`testedConfigurations` 逐条记录 SDK 名称（已知才填）、编译器真实版本/哈希、ABC 头版本、动态/静态目标、编译选项、ArkUI transform 修订、运行时/标准库、样本集摘要及验证报告哈希。未知值为 `null`，不能填“兼容最新”。

不按每个 SDK API level 建一个重复 profile，而按真实 ABC 格式/ISA 纪元复用分析表。当前官方映射中 API 12–17
共享 `12.0.6.0`，API 18–23 共享 `13.0.1.0`。运行时可接受一个带排除项的版本范围；反编译能力必须在该范围内
继续按 analysis epoch 和 capability 验证。运行时可打开某版本，不自动等于 Raw 指令、AbcKit 图和语义恢复均已验证。

能力必须细分：`raw.metadata`、`raw.instructions`、`raw.exceptions`、`graph.ssa`、`graph.exceptionEdges`、`graph.captureInfo`、`mapping.entity`、`mapping.instruction`、`source.js`、`source.arktsSubset`、`framework.arkui.<rule>`。每项有 `unsupported | experimental | verified`，`verified` 必须引用报告。某函数仍可能因为具体输入而降级。

### 7.2 选择流程

1. 读取原始头和用户提供的 SDK 提示，记录每条证据来源。
2. 排除宿主不可运行、格式规则明确不匹配和校验失败的后端。
3. 在短超时、独立进程中探测候选；探测顺序按已验证匹配优先。
4. 唯一经验证候选可自动选中；仅猜测且多候选时保持歧义，不批量使用所有 backend 建图。
5. 用户可指定 profile，但不会取消结构校验；结果携带 `selection=user_override` 及未验证提示。
6. 实际运行握手返回的 buildId/capabilities 必须与包 manifest 一致，否则视为包损坏。

`apiVersion` 是 AbcKit API 版本；ABC 头版本、目标语言、ArkUI 规则版本和 SDK API 等级分别保存，不互相转换。

### 7.3 原生适配接口

```cpp
// 本项目接口草案；Result、Span、StopToken 是 C++17 自有小型封装。
class RawBackend {
public:
    virtual Result<ProbeResult> Probe(ByteSpan header) = 0;
    virtual Result<RawSession> Open(const ArtifactPath&, const Limits&) = 0;
    virtual Result<EntityPage> Enumerate(RawSession&, const Cursor&) = 0;
    virtual Result<RawFunction> ReadFunction(RawSession&, const EntityKey&) = 0;
    virtual ~RawBackend() = default;
};

class GraphBackend {
public:
    virtual Result<GraphSession> Open(const ArtifactPath&, const Limits&) = 0;
    virtual Result<EntityBindingReport> BindEntities(
        GraphSession&, const RawEntityCatalog&) = 0;
    virtual Result<ImportedFunction> ImportFunction(
        GraphSession&, const EntityKey&, StopToken&) = 0;
    virtual CapabilitySet Capabilities() const = 0;
    virtual ~GraphBackend() = default;
};
```

这些 C++ 类型只在同一个工作进程、同一构建内使用。若适配 SDK 以共享库导出，只导出版本化 C ABI：opaque handle、固定宽度整数、pointer+length 和显式释放函数。不能把 `std::string`、STL 容器或 C++ 异常跨 ABI 边界传递。

AbcKit 公开 cookbook 给出 API 获取、层级枚举和图创建/释放的使用方式，适合作为实验入口；其中示例不能代替对应提交头文件的编译校验。[AbcKit cookbook](https://github.com/openharmony/arkcompiler_runtime_core/blob/master/libabckit/doc/mini_cookbook.md)

### 7.4 最小官方补丁策略

先尝试公开 API。不能提供实体/指令来源时，在锁定版本的 `panda_file → pandasm → re-emitted panda_file → graph` 边界增加 side table 输出：原始实体 ID、原始 PC、重发射实体与 PC、图节点以及变换种类。补丁只导出信息，不借此修改目标程序。

禁止以函数名、基本块序号、重发射偏移或相似指令顺序充当可靠关联。补丁必须覆盖原始无调试、去符号、重复命名、图节点合并/消除的样本。

若无法建立唯一函数对应：原始函数仍在清单；其图导入状态为 `unbound`。AbcKit 枚举到的额外实体可作为独立分析实体显示，不能挂到“最像”的原始函数。若只有 PC 来源缺失而函数对应可靠，可继续普通语义恢复，但来源精度为函数级；依赖精确 throw-site 的恢复必须关闭。

### 7.5 构建集成

- 上游源码放在独立下载目录，按完整 manifest 恢复；不把数 GB 上游代码直接提交到业务仓库。
- `toolchains/patches/<profile>/` 保存有说明与回归的最小补丁。
- 在上游 GN 构建中增加 `arkreverse_adapter_sdk` 导出目标，产出原始读取 shim、AbcKit 相关库、头文件、链接元数据和许可证。
- 自有 `native/CMakeLists.txt` 消费导出的 SDK；图和原始 adapter 通过它链接，业务模型与算法可独立测试。
- 先验证动态/静态库方式再锁定发行方案；默认随 worker 打包实际需要的共享库及 loader 相对路径，允许经过验证的静态链接依赖。
- 干净机器运行 `doctor`、打开夹具和建图是成功标准，开发机上能链接不算完成。

## 8. 数据模型、稳定身份与来源关系

### 8.1 四种模型严格区分

| 模型 | 保存内容 | 可变性 / 生命周期 |
|---|---|---|
| RawArtifact / RawFunction | 原件哈希、字节、实体 locator、代码 PC、操作数、原始异常/调试表 | 原始对象不可变；RawFunction 默认从 ABC 按需读取并在请求后释放；debug 才持久化完整快照 |
| ImportedFunction | 从后端复制的图、值关系、额外元数据和导入来源 | 单次函数/源码单元分析工作集；完成最终输出后释放；debug 可保存选定快照 |
| Semantic IR（SIR） | 语义操作、CFG、SSA、效果、异常、环境、类型与来源 | 在单函数分析事务内按 pass 产生 revision；正常模式不持久化，只有 debug 任务写入有预算的诊断包 |
| SourceAst / AnalysisDoc | 可输出语法、显式低级操作、诊断和引用 | SourceAst 用于生成最终文本后可释放；默认持久化最终源码、紧凑来源元数据、质量摘要和必要诊断 |

官方 IR 使用 SSA 的背景支持复用其图导入；本项目的效果、来源和源码模型是额外设计。[官方 IR 说明](https://github.com/openharmony/arkcompiler_runtime_core/blob/master/docs/ir_format.md)

### 8.2 身份规则

```text
ArtifactId      = SHA256(原始文件字节)
OccurrenceId    = SHA256(父 occurrence + 条目序号 + 条目原始路径字节)
EntityKey       = SHA256(ArtifactId + 格式命名空间 + 实体种类 + 原始 EntityId)
InstructionKey  = EntityKey + 原始 code-item 内 PC（字节偏移）
AnalysisRunKey  = SHA256(ArtifactId + backendBuildId + coreVersion
                       + semanticTableHash + passConfigHash + rulesHash)
NodeKey         = AnalysisRunKey + EntityKey + graphRevision + localNodeId
PrintedKey      = SHA256(FunctionResultHash + printerVersion
                       + sourceMode + namingPolicy + overlayRevision)
```

上述拼接实际用带字段名和长度的规范编码，避免分隔符碰撞。EntityKey 与 backend build 解耦，保证同一原始实体升级分析器后用户注释仍可找到。无法确认格式命名空间时只建立 Artifact，不预先制造稳定实体。

实体 ID 默认使用原始文件能验证的 offset/ID；若某格式没有可用实体 ID，由 raw adapter 定义有格式版本约束的稳定 locator。导入 graph 的临时 ID 不能充当原始 ID。

偏移同时区分 `fileOffset`、`codeOffset`、`pc`；IPC 用无符号十进制字符串。UI 可显示十六进制，但不改变存储身份。

### 8.3 核心 SIR 结构

```typescript
interface SirFunction {
  functionKey: string;
  graphRevision: number;
  target: "dynamic-js" | "dynamic-arkts" | "static-arkts";
  entry: string;
  blocks: SirBlock[];
  values: SirValue[];
  exceptionRegions: ExceptionRegion[];
  environmentFacts: EnvironmentFact[];
  moduleBindings: ModuleBinding[];
}

interface SirOperation {
  id: string;
  kind: string;                      // 例如 Dyn.LoadProperty / Dyn.Call / Phi
  operands: string[];                 // ValueId；字面量单独引用
  results: string[];
  attributes: Record<string, TaggedValue>;
  effects: EffectSummary;
  handlerContext: string | null;
  origins: string[];                  // OriginSetId
}

interface EffectSummary {
  reads: AbstractLocation[];          // heap / env-cell / module-cell / unknown
  writes: AbstractLocation[];
  mayInvokeUserCode: boolean;
  mayThrow: boolean;
  maySuspend: boolean;
  allocatesIdentity: boolean;
  orderBarrier: boolean;
}
```

CFG 边有稳定 `EdgeId` 和类型：`fallthrough`、`true`、`false`、`switch-case`、`exception`、`resume`。Phi 输入以 EdgeId 关联，不能只按前驱块序号，因为同一前驱可能存在多条逻辑边。普通 SSA 和异常路径需要的 catch-phi/边状态分开表达。

所有前驱/后继、定义使用、phi arity、handler 合法性和指令结果类型在导入及关键重写后校验。失败时保留导入快照并终止本次高层重写。

### 8.4 来源图

`OriginSet` 包含：原始 ArtifactId、EntityKey、PC 区间或指令集合、精度、产生它的 pass、父来源集合和简短原因。

精度只有：`instruction_exact`、`region`、`function`、`unknown`。其含义是位置关联的精度，不是语义正确概率。不能用“95% 置信度”掩盖没有证据的映射。

变换规则：

- 合并节点：来源并集，记录 merge；不同来源不强行收缩成一个 PC。
- 复制节点：两份共享原始来源，记录 clone。
- 消除节点：记录 tombstone 与消除理由；原始视图仍保留该指令。
- 新建临时变量/控制结构：来源指向生成它的原始区域，标记 synthetic。
- 某一阶段只知道函数级对应：后续结构识别不能自动把它升级为精确对应。

源码范围先映射到 SourceAst 节点，再连到 SIR 来源和原始 PC。原始 source map 若存在，作为另一类证据保存，不能替代本工具的多对多来源图。

### 8.5 函数结果契约

```typescript
interface FunctionResult {
  schemaVersion: 1;
  functionKey: string;
  analysisRunKey: string;
  execution: "completed" | "failed" | "cancelled" | "timed_out" | "skipped";
  decode: "complete" | "partial" | "failed" | "not_run";
  semantics: "complete" | "partial" | "unavailable" | "not_run";
  structure: "structured" | "mixed" | "cfg" | "unavailable";
  sourceKind: "js" | "ts" | "arkts" | "analysis_only";
  sourceEligibility: "representable" | "requires_context" | "unavailable";
  validation: ValidationRecord[];
  artifacts: { ast?: string; source?: string; lowLevel?: string; origins?: string };
  diagnostics: Diagnostic[];
  externalRequirements: ExternalRequirement[];
  coverage: FunctionCoverage;
}
```

`artifacts` 字段表达“该运行实际提交了哪些对象”，不是要求四种对象都存在。`interactive`/`batch-export` 默认只提交 `source`、压缩后的 `origins` 和质量摘要；`ast`、`lowLevel` 以及完整 pass 证据仅在 debug 策略或明确请求后保存。Panda 反汇编通常从原始 ABC 重新生成，不进入每个 FunctionResult 的长期对象集合。

`ValidationRecord` 分开保存 `syntax`、`target_compile`、`runtime_cases`，每项具有状态、检查对象 hash、工具链 hash、上下文和用例集 hash。语法通过后若运行失败，两个事实都保留；不能覆盖成单一“已验证”。用户重命名重印后，旧的验证只属于旧产物。

`semantics=complete` 表示当前函数的语义建模没有已知缺口，并不意味着全部输入形式化等价。`sourceEligibility=representable` 表示可由输出语言和已声明上下文表达，也不等于已经运行验证。

声明函数/外部函数没有代码时记录 entity kind 与 `skipped(reason=no_body)`，从“有函数体”覆盖分母排除；用户取消、超时和解析失败不能排除来美化指标。

诊断至少有 `code`、`stage`、`severity`、`functionKey?`、`originalPc?`、`operation?`、`message`、`recoveryAction`、`backendBuildId`。例如 `GRAPH_ENTITY_UNBOUND`、`SEM_UNKNOWN_OPCODE`、`CFG_EH_UNMAPPED`、`RECOVERY_FINALLY_UNSAFE`、`PRINT_UNREPRESENTABLE`。

## 9. 反编译内核：从图到源码的具体实现

### 9.1 Pipeline 和 pass 契约

不要按“逐条 opcode 拼接字符串”实现。按以下顺序组织，每一步都有独立输入快照、输出和退出条件。

| Pass | 输入 → 输出 | 核心工作 | 前提与失败处理 |
|---|---|---|---|
| S00 `ImportVerify` | ImportedFunction → 可用导入图 | 检查实体关联、入口、边、phi、操作数和 handler 完整性 | 失败保留 RawFunction 与导入诊断 |
| S01 `SemanticLowering` | 导入图 → SIR | 建立语义操作、显式接收者、效果、环境和模块引用 | 未支持操作保留 OpaqueOp；不删除后续效果 |
| S02 `GraphNormalize` | SIR → 规范图 | 区分边类型、拆分必要块、显式终结指令、标记不可达区 | 不为“简化”删除异常或恢复边 |
| S03 `CoreAnalyses` | 规范图 → 基础事实 | 定义使用、支配/后支配、SCC、循环、活跃性、异常区域 | 无终止路径单独处理；不得套用所有点可达 exit 的假设 |
| S04 `ContextAnalyses` | 图 + 基础事实 → 环境/模块/类型事实 | 环境父链和实例、cell、逃逸、模块绑定、保守类型与别名 | 固定点有上限；未知扩大，不猜常量 |
| S05 `SafeSimplify` | 图 + effects → 简化图 | 常量表示、copy propagation、受限制表达式合并 | 每次重写验证支配、效果、异常和求值顺序 |
| S06 `RegionRecovery` | 图 + CFG 事实 → RegionTree | sequence、if、switch、loop、break/continue、try 区域候选 | 不可约区局部保留 CFG；不整函数丢弃 |
| S07 `LanguageRecovery` | SIR + RegionTree + context → 高级节点候选 | 闭包变量、模块、短路、异常清理、异步和生成器模式 | 只有完整 guard 满足才提交重写 |
| S08 `FrameworkRecovery` | 高级节点 + profile → ArkUI 候选 | 启用匹配 profile 的组件/状态/构建树规则 | 未通过保留展开代码；MVP 默认不开启 |
| S09 `MaterializeValues` | 区域与 SSA → 变量/边赋值计划 | 临时变量、活跃范围、phi 并行赋值、作用域布局 | 防止复制 getter/调用和改变闭包共享关系 |
| S10 `BuildSourceAst` | 候选与赋值计划 → SourceAst | AST、符号引用、命名约束、低级区域选择 | 不可表达节点使相应导出成为 analysis_only |
| S11 `VerifySourceModel` | SourceAst → 自检结果 | 符号绑定、声明、作用域、控制转移、语义节点去向和来源 | 失败回到最后可用的 RegionTree/IR |
| S12 `PrintAndParse` | SourceAst → 文本与范围 | 打印、重新解析、AST 对照和生成范围映射 | 语法失败保留诊断，不标记可用源码 |
| S13 `CommitResult` | 完整结果片段 → 最终缓存/导出对象 | 原子发布最终源码、紧凑来源元数据、质量摘要、引用增量与用时 | 正常模式不提交 Raw/CFG/SIR；只提交完整源码单元，不留下半个源码 |

`AnalysisManager` 缓存事实以 `(functionKey, graphRevision, analysisKind, configHash)` 为键。pass 元信息至少是：

```text
id / version
requires: CFG, DefUse, Dominance, Effects, ...
preserves / invalidates
preconditions
fallbackKind
maxIterations / maxExpansion / deadline
```

S05 修改图后按声明重算受影响事实；S06 以后不能继续拿旧支配树修改 CFG。S07/S08 使用候选事务，提交后同步更新区域和引用；失败只丢弃该候选。

正常模式下，S00–S12 的对象都属于请求工作集。S13 成功后立即执行 `releaseWorkset()`，清除解码指令、块、SSA、区域树、SourceAst 和临时字符串；只有最终源码缓存对象继续存在。实现必须用工作集/arena 生命周期或等价的显式所有权证明这一点，不能依赖进程退出碰巧回收。

当前实现由 `DecompilerSessionWorkset` 统一拥有源码单元内的 SIR/AST、字面量引用集合、函数/类名映射和恢复摘要查找表；成功、失败和取消都在 `finally` 中清空这些容器并关闭原生随机读取会话。模块绑定的 record 身份与函数所属 record 身份分别保存，避免在部分 ABC 中把二者误当成同一实体。正常请求只返回最终源码、质量摘要和诊断，不写 Raw/CFG/SIR/AST 文件。

源码单元是缓存和导出的提交边界，优先对应恢复出的源文件或类；其内部仍可逐函数分析。单个函数失败时，源码单元可以提交带明确占位和诊断的部分结果，但不能提交引用不存在的半成品来源映射。

### 9.2 指令语义支持的组织

从锁定 ISA 自动生成**解码表**，从人工审查的 opcode-family handler 实现**语义表**。ISA 描述操作数格式和基础行为，不能从 YAML 自动推断完整异常、用户代码调用或源码改写条件。[动态 ISA](https://github.com/openharmony/arkcompiler_runtime_core/blob/master/isa/isa.yaml)

每个 opcode/variant 必须有条目：

```text
encoding、宽度和前缀
输入：寄存器 / 累加器 / 隐式参数 / 字面量 / 环境
输出：值 / 累加器 / 控制流
效果：读写位置、可能抛出、调用用户代码、挂起、分配身份
目标语义节点与合法 operand 约束
可输出形式与限制
正向 fixture、异常/副作用 fixture、已知不支持项
```

常见优先级如下；确切 opcode 清单由 profile 的 ISA 生成，不在设计阶段硬编码所有版本共用的指令名。

| 优先级 | 指令族 | 实现要求 |
|---|---|---|
| A | 常量、移动、返回、基本分支、phi | 隐式累加器值转显式 SSA；精确保留数值和 sentinel |
| A | 基本动态运算、比较 | 保留 ToPrimitive/ToNumber 等可能效果；不直接套静态整型计算 |
| A | 命名/计算属性读取和写入 | 保留 receiver、key、读写次数与先后 |
| A | 普通调用、带 this 调用、构造 | 显式 callee、receiver、参数顺序、spread 和 newTarget |
| B | 对象/数组/类/字面量创建 | 区分空洞、属性描述、原型设置、私有字段和初始化顺序 |
| B | 词法环境、闭包和模块操作 | Cell 身份、父环境、未初始化状态和实时绑定 |
| B | 异常和清理 | throw-site、handler 优先级、catch 值和完成记录 |
| C | async、generator、iterator、复杂 class/super | 以完整状态机和调用规则验证，逐族启用 |
| D | 静态类型/装箱/精确转换、框架特征 | 独立目标语义表与 fixture，不从动态规则隐式继承 |

未知 opcode 的解码长度已知时可继续展示后续指令，但其语义操作按读写未知状态、可抛出、可调用用户代码的屏障处理。输出数量等都不确定时停止受影响数据流的推导，并将后继值记为 unknown；不能凭名称猜签名。

### 9.3 表达式与效果保持

第一版采用保守的块内调度和效果顺序关系，不立即实现完整 Memory SSA：每个块记录可观察操作的偏序，跨块重排默认禁止。后续只有明确别名/支配证明且有对应 fixture 的重写才放开。

`canInline(def, use)` 至少要求：

1. def 支配 use，值没有跨越错误的异常或挂起上下文。
2. 不增加求值次数；会分配可观察对象的操作也不能被复制。
3. 从 def 到 use 的移动区间不改变可能的读写冲突、用户调用或抛出顺序。
4. callee、receiver、计算属性键和参数的计算次序保持。
5. 作用域和生命周期允许；闭包/循环每次创建的 cell 不合并。

初期副作用表达式保留临时变量，只有经过验证的局部规则才嵌入语句。例如两次 `obj.value` 可能分别触发 getter，不能因为操作数相同做 CSE。动态加法可能触发对象转换，不能随意交换操作数。

调用保持 `Call(callee, receiver, args)`，并在能保持原求值形式时输出 `obj.method(args)`。若必须先保存函数值但输出语言无法可靠表达相同调用约定，不用 `fn.call(...)` 充当无条件替代，因为 `call` 属性本身可能被覆盖；保留低级操作或经过目标运行时验证的专用输出方案。

### 9.4 控制流恢复算法

1. 按 `EdgeId` 建 normal CFG、exception CFG 和 resume CFG；不同查询显式指定边集合。
2. 对 normal CFG 使用迭代支配算法，先实现清楚且有界的版本；基准需要时替换为更高效实现。
3. 对可到达正常终点的子图计算后支配，虚拟 exit 仅作分析节点，不进入输出；无法到达 exit 的 SCC 单独处理。
4. SCC 区分循环和多入口不可约区；自然循环要求回边头支配回边源，建立循环嵌套树。
5. 在异常区域约束内识别单入口单出口区域，按从内到外的次序恢复分支和循环。
6. 只有所有分支关系支持同一个选择表达式时才恢复 switch；不能因连续比较外观相似而移动有副作用的比较。
7. break/continue 指向具体循环或标签；多出口循环保留显式条件/标签，不能都转为最内层 break。
8. 结构未恢复的区域保留基本块和边；其外部已恢复区域仍可读。

不可约区只在**无未解决异常/挂起、状态变量和赋值可完整表示、作用域不跨越敏感绑定**时生成局部 dispatcher。否则输出 analysis_only 区域。dispatcher 是有条件能力，不是所有 CFG 的默认兜底。

### 9.5 SSA 消除与变量放置

Phi 的每个 incoming 生成在对应边上的并行赋值。普通临界边按需拆分，避免放到前驱后会影响其他后继；异常边不能随意增加可抛出语句或按普通边处理。

并行赋值存在环时必须引入临时变量。例如 `a <- b, b <- a` 生成 `tmp = a; a = b; b = tmp`，不能顺序执行原两条赋值。临时变量选择遵循活跃性，不覆盖仍被使用的值。

声明放置由使用区域、生命周期、TDZ 和闭包捕获共同决定。不能一律把所有变量提到函数顶部，也不能无条件把 `let` 改成 `var`。必要时保留局部 cell 模型；如果目标语法无法表达，停止对应高层恢复。

### 9.6 异常与 finally

原始异常表保存保护区间、handler 顺序、handler 类型和目标。来源与异常映射可靠时，将“可能抛出点的状态”关联到 handler，而非只在基本块末端补一条异常边。映射缺失时，不凭图外观恢复 try/finally。

清理逻辑显式建模 `CompletionRecord`：`normal`、`return(value)`、`throw(value)`、`break(target)`、`continue(target)`。finally 内的新完成记录可覆盖旧完成记录；恢复必须保留该规则。

按顺序实现：单个 try/catch → 嵌套 catch → try/finally → catch/finally → 循环跳出/返回经过 finally。每一级单独开能力。迭代器关闭、挂起恢复清理属于后续规则，不能因基本 finally 通过就自动开启。

### 9.7 闭包和词法环境

环境事实至少包含 `EnvAllocationSite`、抽象运行实例、`ParentEnv`、`Slot`、`Cell`、创建函数和捕获函数。读取 level/slot 需要先确定当前环境链；相同数字不表示同一个变量。

恢复步骤：

1. 枚举全部函数，包括嵌套、类方法、顶层及孤立函数，不以入口可达性过滤。
2. 关联函数创建点与捕获环境；分析环境构造、父链、合流和逃逸。
3. 标记槽位是否可变、是否共享、是否每次迭代新建；跟踪 hole/未初始化状态。
4. 对同一确定 cell 的所有读写分配一个逻辑变量；不确定别名保留 cell 访问。
5. 在能满足作用域和执行顺序时，提升为源码的词法变量和嵌套函数。

遇到未知环境父链、任意动态作用域影响或无法解释的合流，禁止基于这些槽位做常量传播和变量合并。

### 9.8 模块、类、调用图与交叉引用

模块恢复独立于包路径。模块 specifier 先按锁定配置解释，再在当前项目依赖集合中解析，记录 `resolved | external | ambiguous | missing`。系统模块和原生模块引用保留其原名；不能伪造本地源码文件。

导入导出建 `ModuleCell` 与 export alias，保持实时绑定。循环依赖用 SCC 描述，不把拓扑排序当成必然可执行的初始化顺序。只有明确模块记录/编译模式才生成 ES module/CommonJS 形式；未知初始化包装器保留展开代码。

类恢复需要 constructor、原型/继承、方法位置、字段初始化顺序和 `super` 调用共同成立。看到一个构造函数名称不足以恢复 class。动态 decorator 的实际调用效果不能为了显示装饰器而删除。

交叉引用分类：

| 关系 | 数据源 | UI 展示 |
|---|---|---|
| 确定引用 | 实体操作数、已验证的模块绑定、确定函数值 | 实线，`exact` |
| 候选调用 | 有限数据流目标集合、保守 class/method 候选 | 虚线，附依据和候选数 |
| 未解析动态调用 | 任意属性、外部返回值、反射/动态加载 | unresolved callsite，不能当作没有调用 |
| 字符串引用 | 原始操作数或语义值引用 | 区分字节存在与实际指令引用 |
| 原生关联 | 明确模块加载名或可识别注册/导出信息 | 指向 native asset；未知地址保持未知 |

首期函数内常量目标传播，后续有界跨函数摘要；不承诺完整 points-to 或完备调用图。

### 9.9 async / generator

以 `SuspensionPoint`、恢复入口、状态变量、resume kind（next/throw/return）和异常清理边描述状态机。识别 await/yield 必须覆盖所有状态和失败/关闭路径，确认 observable 调度边界未被改变。

仅识别到状态变量或 Promise 调用时不生成 async 关键字。MVP 保留低级状态机；后续每个 lowering 版本有独立正例、近似但不匹配的反例以及事件轨迹。复杂恢复能读懂与能重编译分开标记。

### 9.10 ArkUI 与类型恢复

ArkUI 编译组件包含声明式语法转换和校验，适合用来构造已知源码/输出夹具。[`ace_ets2bundle`](https://github.com/openharmony/developtools_ace_ets2bundle/blob/master/README.md)

首条规则只做一个锁定编译配置的基础组件，覆盖一个简单状态字段、初始化、读取/写入、更新、释放、简单 UI 创建/属性/关闭序列。满足全部角色关系后才生成高级组件 AST，保留与展开形式的切换。

规则定义包含：`ruleId`、`implementationVersion`、适用 profile、所需事实、匹配范围、guard、生成节点、必须保留的效果、失败原因和 fixture ID。框架特征名字只是证据之一。规则关闭应立即能回退到上一步结果，不重新解码文件。

ArkUI 状态管理不同模式及编译器 lowering 各自建立规则组；不能用一个 `ViewPU` 名字覆盖所有情况。静态 ArkTS 则从独立前端/运行时的类型与指令语义开始，不套用动态图的数值规则。[静态前端说明](https://raw.githubusercontent.com/openharmony/arkcompiler_ets_frontend/master/ets2panda/README.md)

类型记录 `metadata | inferred | user` 来源。动态推断结果主要用于阅读，默认注释显示；生成 TS 类型需要输出模式允许且能被编译检查。原始类型别名、泛型参数和接口身份缺失时使用明确的派生名称或 unknown，不声称是原始声明。

## 10. Source AST、打印与降级策略

### 10.1 自有 AST 的边界

自有 AST 是协议中的稳定模型，不直接把第三方目标 AST 当跨语言协议。每个节点有 `astNodeId`、`kind`、`children`、`symbolRefs`、`originSetIds` 和 `attributes`。

基础节点集合：Module、Function、Class、Block、Declaration、Assignment、Return、Throw、If、Switch、Loop、Break、Continue、Try、Call、Construct、Property、Literal、Unary、Binary、Conditional、Await、Yield。后续有 ArkUI Component/State/Build 节点，但仅受限 ArkTS writer 接收。

无法表达的语义进入 `AnalysisDoc`，其节点允许 `OpaqueOperation`、`BasicBlock`、`Goto`、`Phi`、`EnvironmentCell`、`CompletionRecord`。不能把这些节点冒充合法 JS/TS AST。

### 10.2 命名策略

优先级：用户 overlay → 有效且无冲突的调试/元数据名 → 有证据的语义名 → 稳定临时名 `v_<short-id>`。展示原始名称和生成标识符分开保存。

基于 AST scope 分配名称，检查保留字、重复声明、标签和 Unicode 转义；属性字符串不强制改成标识符。循环捕获和嵌套函数的重命名必须通过 SymbolId 传播，禁止全文件字符串替换。

用户输入的是显示名；若无法作为源码标识符，保留显示名并提示生成名仍需合法化。用户注释作为独立数据保存，不按未转义文本注入注释分隔符。

### 10.3 JS/TS 打印与范围映射

1. SourceAst 转成 TypeScript Compiler API 的目标 AST，记录自有节点到目标结构路径的映射。
2. TypeScript printer 一次性输出最终格式，不额外调用会改变结构的格式化器或 transform。
3. 使用 TypeScript parser 以目标 JavaScript/TypeScript 语法重新解析生成文本，按节点种类和子节点角色匹配结构，获得 UTF-16 起止偏移。
4. 对转换中拆分/合并的节点保存一对多范围；无法精确匹配时降为父语句范围，不猜 token 位置。
5. 生成 `source-index.json`：文本 hash、printer 版本、范围 → astNodeId → OriginSetId。

P0 必须用负零、字符串转义、括号、嵌套表达式、类方法、合成声明验证第 3 步的对齐。必要时收紧映射到语句级；禁止调用 TypeScript 私有打印内部接口作为 MVP 的稳定依赖。

Source map 可作为辅助定位格式，但不能表达全部多对多原始 PC 关系，本项目来源索引是权威。Monaco 使用 UTF-16 偏移，CLI 同时输出行/列；输入文件偏移始终是字节。

### 10.4 ArkTS writer

首期按有限节点实现带缩进、优先级和转义规则的 writer。每个 writer 方法返回文本及 astNodeId 的 span；不复用 JS printer 后做正则替换。

ArkTS 合法性检查需匹配前端、transform、配置、外部类型和必要依赖。只能检查孤立片段时结果为 `syntax_fragment_checked`，不能标记模块编译成功。能通过目标编译的 `.ets` 与只供阅读的 ArkUI 展示分开导出。

### 10.5 输出等级和文件扩展名

| 情况 | 主输出 | 契约 |
|---|---|---|
| 语义可表达、结构恢复、合法源码 AST | `.js` / `.ts` / `.ets` | 明示是否检查语法、目标编译、是否有外部需求 |
| 全部语义可表达，部分 CFG 用已验证 dispatcher | 对应源码文件 | `structure=mixed`，标出人工生成控制变量与来源 |
| 存在不可表示的 intrinsic、未知副作用或不安全异常结构 | `.arkir` + `.cfg.json` | `analysis_only`；可局部显示源码片段，但不作为完整可运行文件 |
| 只能解码 | `.disasm.txt` + 原始数据 | 展示未知 opcode 或停止边界 |
| 文件/实体无法解析 | 原始字节与诊断 | 不返回空源码，不伪造函数体 |

禁止输出 `throw new Error("unsupported")` 或空函数后标记“反编译成功”。低级格式可写 `v3 = dyn.call(receiver=v1, callee=v2, args=...)`，但明确它是分析语言，普通 JS 运行时不能执行。

函数片段可用于阅读；模块导出需要检查依赖闭包、顶层初始化和全部被包含函数。某模块有不支持函数时默认导出 `.module.arkir` 及支持片段，不能用 stub 拼成表面完整模块。

## 11. 应用服务 API、IPC 与任务调度

### 11.1 共用应用 API

CLI、桌面和 MCP 调用同一 `ApplicationService`。CLI/桌面 composition root 可直接调用服务；MCP 只能通过受限 adapter 调用公开用例。API 以 Promise 返回请求结果、AsyncIterable/事件订阅返回进度。API 参数使用项目、对象、源码单元和实体 ID；桌面 renderer 与 MCP 工具不得把任意文件路径传给底层 worker。

```typescript
interface ApplicationApi {
  openProject(spec: OpenProjectSpec): Promise<ProjectSummary>;
  importArtifacts(spec: ImportSpec): Promise<JobRef>;
  listPackages(query: PackageQuery): Promise<Page<PackageSummary>>;
  listSourceUnits(query: SourceUnitQuery): Promise<Page<SourceUnitSummary>>;
  listFunctions(query: FunctionQuery): Promise<Page<FunctionSummary>>;
  ensureBaseline(spec: BaselineSpec): Promise<JobRef>;
  ensureSource(spec: EnsureSourceSpec): Promise<SourceResult | JobRef>;
  getFunctionView(query: FunctionViewQuery): Promise<FunctionView>;
  getDisassembly(query: DisassemblyQuery): Promise<Page<DisassemblyLine>>;
  getGraphSlice(query: GraphSliceQuery): Promise<GraphSlice>;
  getOrigins(query: OriginQuery): Promise<OriginPage>;
  search(query: SearchQuery): Promise<Page<SearchHit>>;
  getReferences(query: ReferenceQuery): Promise<Page<Reference>>;
  startBatchExport(spec: BatchExportSpec): Promise<JobRef>;
  analyzeDebug(spec: DebugAnalyzeSpec): Promise<JobRef>;
  setAnnotation(change: AnnotationChange): Promise<OverlayRevision>;
  cancelJob(jobId: string): Promise<CancelAcknowledgement>;
  getJob(jobId: string): Promise<JobSummary>;
  watchJob(jobId: string): AsyncIterable<JobEvent>;
}
```

`ensureSource` 先查最终代码缓存；命中时直接返回，未命中时创建高优先级源码单元任务。调用方可选择等待有界时间或只取得 `JobRef`。`getDisassembly` 直接读取原始 ABC 并分页返回，不隐式建立全函数图。旧 `analyze --all` 映射为 `analyzeDebug` 兼容入口，默认产品工作流不再调用。

`Page<T>` 包含 items、nextCursor、snapshotRevision、enumerationComplete。所有分页默认 200，最大 1,000；cursor 绑定查询和快照，旧 cursor 跨 revision 返回 `STALE_CURSOR`。图切片默认 200 节点，上限 1,000，带截断原因和继续加载入口。

### 11.2 原生协议传输

MVP 使用 stdin/stdout 二进制管道：`uint32_le payloadLength + UTF-8 JSON payload`。stdout 只允许协议帧；日志走 stderr，服务接收并附 job/session。零长度、超过 8 MiB 的帧、畸形 UTF-8/JSON 或 schema 不符都拒绝并关闭连接。

读写必须处理半帧、合并帧和短写；禁止按行解析。协商可向后兼容的 minor，major 不同直接拒绝。协议从 `1.0` 开始，Schema 不认识的可选字段可忽略，但未知 enum/required 方法不作成功解释。

```json
{
  "protocol": "1.0",
  "kind": "request",
  "requestId": "r-42",
  "jobId": "j-8",
  "sessionId": "s-3",
  "method": "function.analyze",
  "params": {
    "functionKey": "example-function-key",
    "pipeline": "dynamic-basic",
    "deadlineMs": 30000,
    "include": ["summary", "sourceAst", "origins"]
  }
}
```

示例中的 key 是示意，不是可调用现有程序的值。响应保留 requestId；事件另有单调 seq。每个请求最终有且仅有一个 result/error，stream chunk 不算最终结果。

| 方法 | 作用 | 结果粒度 |
|---|---|---|
| `hello` / `health` | 协商协议、buildId、能力和额度 | 单次小对象 |
| `artifact.probe` | 文件头和结构初筛 | 证据列表，不做完整语义恢复 |
| `archive.list` / `archive.extract` | 清单及按 occurrence 提取 | 分页/对象引用 |
| `file.open` / `file.close` | 创建/关闭文件会话 | sessionId；关闭作废所有原生 handle |
| `entity.list` / `function.raw` | 元数据和原始函数 | 分页/分块 |
| `function.analyze` | 单函数或函数组中的一个函数分析 | summary、AST、来源和诊断分块 |
| `function.graphSlice` | 读取指定 revision 的按需图切片 | 块/节点/边列表 |
| `job.cancel` | 设置协作取消标记 | 已接收；不等于任务已停止 |
| `stream.ack` | 归还流量窗口 | chunk seq acknowledgement |

文件参数由服务映射到其控制的对象路径，启动 worker 使用 argv 数组和 `shell=false`。协议不暴露执行命令、任意 DLL 路径或写任意文件接口。

### 11.3 精确值编码

```typescript
type TaggedValue =
  | { tag: "bool"; value: boolean }
  | { tag: "i64" | "u64" | "bigint"; decimal: string }
  | { tag: "f32"; bitsHex: string }     // 8 位 hex，大端文字约定
  | { tag: "f64"; bitsHex: string }     // 16 位 hex，保留 -0/NaN/Infinity
  | { tag: "utf16"; littleEndianBase64: string }
  | { tag: "bytes"; base64: string }
  | { tag: "null" | "undefined" | "hole" | "uninitialized" }
  | { tag: "entity-ref"; entityKey: string };
```

普通协议字段名/诊断使用合法 UTF-8 JSON 字符串；目标程序字面量使用 tagged UTF-16 编码，保留未配对 surrogate 和 NUL。原始字符串编码字节另存 RawArtifact，显示文本不能回写替换原始字节。

数值位模式用于保存证据；输出源码只在目标语言能够保持可观察数值语义时转换。JS Number 不能表达的原始低层细节保留在低级视图。字符串 base64 解码和长度均受额度校验。

### 11.4 大结果、背压与结果提交

AST/来源/图切片超过单帧时采用 `stream.begin/chunk/end`，每 chunk 不超过 512 KiB。整个对象声明并校验总长度及 SHA-256；默认单结果上限 64 MiB，超过则减小图/来源粒度或返回 size-limit 诊断。

每个流最多 4 个未确认 chunk，服务成功落入临时对象后再 ACK。服务验证 stream.end 摘要后原子发布对象并提交 DB；worker 不能用结果携带的路径要求服务读取任意文件。

worker 可以并行接收取消/ACK，但一个文件会话的官方分析请求串行执行。交互式多函数任务由服务拆成可观察请求；批量导出可发送有明确源码单元边界、检查点和进度的 batch，但不能发送一个没有单元完成事件的“分析所有”长命令。

### 11.5 状态机与恢复

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> cancelled
    running --> completed
    running --> cancelling
    cancelling --> cancelled
    cancelling --> completed: 提交先于取消生效
    cancelling --> failed: 无法正常退出
    running --> timed_out
    running --> failed
    running --> interrupted: 应用或服务退出
    interrupted --> queued: 显式恢复
```

任务状态与函数质量不同：任务可以 completed，但函数源码只能 analysis_only。父批量任务汇总子任务的 completed/partial/failed/cancelled 数量，不仅显示一个百分比。

时间默认值：probe 5 秒；单函数分析 30 秒；大函数显式重试 120 秒；协作取消等待 500 ms 后终止 worker，目标在 2 秒内回收。进入官方不可取消调用的情况通过杀进程处理，不能仅在 UI 把按钮改成“已取消”。

每次函数运行有 `attemptId`。服务只接受当前有效 attempt；取消或重试后迟到结果丢弃。事务提交完成后才发 completed 事件。重启时 running 标为 interrupted，按检查点重排未提交函数；已完成对象按缓存键复用。

已复现的确定性崩溃函数不自动无限重试。首次崩溃可用新进程重试一次；再次相同失败隔离该函数并继续其余任务，记录输入 hash、profile、阶段、诊断和运行信息。

### 11.6 调度策略

优先级：用户/MCP 当前请求的源码单元 > Panda/CFG 当前视图 > 用户显式选定批次 > 入口/邻域预取 > 全量导出后台。按 `(profile, ArtifactId)` 亲和复用只读文件会话，减少反复打开同一 ABC；交互请求可以在源码单元边界抢占批量队列，但不能中断正在执行的非协作官方调用。

默认最多两个 analysis worker，加一个按需 raw 和一个短生命周期 archive worker；不是始终开满四个。总原生 RSS 预算默认 4 GiB，单个 analysis 软限 1.5 GiB；16 GiB 开发机先用此设置，低内存设备通过全局预算降低并发。RSS 采样、平台内存终止机制和取消机制分别验证。

RawFunction、图、SIR、区域树和 SourceAst 只在当前函数/源码单元分析期间保留完整工作集，完成后留下最终源码、紧凑位置元数据和质量摘要。工作台或 MCP 请求图时重建对应 revision；若内核版本不再存在，只有 debug 保存过的历史切片可以展示，不能拿新版本图假装同一 revision。

已保存切片包含 graph content hash。重新建图后先比对规范化图摘要，匹配才复用旧 NodeKey；不匹配生成新 graphRevision 并作废旧选择。规范序列化固定实体排序、后继边角色、指令顺序和合成名称；不得为了排序而改动异常 handler 或实际执行次序。可重复性检查比较稳定分析/源码内容，时间戳、运行日志和 attemptId 不进入内容摘要。

## 12. 项目持久化、数据库与缓存

### 12.1 项目目录

项目是普通目录，用户可复制备份：

```text
my-analysis.arkr/
  project.json                    项目格式版本、创建应用版本和设置
  project.lock                    主机、PID、进程启动标识和会话随机数
  index.sqlite                    唯一写服务的持久化索引
  objects/sha256/ab/<full-hash>     输入及结果对象，发布后不可变
  cache/code/<cache-key>/         按源码单元保存最终 JS 与紧凑元数据
  cache/usage/<baseline-key>      可选紧凑引用基线；SQLite 为当前查询投影
  debug/<debug-job-id>/           仅显式 debug 任务的 Raw/CFG/SIR 诊断包
  overlays/                       定期导出的注释快照，DB 是事务权威
  exports/                        用户导出结果
  logs/                           轮转日志
  tmp/                            未提交导入与流式结果
```

不保存裸指针、真实运行时对象或依赖 host 路径的分析缓存。默认复制输入以保证复现；未来如允许只链接外部输入，读取时必须校验 hash，丢失时明确报告。`cache/code` 是可删除、可重建的最终代码缓存，不是另一份项目真相；`debug` 有独立总量、单任务和保留期限设置。

### 12.2 数据表设计

以下是应实现的逻辑表规格。实体细节和较大列表可以存固定 schema 的对象，常用过滤/排序字段必须独立建列。

| 表 | 主键 / 重要字段 | 索引与约束 |
|---|---|---|
| `project_meta` | key, value | schema_version、project_id |
| `artifacts` | artifact_id, byte_size, object_hash, media_kind | hash 唯一；大小以校验过的 64 位值存储 |
| `occurrences` | occurrence_id, parent_id, artifact_id, entry_ordinal, raw_path_object | `(parent_id, entry_ordinal)` 唯一；同内容多位置 |
| `packages` | package_id, occurrence_id, manifest_object, model_kind | 按 bundle/module 显示名辅助查询，名称不唯一 |
| `bytecode_files` | artifact_id, target, format_facts_object, enumeration_state | target 和解析状态索引 |
| `baselines` | baseline_id, baseline_key, artifact_id, catalog_id, state, structure_complete, expected/indexed_functions, checkpoint_ordinal | baseline_key 唯一；内部整数 baseline_id 避免在每条实体/引用记录中重复长键；完成前明确 enumeration 状态 |
| `raw_snapshots` | raw_snapshot_key, artifact_id, parser_build_id, schema_version, manifest_object | 仅兼容旧项目和 debug 任务；不属于新项目默认基线 |
| `entities` | entity_key, artifact_id, raw_kind, original_entity_id | 原始 locator 唯一；显示名不写入身份 |
| `entity_facts` | baseline_key, entity_key, parent_key, raw_name_object, code_offset, code_size, has_body | 按 baseline/parent、has_body 索引；locator 支持按需随机读取 |
| `strings` | string_key, baseline_key, original_locator, utf16_object, display_text | 原始值不依赖 FTS 文本 |
| `baseline_entities` | baseline_id, local_id, entity_key, kind, raw_entity_id, parent_id, display_name, source_path, flags | `(baseline_id, local_id)` 主键且 entity_key 唯一；目录/类/函数/字符串/模块绑定共享局部整数身份；子项路径通过父节点取得 |
| `baseline_strings` | baseline_id, entity_id, display_text, decode_status | 只保存实际引用字符串；按文本和局部实体 ID 查询 |
| `baseline_usages` | baseline_id, source_id, target_id, target_text, relation, certainty, site_count, site_pack | source/target 双向整数索引；PC/操作数位置使用 delta-varint pack，不逐位置存行或 JSON |
| `module_bindings` | context_hash, binding_key, owner_entity, specifier, status, target_key | context_hash 隔离不同包组合 |
| `analysis_runs` | run_key, artifact_id, backend_build_id, config_object, status | profile/config 摘要不可变 |
| `function_results` | run_key, function_key, result_object, 各质量列, completed_at | `(run_key, function_key)` 唯一；状态筛选索引 |
| `references` | revision_key, source_key, site_id, target_key?, relation, certainty, evidence_object | 仅保存分析产生、需要逐 callsite 展示的富引用；不再重复保存全部 Raw 引用 |
| `origin_sets` | run_key, origin_set_id, precision, locations_object | 按函数懒加载大位置集合 |
| `generated_ranges` | printed_key, generated_start, generated_end, ast_node_id, origin_set_id | 文本 hash+偏移；区间倒排 |
| `source_units` | source_unit_key, artifact_id, logical_path, member_pack, dependency_pack | 目录树和批量调度边界；路径可查询但不作为稳定身份 |
| `code_cache_entries` | cache_key, source_unit_key, code_object, metadata_object, quality_object, byte_size, last_access | 缓存键唯一；只登记已原子提交的最终源码单元 |
| `diagnostics` | diagnostic_id, run_key?, artifact_id, function_key?, stage, code, detail_object | 按级别/阶段/函数过滤 |
| `annotations` | annotation_id, entity_key, kind, value, revision, updated_at | 不随 run 清理；保留编辑历史 |
| `jobs` / `job_items` | job_id/attempt_id, kind, state, progress, request_object, result_key? | 当前 attempt 唯一，断点恢复 |
| `objects` | object_hash, kind, byte_size, created_at | 引用从规范表与对象 manifest 遍历，按可达性回收 |

FTS5 另建 `search_documents`，存原始名的可显示形式、生成名、模块名、注释、可读字符串和**已生成**源码片段。符号精确/前缀查询用普通索引；FTS 的分词搜索与子串搜索分开，中文及任意字节的精确搜索走受限扫描或经验证的 trigram 配置。未生成源码不预先写入 FTS；用户请求“全应用源码搜索”时创建可取消的渐进反编译任务。

### 12.3 事务、锁和迁移

- 单连接写入，打开后启用外键、WAL 和 busy timeout。查询分页、批次落盘，避免同步 DB 驱动长时间阻塞服务事件循环。
- 获得项目锁使用独占创建，检查 PID 加进程启动标识；不凭过期时间删除仍活跃的锁。文件系统不支持可靠本地锁时拒绝写模式。
- 默认只支持本地文件系统项目，不把 WAL 项目放在网络共享路径运行；拷贝备份前通过服务 checkpoint 并生成一致快照。
- 一次提交：完成临时对象 → 校验 → 原子发布 → DB 事务引用 → 发完成事件。崩溃最多留下无引用对象，不能留下引用半文件。
- schema 使用顺序 SQL 迁移；迁移前生成可恢复备份，失败回滚。新应用可迁移旧项目，旧应用遇到更高 schema 拒绝写入。

### 12.4 分层缓存与失效

| 缓存 | 键的增量要素 | 何时失效 |
|---|---|---|
| 原始字节 | ArtifactId | 内容变化才变化 |
| 轻量基线 | ArtifactId + raw parser build + usage schema | parser 修订、实体/引用解码表或 schema 更新 |
| 最终源码单元 | CodeCacheKey(SourceUnitKey + BaselineKey + PackageContextHash + core/语义表/pass/规则/打印器/source mode) | 任一语义、上下文、规则、打印或基线输入变化 |
| 临时函数分析 | 不持久化；请求工作集内以 EntityKey 去重 | 请求完成、取消、超时或 worker 退出即释放 |
| 跨函数/模块摘要 | 函数摘要集合 hash + PackageGraph hash + resolver 版本 | 相关函数、依赖集合或解析规则变化 |
| 框架恢复 | 下层结果 hash + 规则组 hash | ArkUI/高级恢复规则更新 |
| 打印 | SourceAst hash + printer + 输出模式 + overlay | 打印器、名称或注释变化 |
| 运行验证 | 实际源码 hash + 编译器/运行时/宿主/输入集合 hash | 任何相关执行条件变化 |

重命名只触发受影响符号引用的展示派生或源码单元重印，不触发全应用重新分析。紧凑符号 span 足以处理的变更不重新读取 ABC；需要结构重印时只重跑对应源码单元。重新分析生成新 run，不覆盖仍被导出或 debug 报告引用的旧结果。普通项目默认只保留当前最终代码缓存；可选保留上一次成功版本用于对比。更久缓存可清理，但原件、轻量基线的当前 revision 与用户注释永不作为普通代码缓存自动删除。

当前 `CodeCacheStore` 以 `CodeCacheKey` 为不可变目录身份，先在项目临时目录写入并同步 `source.js`、Brotli 压缩的紧凑映射/质量/诊断和 `manifest.json`，再原子发布；读取时校验文件大小、SHA-256、UTF-8、解压上限和请求身份。进程内缓存按条目数与字节数双重限制执行 LRU。缓存服务在生成失败、取消和只读访问时不发布目录，磁盘中不会出现 Raw/CFG/SIR/SourceAst。

## 13. CLI、工作台与关键交互

### 13.1 CLI 规格

现有命令逐步迁移到下列稳定表面；旧 `analyze --all` 保留为显式 debug/兼容路径，不再是打开项目和导出源码的前置条件。

```bash
arkreverse doctor
arkreverse profiles list
arkreverse import ./sample.hap --project ./sample.arkr
arkreverse index --project ./sample.arkr --baseline
arkreverse list files --project ./sample.arkr --json
arkreverse source --project ./sample.arkr --file SOURCE_UNIT_KEY
arkreverse disasm --project ./sample.arkr --function FUNCTION_KEY --offset 0 --limit 200
arkreverse search --project ./sample.arkr --text "request" --kind string
arkreverse xref --project ./sample.arkr --entity FUNCTION_KEY --direction incoming
arkreverse export --project ./sample.arkr --out ./export --format source --stream
arkreverse analyze-debug --project ./sample.arkr --function FUNCTION_KEY --keep raw,cfg,sir
arkreverse mcp --stdio
arkreverse verify --fixture calls/getter-order --profile dynamic-baseline
```

`doctor` 检查宿主、已装后端、库加载、协议、SQLite FTS5、自有测试样本和编译器可用性；没有编译器不阻止普通反编译，只关闭重编译/运行验收。

`--json` stdout 只输出一个完整 JSON 结果或显式 `--jsonl` 事件流，日志到 stderr。默认批量退出码：0 满足所请求能力；2 已产出报告但有部分/不支持结果；1 参数、项目或内部致命错误；130 用户取消。`--allow-partial` 可将批量部分结果视为 CI 成功，报告中的真实状态不变。

### 13.2 无头 MCP 规格

首版运行方式是本地 stdio：

```bash
arkreverse mcp --stdio --project-root /allowed/projects --access analysis-write
```

实现使用锁定版本的官方 `@modelcontextprotocol/server`，通过 stdio serving 入口协商兼容协议；官方 SDK 将 tools、resources 和 stdio/Streamable HTTP 分为明确的 server 能力与传输入口。[官方 TypeScript Server SDK](https://github.com/modelcontextprotocol/typescript-sdk/tree/main/packages/server)

工具与资源的边界：

- tools 负责有参数的查询、按需反编译、导入、导出和任务控制。
- resources 负责可重复读取的大文本，如最终 JS、Panda 反汇编页、诊断报告和 manifest。
- 单次 tool 结果默认不超过 256 KiB；超过时返回 resource URI、摘要和分页游标。
- `get_source` 可触发按需反编译，结果必须标明 `cache_hit | generated | queued`、质量状态和对应 resource URI。
- 写工具只在启动参数允许的项目根内工作；输入路径解析后必须位于授权根，符号链接和路径穿越按导入安全规则处理。
- `--access read-only` 只查询且按需结果不提交缓存；`analysis-write` 可更新已有项目的 baseline/code cache；`manage` 才开放创建、导入和导出。tool 请求不能提升启动时权限。
- stdio EOF、SIGINT 或客户端取消会传递到 job cancel；无法协作退出的 native worker 按现有 Supervisor 规则终止。
- MCP adapter 不暴露 `raw/cfg/sir` 文件路径，不允许客户端拼接内部对象路径。

资源模板使用稳定项目内部身份：

```text
arkreverse://project/{projectId}/manifest
arkreverse://project/{projectId}/source/{sourceUnitKey}
arkreverse://project/{projectId}/function/{functionKey}/disassembly
arkreverse://project/{projectId}/function/{functionKey}/diagnostics
arkreverse://project/{projectId}/job/{jobId}/report
```

资源读取仍经过 Application API 的项目会话与授权检查，URI 不是磁盘路径映射。不存在、已失效的缓存和旧 revision 使用结构化错误，不能悄悄切换到另一个分析版本。

首版不提供公网监听。后续 Streamable HTTP 必须先完成身份认证、每项目授权、请求并发、速率/空间配额、审计和跨请求 job 所有权，再单独立项；不能仅增加一个 `--port` 就视为可远程部署。

### 13.3 桌面信息布局

```text
┌ 项目 / 导入 / 搜索 / 导出全部 ───────────────── 后端与任务状态 ┐
│ 包与模块树       │ 源码 / IR / 反汇编 / CFG / 函数元数据         │
│ entry.hap        │                                              │
│ ├ 配置/资源      │ 阅读与定位区域；必要时左右分屏                │
│ ├ ABC            │                                              │
│ │ ├ 模块         │                                              │
│ │ └ 类/函数      │                                              │
│ └ 原生文件       │                                              │
├──────────────────┴──────────────────────────────────────────────┤
│ 引用 / 被引用 / 字符串 / 诊断 / 用户注释 / 当前任务              │
└─────────────────────────────────────────────────────────────────┘
```

树节点先加载摘要，展开时分页；不能一次加载十万个函数的源码模型。Monaco model 按页签引用计数管理，关闭页签释放大文本。大量节点的 CFG 按循环/区域折叠，显示截断提示和加载入口。

### 13.4 必须实现的交互契约

| 操作 | 行为 |
|---|---|
| 打开项目 | 先展示轻量基线；不隐式启动全应用源码恢复；基线缺失时任务可见且可取消 |
| 点击函数 | 立即显示原始摘要/已有缓存，缺失源码才排入高优先级任务 |
| 选中源码范围 | 查来源索引，高亮全部相关 PC/IR 节点；函数级关联显示提示，不随机跳单条指令 |
| 点击原始指令 | 展示对应零个、一个或多个生成位置；已消除/未生成指令保留解释 |
| 点击调用 | 确定目标直接跳；候选列表说明依据；未解析显示 callsite |
| 重命名 | 编辑 SymbolId overlay，检查作用域冲突、刷新引用与打印，并可撤销 |
| 查看不支持区域 | 显示具体操作、原始 PC（若有）、缺口原因和低级图 |
| 切换 profile | 创建新分析 run；保留历史结果，不覆盖原始信息 |
| 停止任务 | 显示 cancelling；收到实际终止/完成后更新终态 |
| 导出 | 展示将导出的文件类型、部分结果数量和外部依赖，确认输出路径后生成快照 |

产品界面使用“源码可用”“部分恢复”“仅反汇编”“版本不匹配”等可理解标签；高级详情再展示 raw/IR/pass 等术语。

### 13.5 桌面访问边界

设置 `contextIsolation=true`、`nodeIntegration=false`、renderer sandbox；preload 仅暴露第 11 节 API 的受限投影。Main 验证消息来源、项目归属和 schema，文件选择由主进程生成受限句柄。

工作台加载打包的本地 UI，不加载目标应用脚本；HTML/源码/字符串按文本转义。禁止 renderer 直接使用 shell、文件系统、SQLite 和后台执行方法。该设置符合 Electron 对进程隔离和 IPC 校验的建议。[Electron 安全文档](https://www.electronjs.org/docs/latest/tutorial/security)

## 14. 导出格式与结果示例

```text
export/
  manifest.json                    输入、profile、工具版本、质量汇总和文件 hash
  report.md                        人可读报告
  packages/<occurrence-id>/        包配置、条目树和资产引用
  modules/<module-id>/
    module.json                    模块身份、原始名、外部依赖、恢复状态
    source/<logical-path>.js        默认 source 导出的最终目录结构
    metadata/<logical-path>.arkm    紧凑来源、质量与跳转信息
    diagnostics.jsonl              未支持、部分恢复和失败摘要
  annotations.json                 用户批注及来源身份
```

文件名冲突和非法字符由稳定映射解决，manifest 提供原始名称。以事务快照锁定 run 和 overlay revision，导出期间的重命名不改变已开始的导出。`source` 格式不携带全应用反汇编、CFG 或 SIR；`analysis` 格式只导出用户明确选择或 debug 任务已经保存的诊断证据，不为了凑齐目录重新生成所有中间层。

报告必须有：根输入哈希与容器链、实际后端、枚举是否完整、带函数体实体总数、各质量维度分布、失败清单、关键诊断、外部模块、是否执行验证及其范围。

统计例子（纯示意）：发现 1,000 个实体，其中 900 个有函数体、100 个外部声明；枚举完整。900 个函数体中 700 个完成语义建模、100 个部分、50 个未分析、30 个导入失败、20 个超时。源码可表示数另算，不能把 700 直接写成“700 个运行等价函数”。

## 15. 代码文件结构设计

以下为**目标目录**。按阶段创建实际需要的文件，不在第一天生成所有空壳。测试与生产模块一一对应；接口实现文件负责业务逻辑，`index.ts` 只作公开导出。

```text
ArkReverse/
├── arkts-decompiler-design.zh-CN.md          原始调研，保留为背景
├── README.md                               产品入口、快速使用、支持矩阵
├── LICENSE / THIRD_PARTY_NOTICES
├── package.json / pnpm-workspace.yaml / pnpm-lock.yaml
├── tsconfig.base.json / eslint.config.mjs
├── CMakePresets.json / .gitignore
├── docs/
│   ├── arkreverse-system-design.zh-CN.md
│   ├── arkreverse-implementation-plan.zh-CN.md
│   ├── protocol.md                         从 schema 生成和补充的协议文档
│   ├── support-matrix.md
│   └── adr/                                重大设计变更记录
│       ├── 0001-process-boundaries.md
│       ├── 0002-origin-and-identity.md
│       ├── 0003-output-contract.md
│       └── 0004-headless-mcp-and-analysis-modes.md
├── packages/
│   ├── protocol/
│   │   ├── schemas/
│   │   │   ├── envelope.schema.json
│   │   │   ├── tagged-value.schema.json
│   │   │   ├── profile.schema.json
│   │   │   ├── raw-artifact.schema.json
│   │   │   ├── source-ast.schema.json
│   │   │   ├── function-result.schema.json
│   │   │   └── application-api.schema.json
│   │   ├── src/{generated,frame-codec,validators,errors}.ts
│   │   └── test/{frames,values,compatibility}.test.ts
│   ├── application/
│   │   ├── src/application-service.ts
│   │   ├── src/ports/{backend,store,index,printer,clock}.ts
│   │   ├── src/baseline/{baseline-service,catalog-writer,usage-writer}.ts
│   │   ├── src/decompile/{decompiler-service,session-pool,source-unit-planner}.ts
│   │   ├── src/decompile/{code-cache,workset,disassembly-provider,graph-provider}.ts
│   │   ├── src/batch/{batch-export-coordinator,dependency-batches,checkpoint}.ts
│   │   ├── src/project/{project-service,project-lock,migrations}.ts
│   │   ├── src/import/{import-service,archive-importer,package-model}.ts
│   │   ├── src/backend/{profile-resolver,worker-client,worker-supervisor}.ts
│   │   ├── src/jobs/{scheduler,job-machine,recovery,limits}.ts
│   │   ├── src/query/{function-query,search-query,origin-query,xref-query}.ts
│   │   ├── src/annotations/{annotation-service,naming-policy}.ts
│   │   ├── src/export/{export-service,manifest-writer,report-writer}.ts
│   │   ├── src/runtime/{node-host,electron-host}.ts
│   │   └── test/                           假 worker 与真实协议的服务测试
│   ├── storage/
│   │   ├── src/{artifact-store,atomic-writer,database,gc}.ts
│   │   ├── src/cache/{code-cache-store,metadata-codec,lru}.ts
│   │   ├── src/repositories/{entities,usage,source-units,code-cache}.ts
│   │   ├── src/repositories/{results,jobs,annotations,origins}.ts
│   │   ├── migrations/{001-initial,002-search,00x-on-demand-cache}.sql
│   │   └── test/{transactions,recovery,migrations}.test.ts
│   ├── printer/
│   │   ├── src/{printer-service,source-model-checker}.ts
│   │   ├── src/babel/{ast-adapter,symbol-emitter,span-aligner}.ts
│   │   ├── src/arkts/{writer,precedence,syntax-capabilities}.ts
│   │   ├── src/analysis/{ir-writer,disasm-writer}.ts
│   │   └── test/{literals,scope,origins,arkts}.test.ts
│   ├── source/
│   │   ├── src/{model,source-project,readable-source,extract}.ts
│   │   └── test/{source-project,class-inheritance,readable-source}.test.ts
│   ├── cli/
│   │   ├── src/main.ts
│   │   ├── src/commands/{doctor,profiles,import,index,list}.ts
│   │   ├── src/commands/{source,disasm,graph,search,xref}.ts
│   │   ├── src/commands/{export,analyze-debug,verify,mcp}.ts
│   │   └── src/{output,exit-codes,signal-handler}.ts
│   ├── mcp-server/
│   │   ├── src/{main,server,stdio,capabilities}.ts
│   │   ├── src/tools/{project,artifact,source,disassembly}.ts
│   │   ├── src/tools/{search,references,graph,export,jobs}.ts
│   │   ├── src/resources/{uri,provider,templates}.ts
│   │   ├── src/{errors,pagination,project-authorizer}.ts
│   │   └── test/{tools,resources,cancel,stdio,e2e}.test.ts
│   ├── desktop/
│   │   ├── src/main/{main,window,ipc-router,file-access}.ts
│   │   ├── src/preload/{index,bridge}.ts
│   │   ├── src/service/utility-entry.ts
│   │   ├── forge.config.ts
│   │   └── test/{launch,import,navigation,cancel}.spec.ts
│   ├── workbench/
│   │   ├── src/{App.tsx,api-client.ts}
│   │   ├── src/features/project/{ProjectTree,ImportDialog}.tsx
│   │   ├── src/features/code/{CodePane,DisassemblyPane,IrPane}.tsx
│   │   ├── src/features/graph/{CfgPane,CallGraphPane}.tsx
│   │   ├── src/features/search/{SearchPanel,ReferencePanel}.tsx
│   │   ├── src/features/diagnostics/DiagnosticsPanel.tsx
│   │   ├── src/features/annotations/AnnotationEditor.tsx
│   │   ├── src/features/jobs/JobPanel.tsx
│   │   ├── src/state/{project-state,selection-state,view-state}.ts
│   │   └── src/workers/graph-layout.worker.ts
│   └── corpus-runner/
│       ├── src/{main,fixture-loader,compile,execute,compare}.ts
│       ├── src/{trace-codec,minimize,metrics,report}.ts
│       └── src/adapters/{dynamic-toolchain,arkui-toolchain,static-toolchain}.ts
├── native/
│   ├── CMakeLists.txt / dependencies.lock.cmake
│   ├── include/arkreverse/
│   │   ├── model/{identity,raw_artifact,imported_graph,sir,source_ast}.h
│   │   ├── model/{origins,effects,diagnostic,result}.h
│   │   ├── backend/{raw_backend,graph_backend,capabilities}.h
│   │   └── pipeline/{pass,analysis_manager,context}.h
│   ├── src/common/{result,limits,hash,stop_token}.cpp
│   ├── src/protocol/{frame_reader,frame_writer,dispatcher,value_codec}.cpp
│   ├── src/worker/{main,session,request_queue,job_executor}.cpp
│   ├── src/archive/{main,archive_reader,entry_validator,budget}.cpp
│   ├── src/backends/abckit/
│   │   ├── {api_table,file_handle,graph_handle,error_adapter}.cpp
│   │   ├── {metadata_reader,entity_binder,graph_importer,origin_importer}.cpp
│   │   └── profile_factory.cpp
│   ├── src/backends/raw/
│   │   ├── {file_reader,entity_reader,instruction_reader}.cpp
│   │   └── {exception_reader,debug_info_reader,literal_reader}.cpp
│   ├── src/model/{sir_verifier,origin_graph,value_arena,graph}.cpp
│   ├── src/semantics/dynamic/
│   │   ├── {opcode_dispatch,constants,arithmetic,properties,calls}.cpp
│   │   ├── {objects,classes,environments,modules,exceptions}.cpp
│   │   └── {async,generators,opaque}.cpp
│   ├── src/semantics/static/               独立扩展阶段再创建
│   ├── src/analysis/
│   │   ├── {def_use,dominance,post_dominance,scc,loops,liveness}.cpp
│   │   ├── {effects,alias,types,environments,exception_regions}.cpp
│   │   └── {module_bindings,call_targets,summary}.cpp
│   ├── src/recovery/
│   │   ├── {region_tree,sequence,conditionals,switches,loops}.cpp
│   │   ├── {try_catch,finally_completion,irreducible_dispatch}.cpp
│   │   ├── {closures,module_recovery,async_machine,generator_machine}.cpp
│   │   └── {materialize_values,parallel_copies,scope_placement}.cpp
│   ├── src/recovery/arkui/{registry,component,state,build_tree}.cpp
│   ├── src/emit/{source_ast_builder,analysis_doc_builder,serializer}.cpp
│   ├── src/pipeline/{pipeline,pass_registry,analysis_manager}.cpp
│   ├── tests/{model,analysis,recovery,protocol,adapters}/
│   └── fuzz/{protocol_fuzzer,raw_adapter_fuzzer,sir_import_fuzzer}.cpp
├── profiles/
│   └── <verified-profile-id>/
│       ├── profile.json / isa.lock.json / capabilities.json
│       ├── semantics-coverage.json
│       └── recovery-rules.json
├── toolchains/
│   ├── manifest.lock.xml / dependencies.lock.json
│   ├── patches/<verified-profile-id>/
│   ├── adapters/                           集成进上游构建的 SDK 导出 shim
│   │   ├── BUILD.gn
│   │   ├── raw_adapter_c_api.h
│   │   ├── raw_adapter_dynamic.cpp
│   │   └── origin_side_table.cpp
│   └── recipes/<verified-profile-id>/      原样记录编译与运行 argv、环境白名单
├── tests/
│   ├── corpus/
│   │   ├── arithmetic/ effects/ control-flow/ exceptions/
│   │   ├── closures/ modules/ classes/ async/ generators/
│   │   ├── arkui/ static/ malformed/ packages/
│   │   └── manifest.json
│   ├── protocol-fixtures/{valid,invalid}/
│   ├── snapshots/                          展示快照，不充当语义 oracle
│   ├── e2e/                               CLI → 原生 → 打印 → 导出
│   └── performance/{manifest.json,baseline.json}
├── scripts/
│   ├── bootstrap.mjs / generate-protocol.mjs / generate-isa.mjs
│   ├── build-backend.mjs / package-backend.mjs / verify-backend.mjs
│   ├── check-boundaries.mjs / verify-locks.mjs
│   └── build-corpus.mjs / run-corpus.mjs / release.mjs
├── reports/{p0,corpus,performance}/          审核过的摘要可提交
├── artifacts/                              实际构建与测试输出，默认不提交
└── .github/workflows/{checks,native,corpus,desktop,release}.yml
```

树中 `{a,b}.ts` 表示分别创建 `a.ts`、`b.ts`，不是包含花括号的真实文件名。原始目录尚未初始化 Git；实施阶段再创建仓库配置和 CI，本次设计不假定这些文件已经存在。

### 15.1 构建目标与依赖

| 构建目标 | 包含 | 允许依赖 |
|---|---|---|
| `arkr-model` | 身份、SIR、AST、效果和来源 | C++ 标准库和小型基础工具 |
| `arkr-core` | analysis、recovery、emit、pipeline | arkr-model；不包含任何官方头文件 |
| `arkr-protocol` | framing、DTO 编解码、dispatcher | JSON 库、model DTO |
| `arkr-backend-<profile>` | worker、raw/AbcKit adapter | core、protocol、匹配的 adapter SDK |
| `arkr-archive` | 容器入口与预算 | protocol、libarchive；不链接 AbcKit |
| `@arkreverse/application` | 服务、调度与用例 | protocol + ports；具体 storage/printer 由 composition root 注入 |
| `@arkreverse/printer` | AST 输出 | SIR、自有输出模型、workspace 锁定的 TypeScript compiler；不依赖 application/desktop |
| `@arkreverse/source` | 源码工程模型、目录/类恢复、可读源码派生和函数源码定位 | 不依赖工作台、存储和 Node 文件系统；只消费显式输入契约 |
| `@arkreverse/workbench` | 交互界面与本地展示适配 | application、index、printer、sir、source；不拥有反编译语义规则 |
| `@arkreverse/desktop` | Electron 容器与 utility service | application、storage、printer、workbench |
| `@arkreverse/cli` | 命令行 composition root | application、storage、printer |
| `@arkreverse/mcp-server` | 无头 MCP composition root、tools/resources 和 stdio 生命周期 | 只依赖 application 的公开 API 与官方 MCP Server SDK；不依赖 desktop/workbench，不直接访问 SQLite |

`check-boundaries` 用 TS import 检查和原生 include 检查阻止逆向依赖。私有上游头只允许在 `toolchains/adapters` 和指定 backend 适配目录；核心测试用自有 SIR fixture，无需安装 OpenHarmony SDK。

### 15.2 文件职责的拆分尺度

按算法/语义族拆文件，不做一个几千行的 `decompiler.cpp`。一个 pass 有明确入口、guard、变换与测试；公共模型头不暴露实现细节。不要为每条 opcode 创建独立类，opcode family 使用表驱动 dispatcher 加共享 helper，便于同族 variant 验证。

`corpus-runner`、构建脚本同样用 TS/Node，业务实现语言保持 C++ 和 TS。上游构建本来需要的 Python/Ruby 属于工具链依赖，不将其扩散成新的核心业务层。

## 16. 正确性测试与验收体系

### 16.1 四层验证

| 层次 | 要验证的问题 | 通过含义 |
|---|---|---|
| V1 原始结构 | 所有可枚举实体是否被记录，边界/长度/偏移是否正确 | 能准确读取与定位，不能证明源码语义正确 |
| V2 模型与算法 | phi/def-use/边/handler/作用域是否满足不变量 | 模型内部一致，不能替代运行结果 |
| V3 语法与目标编译 | 输出是否符合选定语法，是否可被对应前端接受 | 语法/编译有效，可能仍有行为差异 |
| V4 行为差分 | 原始 ABC 与恢复后重编译 ABC 的可观察轨迹是否一致 | 只对已运行用例成立，不是全程序证明 |

原始反汇编与匹配的 `ark_disasm`/`abc2program` 对照；共享官方解析器时其独立性有限，补充手工构造的小样本边界和原始字节检查。文件格式的调试和实体结构以锁定源码为准。[ABC 文件格式](https://github.com/openharmony/arkcompiler_runtime_core/blob/master/docs/file_format.md)

### 16.2 Fixture 规格

每个 fixture 是可重复构建的源程序及记录：

```text
fixture.json
source/                         已知源代码和必要的最小模块/配置
inputs.json                     调用输入及初始环境
expected-trace.json             源程序预期的可观察行为
```

`fixture.json` 包含 ID、类别、语言目标、requiredCapabilities、compilerRecipe、工具链 hash、编译选项、运行时/宿主、可用平台、随机种子、超时、预期支持/降级状态和关联缺陷。生成 ABC、重编译源码、运行日志放 `artifacts/corpus/<run>/`，用 manifest 保留哈希；不强制把大二进制提交 Git。

### 16.3 行为差分执行

```mermaid
flowchart LR
    S["已知源程序 + 输入"] --> C["锁定编译器"] --> A["原始 ABC"]
    A --> R1["匹配 Ark 运行时"] --> T1["轨迹 A"]
    A --> D["ArkReverse"] --> O["恢复源码"]
    O --> C2["相同目标编译配置"] --> B["重建 ABC"]
    B --> R2["相同宿主和运行时"] --> T2["轨迹 B"]
    T1 --> V["事件级差分与归因"]
    T2 --> V
```

事件包括返回值、异常、输出、property/getter 调用、受控外部调用、模块可观察初始化顺序和异步事件顺序。使用 tagged value 序列化 NaN、-0、BigInt、UTF-16 与对象身份引用；对象 ID 按观察序列重编号，比较别名关系而非地址。

fixture harness 替换可注入的时钟、随机数和网络/设备 stub；不能替换的非确定性源显式标记 fixture 限制。不要按最终输出排序来掩盖顺序差异。异步测试使用事件和完成信号，避免仅比较随机墙钟延迟。

同一源码和工具链先验证原始 ABC 满足 expected trace；否则归因 fixture/工具链，不能记为反编译失败或偷偷跳过。ArkUI 状态更新需要框架宿主/设备测试；仅通过 JS VM 的用例不覆盖 UI 行为。

### 16.4 必测风险矩阵

| 组 | 最小必测项 | 主要验收对象 |
|---|---|---|
| 值 | -0/NaN/Infinity、BigInt、不同数值宽度、Unicode/NUL/孤立 surrogate、空洞数组 | tagged-value、常量与 printer |
| 效果 | getter 连续访问、toPrimitive、副作用参数、接收者、计算属性键、短路 | lowerer、effects、表达式 materialization |
| CFG | diamond、嵌套循环、多出口、switch fallthrough、无限循环、不可约区 | 支配/区域/dispatcher |
| SSA | 临界边、同块多边、phi 环、循环携带值、异常边状态 | parallel copies、活跃性 |
| 异常 | catch 内再抛、嵌套 handler、finally 覆盖返回、break/continue 经过 finally | EH 和 CompletionRecord |
| 环境 | 可变共享捕获、分支分配、循环每次新 cell、嵌套环境父链、TDZ | closure 和作用域布局 |
| 模块 | 实时绑定、别名导出、缺依赖、循环、同名模块、多 HAP/HSP | resolver、ModuleCell、模块导出 |
| 类 | 原型、super、构造返回、字段顺序、静态字段、私有字段 | class recovery；不支持者应明确降级 |
| 异步/迭代 | await rejection、finally、generator throw/return、iterator close、事件顺序 | 状态机规则 |
| ArkUI | 基础组件、状态读写、更新/释放、条件分支、相似但不应匹配的代码 | profile 规则和目标前端 |
| 包 | 多 ABC、重复名字、嵌套 APP、缺 HSP、异常路径、超大展开比 | importer 与完整清单 |
| 生命周期 | 连续开关文件、建图释放、取消、崩溃后重启、升级后打开旧项目 | worker/DB/发布 |

Test262 只选择与对应动态运行时支持集合相交的用例，记录排除原因；不能把运行时自身不支持的语言功能算进反编译通过率。[Test262](https://github.com/tc39/test262)。原生变异测试使用 libFuzzer 的覆盖反馈配合 sanitizer，重点保护处理损坏 ABC 的入口。[libFuzzer](https://llvm.org/docs/LibFuzzer.html)

### 16.5 指标和发布门槛

同时报告以下分母，拒绝只报“反编译成功率”：

- `decodeInstanceCoverage`：成功解码的指令实例 / 已知完整代码区中的指令实例；长度未知时同时报告未解码字节，不伪造总指令数。
- `semanticOpcodeCoverage`：已验证语义的 opcode variant / 该 profile 声明支持范围的 variant，附完整列表和 ISA 总数。
- `semanticInstanceCoverage`：具有已验证 handler 的实际指令实例 / 已成功解码实例；不得代替全输入覆盖。
- `sourceFunctionCoverage`：可生成所声明源码形式的函数体 / 全部已枚举有函数体实体，单列未分析/失败/超时。
- `behaviorPassRate`：已跑且通过的用例 / 计划执行的适用用例；skip/timeout/failure 分别列出。
- `originCoverage`：精确、区域、函数、未知来源的生成节点数和原始指令数，两个方向分开统计。

首期已声明支持集合内的必测 fixture 必须 100% 通过行为回归；允许降低支持范围，不允许把已知失败留在 verified 集合。真实样本要求清单无静默遗漏、状态与报告一致，源码覆盖只记录实测值，不能先承诺 90% 再用特选小样本凑数字。

### 16.6 CI 执行层次

| 时机 | 检查 | 预算目标 |
|---|---|---|
| 每个变更 | TS type/lint、协议正反例、原生核心单测、依赖边界、schema/生成代码同步 | 常规开发可快速完成，目标 10 分钟内 |
| 涉及语义/恢复 | 变更指令族用例 + 完整动态基础回归、目标编译、来源回归 | 使用预构建锁定工具链，目标 30 分钟内 |
| 定时构建 | 多配置语料、sanitizer、损坏输入、性能回归 | 时长按语料明确配置，不阻塞每次简单 UI 变更 |
| 发布候选 | 所有声明支持 profile/host、安装包、干净机器、项目升级/取消恢复 | 任一关键门槛失败不发布对应能力 |

快照用于阅读质量和输出变化审查；批准新的快照不能自动批准语义变化。发现错误先加能复现的 fixture，再修改 pass；禁止只更新期望输出掩盖回归。

## 17. 性能、资源约束与健壮性

### 17.1 初始基准与目标

以下均为**待测目标**，不是已测性能。基准机暂定 8 核 CPU、16 GiB 内存、NVMe SSD，Linux x86_64；记录精确硬件、OS、profile 和冷/热缓存条件。macOS 单独出基线。

| 测量项 | 样本前提 | 初始目标 |
|---|---|---|
| 项目已有基线打开 | 大型真实项目，不加载源码/全图 | p95 ≤ 2 秒 |
| 第一次包清单可见 | 100 MiB HAP，≤10,000 条目 | p95 ≤ 5 秒；不等待基线或源码分析 |
| 轻量基线可查询 | 50 MiB ABC，≤10,000 函数 | p95 ≤ 15 秒；目录、符号、继承和 Xref 可用 |
| 常规函数反编译 | ≤500 条指令、≤100 块，后端文件已打开 | p95 ≤ 1 秒；冷开文件另计 |
| 常规源码单元热缓存 | 最终 JS 与元数据已存在 | p95 ≤ 100 ms |
| Panda 指令首屏 | 已知 FunctionKey，返回前 200 行 | p95 ≤ 300 ms，不建立完整 CFG |
| 索引查询 | 100,000 实体，前 200 条 | p95 ≤ 200 ms |
| 视图来源定位 | 已缓存单函数映射 | p95 ≤ 100 ms |
| MCP 小粒度工具 | 本地 stdio，缓存命中，不含模型时间 | p95 ≤ 300 ms；响应超限改 resource/page |
| 取消任务 | 包含不可协作官方调用 | p95 ≤ 2 秒回收工作进程 |
| 内存 | 默认 2 analysis worker 的中等项目 | 原生总 RSS ≤ 4 GiB；超额降并发/终止当前大任务 |

每个类别用固定样本集，至少测 20 次记录 p50/p95/max，不混合冷启动和热缓存。大型应用吞吐与峰值内存单独记录，不能用单函数 p95 推算全部分析时间。HwWallet 与 Huawei Browser 额外记录旧 10 阶段流水线和新架构的：导入到基线可用、代表文件首次/再次打开、全量导出、峰值 RSS、最终项目体积。没有实测前不在产品文案承诺倍数。

### 17.2 算法与输入额度

单函数初始上限：100,000 原始指令、10,000 基本块；超过进入 large-function 受限路径，保留反汇编，用户可提高额度。图 pass 最大迭代次数、递归深度和节点扩张率有独立限制，重写最多扩张 2 倍作为初值；超限回滚候选并保留低层结果。

来源集合采用共享/intern 集合与区间压缩，避免节点复制导致指数膨胀；图查询返回区域切片。引用目标集合超过 32 个时转为多目标摘要或 unknown，保持保守性而不是截断后声称完整。

工作进程隔离主要提供崩溃、超时和生命周期边界，**不等于操作系统级安全沙箱**。发行包按宿主验证实际可用的资源限制；不能宣称普通子进程已经限制全部文件/网络访问。目标程序运行只进入另外的 fixture runner，并按受控环境策略执行。

### 17.3 错误隔离与日志

- 文件结构损坏、后端不匹配、未知语义、恢复失败、printer 失败、资源超限分不同诊断码。
- 单个函数失败不打断整个已枚举文件；根容器损坏到无法枚举时明确停止该输入。
- worker 崩溃保存 exit code/signal、最后已完成阶段、版本与输入 hash；源码和字符串默认不进入遥测或外传日志。
- 日志携带 projectId/jobId/attemptId/functionKey；默认本地轮转，支持用户导出诊断包。
- 后端只处理内容对象，内核内置审查过的 pass；不运行 profile 中的任意脚本或从输入加载的插件。

## 18. 构建、后端分发与升级

### 18.1 后端包格式

```text
arkreverse-backend-<profile>-<os>-<arch>/
  manifest.json                      buildId、能力、文件 hash、ABI、最小宿主
  bin/arkr-backend[.exe]
  lib/                               实际依赖库；固定相对查找路径
  profile/                           ISA/规则/能力的锁定描述
  notices/                           许可证与来源说明
  selftest/                          小型可再分发 ABC + 预期摘要
```

Archive worker 随应用基础包发布，独立升级版本；后端包按需安装，可离线导入。下载功能后续实现时从维护的 registry manifest 读取 artifact hash 和签名信息，验证后安装到版本化新目录，不覆盖正在使用的包。商业 SDK 二进制不默认随包分发；需用户提供时只引用其路径与哈希，并明确哪些验证能力因此不可用。

核心版本和 profile 是多对多构建关系，但兼容集合由 manifest 限定。升级后端后保留旧包直到没有项目 run 引用或用户清理，便于复现历史结果。

### 18.2 Native Node 模块的发行处理

`better-sqlite3` 分别针对 CLI 的 Node ABI 和桌面的 Electron ABI 构建，不能直接复制开发机 `node_modules`。构建流程使用固定运行时和对应 rebuild，干净安装测试实际打开 SQLite、检查 FTS5、写入/恢复事务。该依赖本身也要求为 Electron 等宿主处理二进制兼容问题。[better-sqlite3 故障排查](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/troubleshooting.md)

桌面使用 Electron Forge 组织 package/make 流程；签名、公证、平台依赖和自动更新另有明确发行任务，不依赖 IDE 环境。[Electron Forge](https://www.electronforge.io/)

### 18.3 开发命令契约

实施阶段根 scripts 应提供以下入口；当前不宣称这些命令可运行：

```bash
pnpm install --frozen-lockfile
pnpm protocol:generate
pnpm check
pnpm native:configure --profile dynamic-baseline
pnpm native:build --profile dynamic-baseline
pnpm test:core
pnpm corpus:build --profile dynamic-baseline
pnpm corpus:run --profile dynamic-baseline
pnpm cli -- doctor
pnpm desktop:dev
pnpm backend:package --profile dynamic-baseline
pnpm release:verify
```

`native:*` 脚本先验证上游 SDK 已存在且 hash 正确，缺失时给出 `toolchain:fetch/build` 的明确步骤。普通 `pnpm install` 不暗中下载整个 OpenHarmony；CI 缓存按 manifest/host/build flags 键管理。

## 19. 风险、决策门与扩展边界

| 风险 | 最早检测点 | 处置与停止条件 |
|---|---|---|
| AbcKit 无法稳定构建或依赖过大 | P0 首周 | 固定上游构建矩阵，尝试最小 SDK 导出；2 周内无法证明则停止承诺源码版，继续原始视图并专项评估 |
| 原始函数或 PC 无法关联 | P0 | 实体不唯一则禁用该函数源码绑定；PC 不精确则降来源精度；需要精确异常位置的规则关闭 |
| 异常/catch-phi 数据不足 | P0 特征样本 | 最小 adapter 补充；仍不足时 v0.1 保留 CFG，不能用普通边伪装异常恢复 |
| 商业 SDK 与开源版本差异 | 新 profile 接入 | 使用实际 SDK 产物独立验收；不从品牌/API level 推导通过 |
| 动态副作用导致错误简化 | P2 | 默认 materialize，补反例回归；宁可降低可读性也不省略行为 |
| ArkUI lowering 更新 | 独立扩展线 | fixture 与规则锁版本；未知模式保持展开形式 |
| 静态后端能力不足 | 静态 P0 | 仅开放实测的原始和类型展示；独立排期，不拉低动态主线稳定性 |
| 大文件内存/崩溃 | P1 起持续 | 流式原始枚举、函数粒度调度、进程预算、结果分块和超时隔离 |
| MCP 导致重复内核或绕过权限 | 无头入口开发 | MCP 只适配公开 Application API；stdio 首发；项目根授权和 schema 验证；禁止直接 DB/内部路径访问 |
| 按需模式导致首次点击延迟 | 新交互流水线 | 源码单元缓存、入口/邻域有限预取、可见进度；不退回隐式全量分析 |
| 全文源码搜索触发巨大任务 | 搜索接口迁移 | 区分符号/字符串/Xref 与源码全文；后者显式渐进、可取消并显示覆盖范围 |
| 依赖更新破坏打印/IPC | 每次依赖升级 | lock、契约测试、重解析和范围回归；明确迁移版本 |
| 排期扩大为完整 IDE/机器码工具 | 每阶段验收 | 按 1.2 版本边界排期；新能力先写目标、fixture 和退出标准 |

### 19.1 已作出的工程决定

1. 本地工具，桌面、CLI 和无头 MCP 共用应用服务与反编译核心；首版 MCP 使用 stdio，不先建设远程服务。
2. 优先官方读取/建图，自有反编译语义内核；不从零构建通用编译基础设施。
3. 原始身份不可变、分析运行版本化、用户 overlay 独立。
4. 按 profile 进程隔离，C++ 官方 API 串行，跨进程并行。
5. 保守效果模型先行；正确性与降级比源码美化优先。
6. TypeScript compiler 只打印已恢复 JS/TS 目标 AST，ArkTS 使用受限 writer 和匹配前端验证。
7. 每项 verified 能力绑定具体 fixture 与工具链；失败不是空源码。
8. GUI 和无头入口是同级 adapter；任何语义能力必须先在无 UI 的 Application/Decompiler API 可用。
9. 正常模式只持久化轻量基线、最终源码和紧凑映射；Raw/CFG/SIR 全量物化降为 debug/兼容能力。
10. 交互式按需反编译与流式全量导出共用核心，但采用不同调度和缓存策略。

### 19.2 必须由 P0 实测才能决定的事项

目标 SDK/开源工具链的确切修订；最小链接依赖；首发宿主组合；来源精度上限；异常和捕获信息的可用性；本地资源额度的合理值；每种目标语言可用的编译/运行命令。

这些待定项都有配套实施任务和停止条件。它们不是把整体选型重新留给开发者决定，也不应被写成已验证结论。

## 20. 需求与设计位置对照

| 用户要求 | 本文位置 | 可直接用于开发的产物 |
|---|---|---|
| 软件系统架构 | 3–5、11–12、18 | 选型、逻辑/进程视图、依赖方向、服务和部署规格 |
| 总体框架视图 | 4、11.5、13.2、16.3 | 总体图、进程图、任务状态图、布局和行为验收图 |
| 组件与功能边界 | 5–10、13 | 18 个组件输入输出、责任、禁止耦合和失败路径 |
| 核心实现细节 | 7–10 | 后端接口、数据契约、14 个 pass、算法和恢复 guard |
| 代码文件结构 | 15 | package、原生模块、工具链、测试和构建目标 |
| 实现步骤 | 配套实施计划 | P0 到发布的任务编号、依赖、负责人角色、工时与验收 |
| 无头 MCP 与 AI 调用 | 1.1、4、11、13.2、15、ADR-0004 | stdio MCP、工具/资源边界、分页/取消、项目授权与独立 package |
| 大型项目按需/流式处理 | 4.4、8、9.1、12、17、ADR-0004 | 轻量基线、临时工作集、最终代码缓存、流式导出与性能基准 |

开发启动入口是配套计划中的 **T01–T09**：先得到一个可复现的后端实验和证据报告，再推进 P1/P2 的产品能力。
