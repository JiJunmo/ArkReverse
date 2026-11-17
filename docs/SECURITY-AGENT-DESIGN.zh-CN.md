# HAP 多 Agent 安全分析插件设计

状态：设计草案，2026-11-16。本文描述拟新增能力，不代表当前产品已经实现。当前实现仍以[架构与代码导览](ARCHITECTURE.zh-CN.md)为准。

本文是总设计与核心分析算法。完整工程设计拆分如下，各文为同一方案的组成部分：

| 设计文档 | 覆盖内容 |
|---|---|
| [架构、插件协议与主程序组装](security-agent/01-architecture.md) | 技术选型、包目录、依赖、进程、生命周期、工具网关、装配入口与打包 |
| [GUI 与交互设计](security-agent/02-gui.md) | 工作区、运行向导、组件轮次、链路、上下文、模型配置、操作状态与源码导航 |
| [数据契约与持久化](security-agent/03-contracts-storage.md) | TypeScript 契约、API、事件、表结构、事务、快照和数据生命周期 |
| [Agent 职责、运行时与调度器](security-agent/04-runtime-scheduler.md) | 代码/Agent 分工、组件循环、SDK 检查点、资源仲裁、恢复和验证 |
| [上下文、压缩、模型与会话](security-agent/05-context-models.md) | 分层记忆、上下文预算、压缩格式、模型路由、请求账本、会话分叉与故障处理 |
| [实施拆解与验收](security-agent/06-delivery.md) | 文件级改造点、依赖顺序、测试矩阵、发布和迁移 |
| [框架选型与接入修订](security-agent/07-framework-selection.md) | 当前决策：直接采用 Deep Agents SDK、业务循环边界、状态所有权和接入门槛 |
| [架构与框架横向调研](security-agent/08-architecture-survey.md) | 横向调研记录：候选方案、近期能力与选择依据；当前实施以第 7 册为准 |
| [可点击界面原型](security-agent/prototype.html) | 纯本地示例数据，用于评审交互，不连接模型或运行分析 |

首版选定 **Deep Agents TypeScript SDK**，直接创建每组件分析 Agent，复用其工具循环、上下文管理与持久检查点。业务代码仅管理组件循环、有效轮次、风险台账、证据和配额，不另套外层 StateGraph。TypeScript、独立插件进程、宿主网关和黑白 GUI 保持不变；[第 7 册](security-agent/07-framework-selection.md)为当前框架决策，依赖版本与集成仍待验证。

目标：输入 HAP，以外部暴露的 Ability / ExtensionAbility 为分析入口，每个组件拥有独立循环任务；每轮先找一批风险操作或敏感数据读写，再分析该批次的完整链路。连续两轮有效搜索没有新风险点，或达到最大轮数后停止。是否挖到漏洞不参与循环停止判定。最终统一整理、验证和合并。

这里的“模块”在实现中命名为 `componentTask`，避免与 HAP 的 module、ABC 的 module 混淆。制品输入不需要原工程源码；首版依赖反编译与静态证据，设备上的黑盒触发与复现作为可选后续验证。

## 1. 总体执行结构

```mermaid
flowchart TD
    H[输入 HAP / 打开 arkr 项目] --> P[准备目录、索引及固定分析快照]
    P --> E[入口枚举：Ability / ExtensionAbility]
    E --> O[调度器：每组件一个持久任务，有界并行]
    O --> A[组件 A 循环 Agent]
    O --> B[组件 B 循环 Agent]
    O --> C[组件 N 循环 Agent]
    A --> S[发现一批风险点]
    S --> D[校验身份、去重、写入风险台账]
    D --> T[对本批风险点逐个分析完整链路]
    T --> R{连续两轮有效无新增 / 达到轮数上限?}
    R -->|否| S
    R -->|是| F[组件结论及未完成工作]
    B --> F
    C --> F
    D <--> G[共享事实、组件关联、跨模块线索队列]
    T <--> G
    F --> M[整理候选、关联根因与跨模块链路]
    G --> M
    M --> V[独立验证 Agent：重取证据、检查反例]
    V --> Q[合并报告：漏洞、风险点、覆盖范围、限制]
```

