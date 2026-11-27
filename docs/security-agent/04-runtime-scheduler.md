# Agent 职责、运行时与调度器

所属：[总设计](../SECURITY-AGENT-DESIGN.zh-CN.md)。循环算法以总设计第 5 节为准；本册定义其代码执行方式。

框架实现遵循[第 7 册决策](07-framework-selection.md)：直接调用 Deep Agents。业务状态由 ComponentLoop/RunCoordinator 和阶段收据管理；Agent 内部执行与会话使用 SDK 的底层检查点，不再编写外层 StateGraph 或通用队列引擎。

## 1. Agent 与确定性代码的职责

| 工作 | Agent 完成 | 代码完成 |
|---|---|---|
| 入口 | 解释用途、提出未知入口需复查的线索 | 配置解析、版本规则、身份、清单和范围冻结 |
| 风险发现 | 选择下一搜索目标，识别封装 API、业务敏感数据及未知类别 | 工具执行、分页事实、位置校验、指纹去重、首次关联计数 |
| 链路 | 推理输入控制、数据传播、防护、路径条件和影响，提出反例 | 验证证据引用/范围，保存图结构、待查队列和截断 |
| 漏洞 | 提出漏洞命题、前提、根因与反证 | schema、实体引用、验证状态权限；未经 review 不升级结论 |
| 轮次 | 提交本轮发现/未决问题及搜索范围主张 | 有效性检查、新增数、空轮计数、终止与上限 |
| 跨组件 | 提出共享资源和组件调用关联 | 幂等消息、关联索引、重入队、全局静止判定 |
| 验证 | 独立重建链路、找反例、提出支持或驳回理由 | 独立会话、证据重新读取、验证状态流转和审计 |
| 合并/报告 | 提议语义同根因、生成可读解释 | 规范字段聚类、保留不同前提、稳定报告数据和统计 |
| 压缩 | 摘要旧分析，保留结论、条件、反证和待查事项 | 选择源片段、固定不变量、引用验证、原子切换、预算 |
| 资源/会话 | 无权直接更改预算或运行状态 | 模型路由、token、并发准入、取消、重试、存储和凭据 |

Agent 的“下一步计划”允许调整搜索顺序，禁止派生任何子 Agent（包括固定 helper），无权修改全局配置或宣告整个运行结束。首版 Agent 角色固定为 component、cross-component、verifier、reporter，全部由 RunCoordinator 创建为同级任务。压缩由 middleware 直接调用受预算控制的摘要模型，不创建 compressor Agent。

## 2. 运行时类与端口

| 对象 | 单一职责 |
|---|---|
| RunCoordinator | 创建运行、组件任务、全局阶段、跨组件排空和最终报告 |
| ComponentLoop / RoundCommitService | 少量业务 service/纯函数：发现批次、追踪批次、轮次事务与停止条件 |
| DeepAgentFactory / AgentRunner | 创建 SDK Agent，注入角色/工具/backend/middleware，调用 invoke/stream 并处理取消与阶段收据 |
| ToolAdapter / StepReceipts | 映射 LangChain 查询/提案工具，保存幂等动作与阶段结果 |
| ResultValidator | 校验证据和定位，拒绝无依据的结构化提案 |
| ComponentDispatcher / SDK checkpointer | 应用控制组件准入，SDK 保存内部执行与会话状态，不另建通用 DurableQueue |
| ResourceBroker | 公平队列、provider 限流、模型槽、token/费用预留 |
| ReviewService / MergeService | 独立核验与可审计合并，不改变原始候选历史 |

主要端口：AnalysisToolPort、AgentPort、EvidenceStore、RunRepository、SecretPort、VerificationPort、EventSink。测试可全部替换为内存实现；生产 domain 不知道网络协议或数据库连接。

## 3. 状态机

```mermaid
stateDiagram-v2
    [*] --> preparing
    preparing --> analyzing: 项目及入口就绪
    analyzing --> correlating: 组件终止且投递结算
    correlating --> verifying: 跨组件工作完成或预算结算
    verifying --> reporting: 核验工作完成或明确缺口
    reporting --> completed: 全部要求满足
    reporting --> partial: 存在上限/失败/未决工作
    analyzing --> pausing: 用户暂停或项目切换
    pausing --> paused: 安全检查点
    paused --> analyzing: 相同快照恢复
    analyzing --> budget_exhausted: 运行资源不足
    budget_exhausted --> analyzing: 用户补充预算
```

