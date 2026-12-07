# ArkReverse 当前架构与代码导览

本文根据 2026-11-13 工作区的源码、包依赖、原生构建条件和实际入口重新梳理。不使用历史设计或阶段验收的完成声明推导现状。它描述现在的实现，不是下一轮重构规划，也不承诺完整还原原源码。

日常开发先读本文，再沿列出的入口进入代码。历史记录只在追查具体变更时按需查阅。

## 1. 产品组成与运行边界

ArkReverse 是一套以 `.arkr` 项目为中心的鸿蒙应用静态分析工具。当前产品版本为 0.4.0。TypeScript/Node 实现项目、查询和反编译编排；C++ 工具读取 Panda ABC；Electron 提供 macOS 和 Windows 桌面容器，工作台由本地网页实现。Linux 发行包通过 CLI 和 MCP 提供无头分析。

```mermaid
flowchart TD
    GUI[Electron 主进程 / preload / 网页工作台] --> WEB[workbench 本地 HTTP 服务]
    WEB --> APP[application 项目与分析服务]
    CLI[CLI 命令] --> APP
    MCP[MCP stdio / Streamable HTTP] --> APP
    APP --> STORE[storage 内容对象与项目状态]
    APP --> INDEX[indexer SQLite 索引和批注]
    APP --> CORE[abckit → sir → recover → printer → source]
    CORE --> RAW[C++ 原始 ABC 读取进程]
    RAW --> ABC[ABC 文件 / 官方运行时库]
```

CLI 和 MCP 独立运行，共用应用服务、项目格式和索引。平台层提供原生读取器和版本配置。macOS arm64 支持 Raw 与 AbcKit Graph；Linux x64 和 ARM64 的无头运行包提供 Raw，按需构建函数 CFG、生成 JS 伪代码及查询 Panda 指令。具体运行方式见 [Linux 无头运行与部署](LINUX-HEADLESS.zh-CN.md)。

## 2. 仓库结构与包职责

| 路径 | 当前职责 | 主要边界 |
|---|---|---|
| `packages/protocol` | 项目/分析身份、质量状态、源码结果、位置与协议帧契约 | 定义可跨入口传输的数据，不执行反编译 |
| `packages/ingest` | HAP/APP/HSP/ZIP/目录检查、归档条目读取、资源索引解析 | 不负责字节码控制流与源码恢复 |
| `packages/abckit` | ABC 头、原始/图读取适配、随机访问进程、字节码 CFG、版本 profile 和语义目录加载 | 包名沿用 abckit，当前按需主线主要使用 raw 后端及字节码 CFG |
| `packages/sir` | 值与操作表示、SSA、图分析、效果、环境/初始化分析、调度、区域归约基础 | 图事实与语义基础；不直接提供项目和用户接口 |
| `packages/recover` | 模块/类/函数上下文、绑定与导入事实、创建计划、表达式及控制流输出决策 | 决策仍包含局部模式与保留边界，并非完整语言恢复器 |
| `packages/printer` | 根据 SIR/恢复计划构造 TypeScript AST；生成底层 JS、运行辅助机制、来源范围 | 实际还承担部分输出能力检查和运行时构造，职责超过纯文本打印 |
| `packages/source` | 源码单元目录、类/函数组织、名称、可读 AST 整理、最终文本 | 有直接事实输入，也保留旧字符串输入和辅助调用识别路径 |
| `packages/storage` | 不可变内容对象、项目文件、原子替换、锁、运行记录、代码缓存 | 不包含 SQLite 查询语义 |
| `packages/indexer` | SQLite schema/迁移、紧凑基线实体和引用、历史分析表、批注、映射包 | 声明包名为 `@arkreverse/index`，目录名为 indexer |
| `packages/application` | 导入、项目会话、按需源码、索引、资源、导航、搜索、导出、任务与旧项目迁移 | 对外核心服务；连接多个底层包，不能把所有源文件都视为同一条主流程 |
| `packages/workbench` | 本地 HTTP API、项目目录适配、桌面任务管理；`web/` 为原生 JS/CSS 界面 | 通过 application 使用核心服务；仍支持旧分析目录 |
| `packages/desktop` | Electron 生命周期、文件对话框、菜单、项目库、preload、分析 utility 进程、打包 | 不实现另一套反编译算法 |
| `packages/cli` | 命令解析、文本/JSON 输出、调用项目服务与调试入口 | `main.ts` 同时处理常规命令与底层诊断，文件较集中 |
| `packages/mcp-server` | stdio/HTTP 传输、工具/资源、共享服务状态、任务、上传下载与权限边界 | 多连接共享进程；没有完整多租户身份和用户配额体系 |
| `packages/result` | 分析结果契约、生产结果封装和校验 | 主要用于分析/调试结果链，常规按需源码有独立结果契约 |
| `packages/corpus` | 受控源码/原生执行语料与轨迹比较 | 开发验证设施，不是桌面反编译的前置阶段 |
| `native` | 原始读取、Abckit 图读取及版本探针 | 依赖官方头文件/运行时或已准备 SDK |
| `profiles` | registry、各 ABC 版本的语义/能力/兼容与构建身份 | 版本选择须实际匹配 profile，不能仅根据范围接受任何版本 |
| `fixtures` | 小型受控源码、固定编译产物与必要的输入数据 | 不包含真实应用源码；部分目录保留编译时原路径以复现产物 |
| `scripts` | 构建、生成、诊断、打包和工具链操作 | 不再以历史阶段脚本串联日常开发 |
| `archive` | 已冻结的旧设计、路标、验收程序和记录 | 不参与正常构建、测试和发行；默认 `rg` 搜索排除 |