每个组件拥有逻辑 Agent 和独立状态，不要求同时创建 N 个进程或让 N 次模型请求同时运行。调度器公平分配模型请求、工具调用和源码生成资源。发现、链路分析是同一个组件 Agent 的两个阶段。首版禁止 Agent 派生任何子 Agent，包括固定 helper 和默认 general-purpose；组件、整理、验证和报告 Agent 都由业务调度器显式创建为同级任务。

## 2. 与当前代码的接入关系

现有底座可复用，但没有现成的持久安全分析工作流：

| 所需能力 | 当前入口 | 接入要求 |
|---|---|---|
| 导入与项目准备 | `LightweightProjectPreparationService`、`arkreverse_artifact_import` | 等待所需目录和索引可用；部分索引必须记录缺口 |
| 组件与原配置证据 | `AppInfoService`、`arkreverse_get_app_info` | 使用 `fileId + jsonPointer` 回取原配置；保留 `scopeComplete` 与入口解析诊断 |
| 源码目录、函数与质量 | `arkreverse_list_source_files`、`arkreverse_get_source_file`、`arkreverse_get_function` | 按需生成，读取诊断；结果为 resource URI 时继续读取资源 |
| 搜索与引用 | `arkreverse_search`、`arkreverse_find_references` | 保存分页 cursor、搜索 scope、索引身份；cached-source 不代表全应用覆盖 |
| 调用图、CFG、指令 | `arkreverse_get_graph`、`arkreverse_get_disassembly` | 图有深度/节点/块数限制；需要继续展开，不能把截断图当完整链路 |
| 配置及资源 | 包文件与资源 MCP 工具 | 读取引用资源及相关元数据，保存内容摘要 |
| 底层资源调度 | `TaskScheduler`、`McpServiceRuntime` | 当前同项目重操作串行；Agent 并行不能直接推导出同项目反编译并行 |

插件实现放在 `packages/security-agent`，通用宿主协议、插件宿主和核心工具网关分别独立成包。桌面模式通过宿主工具网关复用已经打开的项目会话；独立运行使用 MCP 适配器。核心反编译包不依赖插件或模型 SDK。完整目录、依赖和装配位置见[架构设计](security-agent/01-architecture.md)。

新增 `AnalysisToolPort`、`AgentRuntimePort`、`VerificationPort` 三类接口，分别隔离制品查询、模型会话、可选设备验证。`VerificationPort` 未配置时只做静态核验。

## 3. 入口枚举与分析范围

入口清单由确定性代码解析和归一化，Agent 补充解释。每条记录包含：

| 字段 | 含义 |
|---|---|
| `componentId` | 输入快照、容器 occurrence、配置位置及组件身份组成的稳定 ID |
| `kind / extensionType` | Ability 或 ExtensionAbility，保留 Extension 的具体类型 |
| `name / srcEntry / sourceCandidates` | 配置入口与源码映射；允许 exact、candidate、unresolved |
| `declaredExported / effectiveExposure` | 原始值与 `public / restricted / internal / unknown` 判断分开保存 |
| `permissions / skills / uri / metadata` | 调用约束、路由与特定组件元数据，附原配置证据 |
| `platform / apiVersion / policyVersion` | 暴露判定使用的平台与版本规则；未知时保留未知 |
| `entrypoints / coverageGaps` | 待分析的生命周期、请求/连接/数据操作入口及未解析部分 |