所有非终态还允许 cancelling → cancelled，以及进程/宿主断开 → interrupted；不在图中重复画每条边。paused 保存 resumePhase，暂停也适用于准备、整理、验证和报告阶段，恢复返回原阶段。completed 是调度完成且要求范围内无未决缺口，不意味着“无漏洞”。

组件：queued → discovering → tracing → committing → queued/converged/max-rounds/partial。工具/模型/预算等待是 `waitReason`，不创建无穷细碎状态。converged 可被新 inbox 线索重开，累计 roundNo 不归零。轮次：open → discovering → tracing → ready-to-commit → committed；失败 attempt 使用相同 roundId 续跑。

## 4. 工作单元与恢复所有权

工作类型为 prepare、discover-batch、trace-batch、cross-correlate、verify、compact、report；每次 Agent 调用只处理有界批次。每组件同一时刻最多一个 invoke/恢复请求；压缩与请求不能并发切换同一 SDK thread。

每组件使用独立 Deep Agents thread 与持久 checkpointer。Agent 内部执行、工具循环与会话由 SDK 管理；领域 work_items 保存业务待查目标、阶段和 stepKey。外层按领域 receipt 决定恢复哪一批，不尝试重建 SDK 内部图步骤。网络调用在数据库事务外。

当前追踪实现先持久化本轮批次计划（风险 ID、历史待办、批大小、snapshot/config 身份），默认每批两个风险。各批使用 `:trace:b1`、`:trace:b2` 等独立执行键和领域 receipt，模型本地 trace/finding ID 也加入批次命名空间。完成所有批次后写入 `:trace:complete` 汇总回执，再提交整轮新增计数。后续批次失败或进程被杀时，恢复必须复用冻结计划并跳过已提交批次，不能把已完成批次作为新请求重放。追踪中新出现的风险进入后续轮次，未完成风险和任意批次待办都会阻止错误收敛。组件不使用 `task` 工具递归分派；并行由组件队列承担。

首版单插件写进程，由 ComponentDispatcher 保证一个 thread 不被并发调用；attachmentEpoch 与领域 revision 拒绝旧响应。步骤恢复先读取稳定 stepKey 收据，完成则复用 outputRef，再检查 SDK checkpoint 与请求账本。通用租约引擎不自研；未来多宿主分布式执行才需要额外 owner/lease 协议。

## 5. 资源层次与公平性

默认全局在途模型请求上限 4（包含组件、核验、压缩、报告），组件活跃上限 4、核验子上限 2；子上限不叠加变成 6。相同供应商/profile 另有 concurrency、RPM、TPM 上限。同组件最多一个模型 action 请求在途，供应商允许的只读工具请求可并行，工具数默认 4。

资源分为“可运行逻辑任务”“模型请求槽”“provider 速率额度”“token/费用预留”“工具 I/O 槽”“宿主重操作槽”。任务等待工具期间释放模型请求槽；等待模型额度期间不占用工具槽。不跨网络 await 持有 SQLite 事务或项目锁。

调度按等待队列和组件并发执行。恢复检查点、压缩和收尾工作仍受模型并发限制，不能饿死其他组件；不以运行累计 Token 阻断后续组件。宿主用户交互查询高于后台生成任务。

资源申请顺序统一为：预算预留 → provider 速率允许 → 立即可用模型槽 → 发请求；任一不可用则释放临时占用并延期 workItem，不持有一半资源等待另一半。token 预留是账面扣减，不是把 TPM 配额跨长时间锁住。响应完成先释放并发槽，再结算 usage、执行模型工具 action。

## 6. Agent 工具循环和批次边界

```text
runPhase(stepKey):
    if completedReceiptExists(stepKey): return savedOutputRef
    loadFrozenProfileAndAgentThread()
    checkPendingSdkCheckpointBeforeAddingInput()
    await agentRunner.invokeOrStream(task, threadConfig)
        // Deep Agents 执行模型/工具循环，middleware 校验阶段工具
        // 主模型和摘要模型均经过 BudgetedModel
        // 领域提案工具校验位置并幂等记录，原证据独立保存
    validateCoverageAndCommitDomainReceipt(stepKey)
    return outputRef  // SDK checkpoint 与领域事务需按请求/阶段 ID 对账
```