依赖方向由各包 `package.json` 与 `scripts/check-boundaries.mjs` 控制。主要核心方向为 `abckit → sir → recover → printer`；`source` 依赖 protocol 和 TypeScript，以结构化输入连接高层结果；application 同时依赖这些包完成编排。依赖声明合法只说明包边界合法，不证明包内没有重复语义判断。

## 3. 三条实际执行链

### 3.1 导入与建立目录/索引

主要入口：`application/src/lightweight-project-preparation-service.ts` 的 `LightweightProjectPreparationService.prepare`。

1. `ProjectImportService` 检查项目写入状态和输入身份。
2. 原 HAP/ABC 存入内容对象库。归档输入按条目提取 ABC，记录父子 occurrence，检查不支持的加密输入。
3. `doctorAbcProfile` 检查 ABC 版本、profile 与后端可用性。
4. `LightweightCatalogService` 读取记录目录和模块表；`recoverCatalogContext` 预读取模块初始化函数的类、创建和环境事实。
5. 存储源码目录和紧凑恢复上下文，发布 `.arkreverse/headless-context.json`。此时发送 `ready`，目录可以先于索引开放。
6. 默认 `indexBaselineV2` 逐函数建立紧凑全局索引：保留原始操作数引用，临时构建 CFG/SSA 关联调用目标，并记录未解析调用。每批引用与函数检查点在同一 SQLite 事务提交；`buildIndex:false` 可以只准备目录。

这里的“轻量”指不提前生成全应用源码和多套中间快照。目录阶段仍有全应用枚举及初始化函数读取；索引阶段仍扫描函数。它不是只解压文件。

### 3.2 打开一个源码文件

```text
HeadlessProjectSession.getSource / getFinalSource
  → SourceViewService
  → DecompilerCodeCacheService
  → DecompilerSessionService.decompileSourceUnit
      → 按目录定位当前源码单元的函数
      → AbcRandomAccessSession.readFunction
      → buildBytecodeCfg / validateBytecodeCfg
      → importRawCfgFunction → buildSir → lowerSir → planLoweredSir
      → 补齐当前单元恢复上下文
      → readable-js: generateReadableUnit
        low-level-js: printJavaScriptApplication
  → 最终 SourceResult：文本、函数状态、符号、诊断、来源
```

`getFinalSource` 可以直接命中最终视图；`getSource` 还返回较完整的生成结果。项目级注释、重命名和版本身份参与结果选择。源码默认按单元生成，而不是每次打开文件都重新处理整个应用。