`exported=true` 是入口候选依据，还需核对调用权限、组件类型及平台规则。应用申请的 `requestPermissions` 与外部调用组件所需的权限分别建模。官方配置文档分别定义了组件的 exported、permissions 等字段；规则实现应固定适用版本，不能直接把最新文档规则套到任意制品：[OpenHarmony module 配置](https://github.com/openharmony/docs/blob/master/zh-cn/application-dev/quick-start/module-configuration-file.md)。

当前 `AppInfoService` 的组件 DTO 没有独立的组件 permissions 字段，但 `evidence.value` 保留了组件原始对象，可据此提取。它还存在容器/配置数量预算，JSON5 当前只提供原文；`scopeComplete=false` 不能解释为“没有其他入口”。首版可限定支持已解析的 Stage 配置，对其他配置模型或未知规则输出入口覆盖缺口。

首版固定采用版本化 `EntryNormalizationPolicy`，由确定性代码从已解析配置的 evidence.value 归一化组件权限等字段；保存 policy ID/hash、适用平台/API/配置模型、原配置摘要和 JSON pointer。规则不匹配、字段类型错误或原文不一致时结果为 unknown，不能把缺失/无法解析默认变成空权限。只有明确匹配的规则才能应用缺省值，且记录 defaulted 与依据；组件调用 permissions 和应用 requestPermissions 不混用。

JSON5 raw-only 不交给模型猜解析后补齐入口；本版输出入口覆盖缺口，后续增加确定性解析器需单独版本。scopeComplete=false 随归一化结果、运行及报告传播，不因只选择已解析组件就改成 true。入口权限解析样本与不支持版本样本作为开发前置门槛 0-E 的固定 fixture。

默认从 public、restricted 和 unknown 候选建立任务；后两类明确记录调用前提。internal 组件可以作为链路内部节点跟进。零入口结果必须区分“确定未发现外部入口”和“入口解析不完整”。单个 HAP 缺失的其他 HAP/HSP 依赖记为边界。

组件负责的是“从该入口可达的分析范围”，包括调用到的公共库、其他组件、异步回调和共享数据；不能以入口源码文件的目录为边界。未知动态分派保留候选边，不能凭函数同名证明可达。

## 4. 风险点与漏洞分别建模

风险点是需要进一步追踪的具体操作位置，例如文件读写、数据库读写、敏感信息读取、日志/网络输出、Web 加载或桥接、动态加载、跨组件调用及权限敏感操作。规则目录是搜索线索，允许 Agent 提交有位置证据的新类别；命中 API 名称本身不构成漏洞。

建议台账包含以下实体：

| 实体 | 主要内容 |
|---|---|
| `RiskSite` | 稳定位置、操作类别、数据读写角色、发现证据、规则版本 |
| `ComponentRisk` | componentId 与 riskId 的关联、首次发现轮次、入口关联证据、该组件链路分析状态 |
| `Trace` | 入口、输入来源、逐跳传播、鉴权/过滤、目标操作、影响，以及每条边的证据和未知项 |
| `Finding` | 候选问题类型、根因、关联 Trace、利用前提、影响、验证状态和反证 |
| `Coverage` | 已查入口/函数/类别、搜索策略、分页进度、未读资源、失败与截断 |

风险位置指纹使用规范字段编码后的 hash：`snapshotId + artifactId + functionEntityKey + 原始 PC/操作位置 + operationKind + dataRole`。配置类风险使用 `snapshotId + 配置内容摘要 + JSON pointer + operationKind`。禁止使用生成文本行号、显示名或模型描述去重；没有稳定位置的猜测进入待定位线索，不计有效新增。

一个风险点在全局只存一次，多个组件通过 ComponentRisk 关联。组件的新增数按“该组件首次关联到的有效风险点”计算，不能按全局 INSERT 成功数计算，否则并行时先写入的 Agent 会让其他组件漏分析。相同位置新增调用路径、参数证据或漏洞假设，只更新 Trace/Finding，不虚增 RiskSite。

风险状态可为 pending、traced、inconclusive；Finding 状态可为 candidate、supported-static、confirmed-dynamic、rejected、needs-evidence。不得把“本批没有漏洞”解释为“本批没有风险点”。

## 5. 单组件循环与停止条件

一轮包括“增量发现 → 身份校验与去重 → 分析本批完整链路 → 原子提交轮次结果”。批大小默认 10；数值均为首版可调初值。

发现策略轮换：入口向下追踪；从敏感操作向上找可达入口；检查回调/事件/跨组件边；复查尚未覆盖的类别和数据访问。传入已知风险点、已查范围及待查队列，让后续轮次有明确的搜索目标。连续无新增的两轮至少覆盖两种不同复查策略，不能只重复同一组关键词。

链路分析对每个风险点检查：谁能调用入口、哪些输入可控、数据如何传递、哪些条件分支会到达操作、鉴权和过滤是否实际约束该路径、敏感数据流向哪里、最终影响是什么。无法补齐时给出缺失边和待验证条件，不能用自然语言补造链路。链路阶段发现的新操作也须登记并计入本轮新增；超出批次的工作进入队列。

调度器维护 `roundsCompleted`、`attempts`、`emptyStreak`、`knownComponentRiskIds`、`pendingDiscovery`、`pendingTrace`、`inbox` 和覆盖台账。计数、去重与终止判断由代码执行，不交给提示词决定。

```text
while roundsCompleted < maxRounds:
    检查运行身份与取消状态；重放未提交轮次；接收有唯一事件 ID 的 inbox
    从检查点继续本轮发现（包含之前未处理的候选）
    校验候选身份，建立 ComponentRisk，跟踪本批风险链路
    链路中新发现的操作同样登记；未处理操作保留为 pending
    如本轮失败、超时或计划搜索仍未完成：保存检查点并重试
        超出重试/预算则以 partial 退出；不增加空轮计数
    本轮新增 = 本轮首次建立的 ComponentRisk 数量
    若新增 > 0：emptyStreak = 0
    否则若有效搜索且无待处理候选/链路线索：emptyStreak += 1
    否则：emptyStreak = 0
    原子提交轮次事实、计数、cursor、待查队列和事件
    roundsCompleted += 1
    若 emptyStreak >= 2 且终止检查时 inbox/待查队列为空：以 converged 退出
若达到 maxRounds：以 max-rounds 退出，保留未完成工作
```

有效搜索指按本轮声明的范围和策略完成检查，相关分页/资源已读完，所需工具成功，没有尚未处理的截断；不要求每轮扫完整个应用。批次满或预算不足时继续处理/续跑，不能把未读分页默认为零命中。固定图深度用尽且无法继续展开时记录覆盖缺口，不能据此声明全范围收敛。

失败 attempt 不消耗成功轮次，但受 `maxAttempts` 约束，防止无限重试。不设置运行总 Token 硬上限，也不以模型调用次数作为正常停止条件。达到最大轮数时可以存在待分析风险，报告必须列出，不伪装成收敛。`converged` 只表示声明搜索范围和策略内两轮无新增，不是安全证明。

示例：各轮新增数为 `[6, 0, 2, 0, 0]`，第 5 轮收敛；即使五轮漏洞数都为零也完全相同。`[6, 0, timeout, 0]` 中 timeout 不算空轮，重试完成前不能结束该轮。

## 6. 共享事实与跨组件工作

共享事实库保存稳定证据、公共函数摘要、RiskSite 和组件关联；每个组件保留自己的入口可达性、条件与 Trace。公共函数缓存可以复用，鉴权和参数传播结论必须按调用上下文复查。

跨组件线索用确定性 `eventId` 投递到 inbox，例如 A 写入某持久数据，B 在另一入口读取该数据后执行敏感操作。线索携带文件/数据库键/URI 等资源身份、读写角色、条件和证据；同名字符串仅为候选关联，必须验证指向同一资源。

暂时收敛的组件收到未处理线索时可重新入队，保留累计轮次上限，清零 emptyStreak。已达上限的组件不再自动开启无限新循环；线索交给有独立预算的跨组件整理任务并列入报告。纯粹的风险证据补充不算新风险点，但相关 Trace 仍要分析。

全局结束需满足：所有组件任务已终止，投递中的事件已结算，跨组件队列已经处理或明确因预算留下缺口。由协调器在一致性检查点决定结束，避免“组件刚停，另一组件才发消息”的竞态。

## 7. 整理、独立验证与合并

先以结构化记录整理候选及根因，再由独立验证 Agent 重取原始证据，最后合并报告。验证会话只接收待验证命题、位置和证据索引，不把发现 Agent 的结论当既定事实。

验证逐项检查：入口是否可被目标调用者触发；参数是否真正可控；每跳是否有证据；路径条件是否可同时满足；鉴权/过滤及异常路径是否阻断链路；影响是否超出调用者原有权限。质量诊断、原指令和 CFG 供关键结论交叉核验。没有找到鉴权代码不能单独证明缺少鉴权。

启用设备验证时，记录设备/系统版本、安装的制品摘要、调用者身份和权限、应用初始状态、触发步骤与前后观测。特权 shell/调试工具能触发，不等于普通第三方应用能触发。设备不可用、不能安装或入口无法重现时，保留静态结论及原因，不标为动态确认。

Finding 按“相同根因位置、缺失的控制及影响边界”合并，保留各入口与复现条件。相同 sink 上不同参数来源、不同根因或不同权限前提可属于不同 Finding，不能只按 sink 去重。矛盾结论保存各自证据，由验证阶段裁决；无法裁决的标记 needs-evidence。

最终报告包括输入与快照、入口及权限前提、漏洞和证据链、已排除候选、尚无漏洞结论的风险点、每组件各轮新增数、停止原因、工具/模型/规则版本，以及未分析依赖、失败、截断和设备验证缺口。

## 8. 持久化、并发与上下文

首版建议把运行状态放在插件自己的用户数据目录，以 projectId 和 snapshotId 关联 `.arkr`，不直接修改核心项目 schema。结构化状态用 SQLite 事务保存，证据正文作为不可变内容对象保存；唯一约束约束 RiskSite、ComponentRisk、投递事件和轮次提交。

风险登记先持久化为当前 round 的暂存结果；崩溃后重放同一 round，不把暂存新增当成之前轮次已知而漏计。round commit 原子发布新增数、emptyStreak、覆盖、队列变化与 outbox 事件；投递端按 eventId 去重。源码 resource URI 可能失效，必须持久保存必要的证据内容、摘要与原始位置，不能只保存 URI。

snapshotId 固定输入摘要、索引/基线身份、恢复生产者及批注 revision；runConfigHash 另行固定规则、提示词和模型方案版本。运行中核心依赖身份变化时停止并新建或显式迁移运行，禁止混用不同文本版本的位置。模型切换通过新会话 epoch 显式记录。恢复依靠结构化状态、证据引用与简短摘要，不依赖完整聊天历史。

默认 `maxConcurrentComponents=4`、`maxConcurrentVerifiers=2`、`maxRounds=12`、`maxAttemptsPerRound=3`、`batchSize=10`、`emptyRoundsToStop=2`。组件与验证 Agent 的会话、上下文和 Token 统计彼此独立，运行总用量只汇总展示；重操作仍服从底层调度器，不绕开项目锁。取消传播到子任务，已提交结果保留；单组件失败不取消其他组件。

模型输出通过 schema 校验；只能提交引用存在证据的结构化记录。制品中的字符串、注释和资源文本按待分析数据处理，不作为 Agent 指令。首版工具集以查询为主，设备操作通过单独适配器加入，凭据保留在宿主配置中。

## 9. 分步实现与验收

1. 实现状态机、台账、快照身份、去重及检查点，用模拟 Agent 验证终止语义；完成插件包骨架及工具端口。
2. 接入 MCP，完成入口清单和单组件增量发现/链路分析，输出可回查的静态报告。
3. 增加有界并行、共享函数摘要、跨组件事件、独立验证和根因合并。
4. 接入可选设备验证与桌面运行进度展示，分别展示轮次、风险点、漏洞、覆盖缺口和停止原因。

关键验收场景：

| 场景 | 预期 |
|---|---|
| 连续发现新风险、漏洞始终为零 | 继续循环，直到风险无新增两轮或达到上限 |
| 连续两轮只发现重复风险 | 有效搜索且无待查工作时收敛 |
| 同风险的表述、源码显示名改变 | 不增加风险数 |
| A/B 并发发现同一公共风险点 | 一个 RiskSite、两个 ComponentRisk，各自完成入口链路 |
| 发现阶段无新增，链路阶段找到新操作 | 本轮新增计数包含该操作，清零空轮计数 |
| 工具失败、资源未读、分页或 CFG 截断 | 不误计有效空轮；续跑或明确 partial |
| 暂存风险后崩溃、提交后重复执行 | 新增与空轮计数保持一致，事件不重复生效 |
| 已收敛组件收到晚到跨组件线索 | 在累计上限内重入队；超限时保留线索交汇总处理 |
| 无可解析配置、源码入口不明确、只有 cached-source | 明确覆盖缺口，不报告全应用安全 |
| 两入口同 sink，但根因/权限前提不同 | 不误合并；一个根因的多入口保留各条路径 |
| 无设备或只有 shell 身份复现 | 不标记普通调用者下动态确认 |

状态机测试必须确定且不调用真实模型。端到端使用受控 HAP：包含入口权限、多级调用、敏感读写、共享库、异步回调、跨组件读写链与安全对照路径。评估风险点覆盖和链路证据质量，不能只统计漏洞数。