发现阶段要求及时提交一批已定位操作，完整链路交给 trace 阶段；未完成调查保存在 pendingWork。模型调用次数和累计 Token 不作为正常批次/运行停止条件。格式错误给出明确校验反馈，使用独立幂等执行键进行有限纠正；不可恢复错误或重试耗尽才标记 partial，且不增加有效空轮计数。未知 scope 没有 cursor 时记录覆盖限制，不能凭空生成永远无法完成的分页待办。

查询结果有 cursor/truncated/gaps 时，运行时把待处理范围入 Coverage。Agent 可以选择下一步展开或给出不可展开原因；不能仅发 finish-step 绕过未完成范围。原始 API 预算限制不能突破时，任务记录缺口并 partial，而不通过删队列伪造收敛。

一轮可以找满一批后暂停发现并先完成该批 Trace，剩余扫描 cursor 进入下一轮。批次满本身不等于搜索失败；有效空轮必须不存在未扫描的当前策略范围和未处理线索。新操作超出批次限额进入 pendingDiscovery/pendingTrace，不要求在一次模型上下文里无限递归。

## 7. 暂停、取消、错误及恢复

暂停立即停止派发新工作，待当前完整工具响应落盘；长模型调用可在超时后 Abort 并标记 outcome-unknown。在已持久完整 response 的边界暂停，不把半截 tool arguments 作为 action。恢复时先执行尚未执行的已完成响应 action，再生成新请求。

| 故障 | 策略 |
|---|---|
| 429 / 临时 5xx / 网络未发送 | provider backoff、Retry-After、抖动；持久 readyAt，不占槽睡眠 |
| 请求已发但结果未知 | 保存 unknown outcome；能查询供应商结果才查询；否则新 attempt，预留潜在双计费 |
| 认证错误 | profile 禁用派发，任务 waiting-credential；不持续重试 |
| schema/工具参数错误 | 返回有界纠正信息，最多 2 次；仍失败进入 step error |
| 工具查询失败/截断 | 保留 cursor 与 gap，重试或 partial；不增加 emptyStreak |
| 快照或 attachment 变化 | 停止查询与提交，暂停/interrupt，重新校验后恢复 |
| SQLite 写失败/磁盘满 | 停止新请求；不继续产生无法审计的模型结果 |
| 插件进程退出 | 宿主有限次数重启；加载 SDK 检查点与业务阶段收据，运行保持 interrupted 等待恢复 |

有读写副作用的未来设备验证需要单独 action journal，重放前检查是否已执行；不能用静态查询的重试策略重复操作设备。运行停止后已提交结果保留，未提交 partial 证据可供报告但不计成功轮次。

## 8. 跨组件、验证及合并调度

outbox 在轮次提交时发布，dispatcher 在同一进程异步投递 inbox。全局 coordinator 关闭 analyzing 前，需同事务检查活跃阶段、outbox 未投递、inbox 未消费和未终止组件；发现新工作则不进入下一阶段。跨组件整理阶段生成的线索可在累计上限内重新开启分析阶段，整体受 global work/token/time cap 约束。

验证工作按 Finding 分派独立 review session，只提供命题/locator/必要前提；不提供发现会话历史或把其推测摘要作为证据。批处理 verifier 可以共用 prompt 前缀，每个 Finding 的判断与引用仍独立。核验失败不会倒扣 RiskSite 或改变原发现轮次，报告列出 needs-evidence。

MergeService 先按规范位置和根因候选分组；语义相近但根因不唯一时交 Agent 提议，再保存 merge record 与旧 ID 映射，不删除原 finding。Reporter 只把固定结构化结果转成解释，统计/列表/状态由代码渲染。报告模型缺失时仍可生成模板报告，不影响已有结果可导出。

## 9. 必须可观测的不变量

- 同一组件不能同时提交两轮；旧 attachment/revision、旧 snapshot 的响应不能改变当前状态。
- 风险新增数等于本轮首次关联数量，与漏洞数、模型措辞和到达顺序无关。
- 所有模型请求有 contextId、profileRevision、预算预留和最终结算状态。
- 所有停止有 stopReason 与 remainingWork；UI 无权本地推断完成。
- 压缩、模型切换与项目切换后，pending、emptyStreak、roundNo 和证据身份不丢失。

指标：就绪/等待队列长度、各资源占用、每组件等待时长、每轮新增、工具失败/截断、重试、压缩比例和校验失败、usage/未知费用、事件延迟。日志携带 run/task/round/session/request ID，正文默认只记摘要及 hash。