当前单元的函数及其 SIR/AST 在生成期间保存在 `DecompilerSessionWorkset`，结束释放。目录/恢复上下文可以全局驻留；导出 worker 也持有自己的上下文。因此当前内存模型是按单元工作集加共享元数据，不是严格固定内存上限。超大单元、全目录 JSON 和并发 worker 仍可能占用较多内存。

### 3.3 批量导出

`StreamingSourceExportService` 规划源码单元及依赖批次，使用有界 worker 和原生随机访问会话。每个文件独立写出，保存文本/元数据摘要和导出检查点；恢复时校验已完成文件。线程处理 256 个单元后回收。

导出仍使用统一源码生成服务，但调度、上下文切片和缓存写入策略是单独实现。它与桌面“打开文件”共享算法，不代表共享同一个进程或完全相同的生命周期。

旧的 `ProjectAnalysisPipeline`、分片脚本、`WorkerSupervisor` 与 `ProjectExportService` 仍提供全量/调试和旧项目能力。CLI 的 `analyze-debug` 显式进入旧全量管线。不能把该管线的资源监控、断点能力自动归到所有按需请求上。

### 3.4 任务和进程的实际分工

| 组件 | 所管理的工作 | 生命周期边界 |
|---|---|---|
| `LightweightWorkbenchTaskManager` | 当前桌面项目的一次导入/目录/索引任务 | 活动进度在内存，历史来自项目 runs；重试重新准备目录并复用匹配索引检查点，不是逐条指令续跑 |
| `TaskScheduler` | 进程内请求队列、优先级和并发 | 自身不是持久作业数据库，不会自动恢复进程内计算 |
| `McpJobRegistry` | MCP 导入、搜索、导出等后台工作 | 可在托管数据目录保存任务状态；与单个 HTTP 连接分离 |
| `StreamingDecompilerWorkerPool` 及其内部 worker 客户端 | 全量导出时的源码单元生成 | 有界调度、取消、工作线程回收和导出检查点 |
| `AbcRandomAccessSession` | 同一个 ABC 的原生读取会话 | 子进程、请求/响应、超时、分页和关闭；`readFunction` 最终仍组装该函数指令 |
| `WorkerSupervisor` | 旧全量管线的独立进程工作项 | 持久尝试、重试、超时及 RSS 采样；不覆盖以上全部入口 |

修改任务行为时先确定进入了哪一个管理器。项目 run、MCP job、原生请求和导出检查点是不同层的身份，不能互相当成同一个“任务”。

## 4. 反编译核心的数据与实际职责

| 表示/事实 | 关键代码 | 当前含义 |
|---|---|---|
| 原函数实体与 PC | `abckit/entity-key.ts`、`raw-model.ts`、`raw-random-access.ts` | ABC 内容身份、原始实体和指令位置，是定位依据 |
| 字节码 CFG | `abckit/bytecode-cfg.ts` | 根据分支、异常表等建立基本块和边 |
| SIR | `sir/model.ts`、`import-raw-cfg.ts`、`sir.ts`、`lower.ts` | 值、操作、Phi/CatchPhi、效果、来源和图修订身份 |
| 图分析与调度 | `sir/analyze-cfg.ts`、`schedule.ts`、`structure.ts`、`ast-builder.ts` | 支配/循环、值是否物化、边复制与初始结构计划 |
| 恢复上下文 | `recover/context.ts` | 模块导入导出、函数创建、类缓冲、字面量和父类证据 |
| 环境和初始化 | `sir/analyze-environments.ts`、`analyze-initialization.ts` | 操作位置的环境候选栈、槽位与是否已初始化；两项分析共享异常传递规则，仅从实际可能抛错的操作传播异常事实，未知操作仍传播未知状态 |
| 绑定事实 | `recover/bindings.ts`、`import-bindings.ts` | CellId/BindingId、读取/写入替换、声明、守卫删除、保留存储桥接、导入读取事件 |
| 单元创建计划 | `recover/unit-creation-plan.ts` | 声明次序、内嵌函数、类/成员引用与必须保留的运行时创建 |
| 运行时环境依赖 | `recover/runtime-environments.ts` | 创建放置决定后，根据未恢复访问、逃逸环境、未知协议和保留创建追踪依赖；没有运行时消费者的函数省去环境操作和桥接 |
| 函数输出计划 | `recover/source-plan.ts`、`control-flow-plan.ts`、`expression-plan.ts` | 按函数和图修订生成发射决策，区分直接生成、由其他操作或声明承接、值替换、仅声明与省略 |
| 可读 AST | `source/readable-source.ts`、`readable-transforms.ts` | 组织类/函数、转换 ABI、重新整理复制/条件/调用/字面量/尾部和声明 |

早期调度对抛错、调用、分配身份和跨块读取保守物化；跨块内联主要允许已确认占优的不可变叶子。它不等于最终只能生成这些临时量，后面的 AST 整理还会尝试原位合并。

可读路径的区域结构主要由 `sir/region-workgraph.ts` 归约，包含正常、异常和迭代器/清理相关处理；有预算及不能归约的局部或整函数退回边界。底层 JS 仍保留原有结构策略。异步协议由 recover 分析，再被环境、控制流和 printer 消费；未知生成器协议不自动转换成 async/await。

迭代器合成出口携带目标区域和后续去向，普通区域规划和打印器据此处理跳转。语义路径的 `try/finally` 由 SIR 区域规划生成，兼容生成保留原有 AST 规则。printer 将操作来源和可用语义事实挂接到瞬态 AST。节点复制或跨块移动会使位置相关事实失效。已确认仍在同一异常域的移动可以保留异常域事实，PC 来源始终保留。

`generateReadableUnit` 先恢复绑定和创建计划，再计算运行时环境依赖，构造函数体 AST 并交给 source 组织。source 的 `DirectReadableInput` 可以消费明确创建事实；旧输入仍走 `ReadableScopePlan`。捕获放置失败时逐步保留相关原始读写，每次重建必须严格减少原生替换数，直到放置稳定。不能取得进展、直接消费者异常、最终 AST 无效或函数正文缺失时仍可能整体回退；不能把这些兜底描述为已经移除。

Move/Phi/CatchPhi 来源通过 `recover/value-origin.ts` 的工作队列传播，成员证据使用单一生产者事实，导入检查保留不同读取事件集合。共享节点不按路径重复展开；没有来源的环、缺失输入和冲突来源保持未知。

类创建计划区分可提前放置的声明与必须在原操作处生成的类表达式。后者在原位置求值父类并建立唯一类对象；成员定义只能在求值顺序可证明保持时移入类体。派生构造器保留独立的未初始化 receiver 存储，父类构造返回后再更新捕获；固定参数、展开调用及默认转发按各自语义恢复，构造器形式参数数量来自类创建证据。声明位置、类表达式和描述符的实体身份继续进入符号与导航结果。仍保留运行时创建的情况会作为源码诊断返回，函数已生成并不代表所有关系已经恢复。

模块恢复上下文保存初始化器中“导出槽 → 真实函数/构造器”的紧凑声明事实。`source/module-bindings.ts` 统一追踪本地导出、别名及转导出，供源码符号、父类关联与基线索引消费；旧上下文只有名称证据时返回候选关系。

## 5. 为什么仍会出现辅助调用

当前已知语义同时存在三种表示：SIR 操作、recover 的表达式/事实、TypeScript AST。没有一个覆盖全部模块/捕获/异步语义的独立高层语言模型；部分语义在 AST 中仍表现为 `__ark_*` 调用。

- **导入：** `recover/import-bindings.ts` 建立绑定与读取事件。普通导入的初始化检查可以跨越纯分支融合，但要求读取后的所有正常路径都到达同一检查，途中无可观察操作、提前退出或循环，读取与检查的异常保护一致。读取仍保留在原位置。惰性导入不会据此提升为提前导入；未确认读取使用描述符，因此标准 import 与正文辅助读取仍可能同时出现。
- **捕获：** 恢复出的普通变量与未迁移消费者通过原环境槽访问器共享存储。只有没有运行时消费者的函数才省去环境操作和桥接；保留创建可能执行原始注册函数体，必须保留其所需环境，不能只根据可读正文里是否存在槽读取决定。
- **类/初始化：** `planUnitCreations` 对动态身份、多创建点、反射或不符合声明放置条件的创建保留运行时表达。只有模块写槽可由同一声明承接，且能排除提前读取、重入和循环依赖时才省略。被省略操作的 PC 仍可定位到对应声明。
- **表达式：** source 在现有 AST 整理中继续合并方法调用和字面量构建，包括满足接收者稳定条件的计算属性调用，以及纯占位字面量之后的首个私有异常路由赋值。getter、保存的方法快照、部分初始化和异常时机仍约束合并；未匹配或边界不明确时调用保留。因此源代码外形仍会影响部分后续规则。

不能把所有辅助调用都解释成信息不足，也不能全局删除。它们混合了真实未知、当前算法边界、底层协议和未完成的高层表达。当前函数状态“generated”和语法检查“valid”只证明有生成结果，不证明自然、完整或与原源码一致。

## 6. 项目存储、索引、缓存和批注

`.arkr` 是目录。`storage/project-store.ts` 和 `application/project-service.ts` 定义其生命周期：

```text
example.arkr/
  project.json                    项目身份、设置和版本
  state.json                      内容对象与出现位置登记
  project.lock                    写会话锁
  objects/sha256/xx/<digest>       原始输入与紧凑事实对象
  runs/                           持久分析运行记录
  index.sqlite                    基线/历史索引、引用、批注等
  code-cache/                     可删除的生成代码与最终视图缓存
  .arkreverse/headless-context.json
  tmp/ logs/ exports/ migration-backups/ overlays/
```

内容对象按摘要复用，occurrence 另行记录在不同归档位置的出现。项目状态和对象提交使用原子写入机制；SQLite 维护自己的事务和 schema 迁移，两者不是一个覆盖整个导入的分布式事务。

索引同时保留旧分析表与紧凑 `baselines` / `baseline_entities` / `baseline_strings` / `baseline_usages`。引用位置采用打包表示，源码映射还有独立 pack。动态调用不一定能得到唯一目标；调用图和引用须保留确定性/候选含义。

基线策略版本 3 增加独立于 JS 文本的 SSA 引用构建，关联函数值、模块槽、转导出、命名空间成员、类实例与继承方法。函数创建关系 `function` 与实际 `call` / `construct` 分开；未知调用以空实体目标和原始 PC 留存。结构性导入/导出按所属模块隔离绑定身份，关联实际实体；模块表序号不能展示成字节码 PC。

查询返回索引扫描状态、目录/策略是否匹配及 `requiresReindex`；旧策略或目录不匹配时不再宣称 `scopeComplete`。调用图先按关系、确定性和有效目标筛选，再施加数量限制，查询所有活动基线；双向遍历不能重复累计同一条边的位置。GUI HTTP 和 MCP 传递扫描覆盖与动态分派边界。扫描完整仍不代表动态分派完整。流程、验证数据和未覆盖场景见[交叉引用构建审计](XREF-PIPELINE.zh-CN.md)。

已有轻量项目可用 `pnpm cli reindex --project /absolute/path/app.arkr` 从内容对象库中的原始输入重建，保留实体批注。重建前须关闭占用该项目写锁的桌面会话；仅重启或打开源码不会补齐旧数据库。核心源码缓存与最终视图另有构建标识，不能以源码缓存刷新替代引用重建。

核心生成缓存与最终视图缓存是两层派生数据。身份涵盖 ABC/基线、包上下文、恢复/打印/视图构建身份、模式和重命名覆盖。修改恢复规则时必须遵守现有缓存/profile 身份机制，避免旧结果继续显示。

用户重命名和批注保存在索引中，通过 AnnotationService 叠加，不改原 ABC。源码位置属于对应文本版本；可读位置可能是区域映射，不能当作每个字符与单条指令精确对应。

## 7. 桌面、CLI 与 MCP

桌面主进程负责系统菜单、原生文件选择、项目库和窗口；preload 暴露受限 IPC；utility 子进程运行 workbench HTTP 服务及核心服务。网页负责源码树、标签、显示、导航、资源和任务。`workbench/server.ts` 还适配旧分析目录，存在新旧查询分支。

CLI 常规命令包括项目创建、导入、文件列表、源码、Panda 指令、导出、搜索、引用、状态与清理；底层 `abc ...` 和 `analyze-debug` 用于诊断。CLI 是命令行，不是 TUI。

MCP 由 `server.ts` / `tools.ts` / `investigation-tools.ts` 注册能力，使用 application 的项目会话。提供项目打开/关闭、导入、源码/指令/CFG、搜索/引用、包文件/资源、批注、导出、任务及清理等工具。长结果可通过 MCP resource 返回。

- 自用 stdio：没有托管数据目录时允许调用者指定本地项目路径，不强制固定分析根目录；显式根目录约束仍有效。
- HTTP：`McpServiceRuntime` 共享项目、任务队列、上传对象和导出；MCP 连接会话与后台任务生命周期分离。
- 权限模式有只读、分析写入和管理。托管目录、允许根目录、进程级队列上限已经存在；用户身份、逐用户隔离和配额不是当前实现的一部分。

## 8. 当前结构性问题

以下是根据现有代码识别的维护边界，不是新一轮里程碑或完成承诺。

| 问题 | 当前证据与影响 |
|---|---|
| 高层语义分散在多个阶段 | recover 决策、printer 能力检查/source 辅助识别共同决定最终表示；某阶段转换的事实未必足够约束其他阶段 |
| 局部模式承担通用恢复责任 | 导入检查已支持跨纯分支；调用和字面量合并仍依赖安全的求值顺序及局部结构，复杂组合可能保留支架 |
| 已知与未知表示混合 | 同一个文件可同时有原生 import/变量和运行时描述符/槽桥接，后续整理更复杂 |
| 保留边界仍可能扩大 | 捕获放置先局部重试；不能收敛、直接消费者异常、最终 AST 或函数范围失败仍可触发整体回退 |
| 多套图事实需要同步 | 原始 SIR、结构规划和改写后 AST 分别分析效果/绑定；不能默认一次分析永久有效 |
| 新旧项目链并存 | 两套目录、索引/查询及任务适配仍在运行，不能只根据类名推断主流程 |
| 个别文件职责集中 | CLI main、index-service、javascript-adapter、workbench server 承担较多分支；修改应先确认具体入口和消费者 |
| 内存与规模边界未统一 | 当前单元工作集、全局元数据和多 worker 共同占用；无统一强内存预算 |
| 质量状态偏向可用性 | 已生成、来源存在、语法合法均不能独立说明可读程度或语义等价 |
| 平台抽象尚未兑现多平台交付 | JS 服务可无 GUI 运行，但原生构建和桌面打包仍有明确 macOS arm64 条件 |

## 9. 修改代码时从哪里开始

| 任务 | 首先进入 |
|---|---|
| 导入失败、目录缺失 | lightweight-project-preparation-service → lightweight-catalog-service → abckit/raw-random-access |
| 某个方法生成失败 | decompiler-session-service 的阶段失败 → SIR 导入/降级 → printer 能力诊断 |
| 函数结构不自然 | recover/control-flow-plan → sir/region-workgraph → source/readable-control |
| 捕获、导入与初始化支架 | sir/analyze-environments、analyze-initialization → recover/bindings、import-bindings、runtime-environments → printer/javascript-expression → source/readable-module |
| 调用、对象、临时变量冗余 | recover/expression-plan → source/readable-transforms 及 copies/values/tails |
| 界面与实际源码不一致 | SourceViewService 缓存身份 → workbench/headless-catalog → web 展示 |
| 搜索、引用、重命名 | HeadlessProjectSession → indexer/index-service / AnnotationService / NavigationService |
| MCP 传输与共享任务 | mcp-server/main → service-runtime / http-server → tools |
| 包内缺少依赖/后端 | desktop/scripts/package-macos → shared/runtime-paths → profile registry |

开发命令与验证入口见 [DEVELOPMENT.md](../DEVELOPMENT.md) 和 [测试约定](TESTING.zh-CN.md)。不要通过历史阶段编号寻找当前功能归属。
