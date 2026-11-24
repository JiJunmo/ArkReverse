# 上下文、压缩、模型与会话管理

所属：[总设计](../SECURITY-AGENT-DESIGN.zh-CN.md)。本册定义长期循环如何避免对话无限增长，以及模型更换、会话恢复后的证据一致性。

实现方式按[第 7 册决策](07-framework-selection.md)：直接使用 Deep Agents SDK，通过其 checkpointer 保存权威会话/内部执行状态，复用摘要与大结果外置。本册定义领域固定事实、摘要校验、审计和预算策略，通过公开配置、middleware、backend 和 LangChain model wrapper 接入，不再自研完整 Agent/模型 SDK。

## 当前运行实现（2026-11-20）

- `AnalysisMemory` 从组件账本装配入口、当前任务完整指令、当前风险批次、轮次/空轮、相关链路反证、前提与待办索引。每次实际模型请求重新注入，摘要不能覆盖这些事实。大型集合通过 `security_read_analysis_memory` 按当前组件分页读取；未展示的待办由代码继续保留。
- `createAnalysisContextMiddleware` 替换 SDK 同名摘要 middleware，保留 SDK 的历史切分、工具调用配对与外置机制。摘要使用 `prompts/summary.md`，在送入后续分析前校验 sourceRefs、风险/任务身份、证据与必留待办；校验失败只修正一次，仍失败则恢复账本事实并要求重新读取原始源码/指令证据，不能直接提交有效空轮或标记风险完成。
- 摘要请求本身也做容量检查。选定历史过大时不发送超长摘要请求，保留完整外置历史，以确定性事实恢复当前任务并重新取证。网络、认证等模型调用错误正常向上传递，不伪装成成功摘要。
- 使用无参数 `new StateBackend()`，由 SDK 在图执行上下文中持久化虚拟文件。旧的 runtime factory 模式仅返回 `filesUpdate`，摘要外置路径没有消费该更新，可能产生缺失历史文件；已用 SQLite 关闭/重开后的回读测试覆盖。
- 最终压缩后的模型输入、工具定义、原始响应和 ContextManifest 分别持久保存；模型内部摘要也计入所属 Agent。GUI 提供当前输入估算、压缩次数、批次进度，以及输入/响应/摘要查看。Token 估算含非 ASCII 余量，仍不是服务端精确分词。
- 组件追踪默认每批两个风险，批次计划在本轮冻结，每批单独提交 receipt；中断恢复跳过已提交批次。新发现的风险留给后续轮次，不改变当前计划；整轮新增计数仍只由领域事务计算。组件不递归派生 Agent，验证仍为每个候选独立会话。
- SDK 摘要在原 thread 内推进，不另造权威 messages；模型与提示词仍按 run 冻结。下文的动态跨模型迁移、跨会话函数摘要缓存和自动语义审校是扩展设计，当前版本没有启用。提示词/执行版本已升级，旧任务需新建分析，原报告保留。

## 1. 四层信息与会话身份

| 层 | 内容 | 存储/进入模型的方式 |
|---|---|---|
| 运行事实 | 输入、组件、风险、Trace、Coverage、队列、轮次、预算 | SQLite 为准；每请求按需投影，不依赖聊天记忆 |
| 原始材料 | 配置/源码/指令/图、完整工具返回、请求审计快照 | 不可变 blob；权威对话由 SDK checkpointer 保存，审计材料不另作会话写入口 |
| 长期摘要 | 函数行为、组件阶段结论、反证和未决问题 | 版本化 Summary，记录 sourceRefs 和适用条件；只是派生材料 |
| 当前工作上下文 | system、固定事实、任务包、相关摘要、证据片段、最近 action | ContextManifest 明确列出每一项和 token 估计；每请求持久保存 |

一个 run 有多个 component session；discover 与 trace 共享各自组件的逻辑 session，但不同阶段使用专用 prompt 和任务包。verifier 为每个候选独立会话。摘要为 middleware 发起的模型请求，计入所属 Agent 的独立用量，不派生 compressor 或其他子 Agent。模型客户端可以复用，但组件之间不共享可变 messages、上下文容量或 Token 额度；运行总量仅汇总显示，不设任务总 Token 硬上限。供应商远端会话 ID 可记录为优化字段，不是恢复的唯一依据。

session 记录角色、run/component、threadId、checkpoint namespace/ID、parentSessionId、branchReason、epoch、modelProfileRevision、promptVersion、activeSummaryId、lastCommittedMessageSeq 和状态。模型切换、压缩、从失败检查点重建时增加 epoch；连续正常请求只增长消息序列。epoch 不重置组件轮次或新增计数。

## 2. 上下文装配算法

ContextPolicy middleware 从确定性事实装配：system/工具 schema → 不可压缩状态锚点 → 当前任务 → 相关 Summary → 证据窗口；最近完整对话与压缩投影由 Deep Agents 的会话状态提供。不能把 run 的全部风险、全部对话或整份源码一次塞入，也不再自行维护第二个 messages 数组作为权威历史。

```ts
type ContextManifest = {
  contextId: string; sessionId: string; epoch: number;
  snapshotId: string; modelProfileRevision: string; promptVersion: string;
  anchors: { ref: string; hash: string }[];
  items: { kind: "summary" | "evidence" | "message" | "task";
    ref: string; hash: string; estimatedTokens: number;
    sourceRange?: { start: number; end: number } }[];
  estimatedInputTokens: number; outputReserve: number;
  contextWindow: number; estimateMethod: string;
};
```

固定锚点包含：组件入口与调用者假设、snapshot/runConfigHash、roundNo、emptyStreak、已提交风险 ID 的有界清单/查询索引、当前待查队列摘要及总量、当前任务 ID、未解决 gap、停止规则。大型风险集合以类别/数量和 lookup 工具表示，完整集合仍在数据库；模型无需记住全集才能去重。

证据选择按当前 risk/trace 直接引用 > 相邻传播/防护函数 > 相关已验证摘要 > 未验证摘要排序。相同 hash 只放一次；源码按函数与原始位置切片，保留签名、必要分支上下文和质量诊断，不能断章抽取只有 sink 的一行。切片不完整时明确标记可继续读取的范围。

## 3. 单会话上下文容量与压缩阈值

`W` 为配置的上下文容量；`O` 仅在用户显式填写单次输出覆盖时用于容量预留，默认 `O=0`；`M=max(4096, ceil(W×0.08))` 为安全余量；可用输入 `I=W-O-M`。预留用于安排压缩，不会变成默认的模型输出硬上限。只有正值且固定锚点/工具 schema 装得下才允许发送。

上下文清单在 I 的 75%/90% 标记预压缩/高压力。运行时配置 SDK 在约 `I×75%` 的估算输入处生成摘要；最终发送前再使用带非 ASCII 余量的估算审计，放不下时交由 SDK 紧急压缩，不能满足容量则明确失败。两处估算不等同于供应商 tokenizer，因此实际触发位置存在偏差。工具 schema 同样计入输入；usage 缺失时保留未知用量。

例：默认 W=128000、O=0、M=10240，则 I=117760，预压缩目标约 88320；SDK 保留近期约 W 的 10% 的历史，并保持工具调用与结果配对。其余材料外置后以结构摘要代替，固定任务与账本锚点重新注入。必要事实装不下时不得静默截掉后宣称完整核验。

优先使用供应商计数接口或已验证 tokenizer；缺少时按多语言文本、JSON 和工具 schema 做保守估计，记录 estimateMethod，并以实际 usage 校准。不能用“字符数/4”当中文代码的精确 token 数。context overflow 响应使该请求转 context-rebuild，缩减证据并压缩，最多 2 次；仍不满足则 waiting-model/context-too-large，不无限重试。

## 4. 三种缩减方式

1. 确定性缩减：删除重复工具正文，仅保留 EvidenceRef 与必要片段；移出已完成无关任务的对话；完整材料仍在 blob。无需模型，先执行。
2. 语义压缩：压缩已完成的分析段落，提取事实、推断、前提、反证、未决问题和下一步建议。不对当前半截工具调用、未完成参数或正在执行的 Trace 做摘要替换。
3. 会话重建：基于运行事实、最近有效 Summary 和当前任务生成新 epoch，装配新的最小上下文。长组件在每轮边界也可主动重建，不依赖永久增长的 message array。

工具调用与对应工具结果视为原子组，不能留下孤立 tool result。某供应商要求回传的特殊内容块由 adapter 按其协议保持；不能由通用压缩器猜测或改写。跨模型迁移以标准事实/证据重建，不直接搬运供应商不兼容的内部消息对象。

## 5. Summary 格式、验证与切换

```json
{
  "schemaVersion": 1,
  "sourceRefs": ["msg:120-166", "evidence:cfg-12"],
  "facts": [{ "claim": "调用该方法前存在身份检查", "evidenceIds": ["src-41"], "scope": "路径 p3" }],
  "hypotheses": [{ "claim": "其他分支可能绕过检查", "requiredEvidence": ["分支 p4 的 CFG"] }],
  "counterEvidence": [{ "claim": "p3 在检查失败后立即返回", "evidenceIds": ["cfg-12"] }],
  "unresolved": [{ "workId": "w-9", "reason": "p4 尚未展开" }],
  "conditions": ["仅普通第三方调用者，不含系统权限"],
  "retainedIds": ["risk-r1", "trace-t3", "w-9"]
}
```

摘要策略 middleware 的输入是明确的 message 段与证据索引，不允许任意查别的组件信息。摘要不存或要求模型隐藏思维过程，只保存可审查的结论、理由、证据和待查项。

代码验证所有 ID 存在且 snapshot 匹配、workId/风险 ID 不丢失、事实引用源在输入中、fact/hypothesis 分类字段完整、大小符合目标。语义摘要仍可能错误；关键防护条件和反证保留原始证据片段，必要时用独立审校请求比对。结构校验不意味着摘要语义已证明正确。

复用或配置框架摘要 middleware：产生候选 Summary 和 source hash → 领域校验 → SDK 保存更新后的会话 checkpoint → 领域库记录 checkpoint/summary ID 与 context.compacted 投影。若选定版本没有摘要提交前校验接口，通过公开扩展点替换摘要策略 middleware，不假设存在某个 hook。两套存储没有共同原子事务，恢复按 checkpoint 和稳定 summary ID 对账，不另行维护权威 messages。校验失败最多修正 1 次；仍失败保留旧摘要，采用证据外置/会话重建。固定锚点、计数与待查队列由代码重新注入。

每次记录原 token 估计、压后估计、源消息范围、摘要版本、保留 ID、校验结果、模型与费用。原始材料不删除，可在 GUI 查看/回取。摘要支持 superseded，不覆盖旧版本。独立核验默认读取原证据，不只读发现会话的压缩总结。

## 6. 模型配置与角色路由

```ts
type ModelProfile = {
  id: string; revision: number;
  provider: "openai-compatible" | "responses" | "anthropic";
  endpoint: string; modelId: string; credentialRef: string;
  contextWindow: number; maxOutputTokens?: number; // 单次输出可选覆盖，默认不额外限制
  capabilities: { tools: boolean; structuredOutput: boolean;
    streaming: boolean; usage: boolean; tokenCounting: boolean };
  limits: { concurrency: number; rpm?: number; tpm?: number };
  pricing?: { inputPerMillion: number; outputPerMillion: number;
    currency: string; effectiveAt: string };
};
```

ModelRegistry 存配置 revision，ModelRouter 按角色和冻结方案选择 profile。首版推荐用户选一个支持工具的分析模型承担发现/追踪/验证，一个较低成本模型承担压缩/报告；这是配置模式，不锁定品牌或 SKU。模型不支持工具则不接 component/verifier，可用于报告；不支持结构化输出时用工具参数形式提交提案再校验，二者都不支持则拒绝分析角色。

自动 fallback 默认关闭。启用后只在允许的 profile 集合选择，满足工具能力、预算、数据端点配置和上下文容量；切换记录 session epoch 并重建上下文。认证失败不自动发送到另一个供应商。换模型无需清空已发现风险，也不能延长轮数上限。

OpenAI 兼容是明确的协议方言，不承诺任何声称兼容的服务都支持相同参数；启动测试小型 tool call、输出 schema、stream 和 usage。供应商协议优先复用 LangChain provider 包，插件 adapter 归一化业务事件和错误；仅当明确缺少所需能力时补充 provider，不逐厂商重写。参考 [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) 与 [Anthropic Messages](https://platform.claude.com/docs/en/api/messages)，实施时固定 API 版本并做适配 fixture 测试。

## 7. AgentPort 与会话恢复

```ts
type PhaseTask = {
  stepKey: string; componentTaskId: string; snapshotId: string;
  role: "component" | "verifier" | "correlator" | "reporter";
  phase: "discover" | "trace" | "verify" | "correlate" | "report";
  payloadRef: string;
};
interface AgentPort {
  execute(task: PhaseTask, options: {
    sessionId: string; threadId: string; signal: AbortSignal;
  }): Promise<{
    status: "complete" | "yield" | "interrupted";
    outputRef?: string; checkpointRef?: string;
  }>;
}
```

生产 AgentRunner 直接调用 createDeepAgent 返回的 Agent；测试用 FakeAgentPort。LangChain model factory 负责供应商配置，BudgetedModel 在每次模型调用处执行预留、审计和 usage 结算，不另写流协议。主 Agent 与摘要模型都显式经过 wrapper，框架内部新建的模型若绕过 wrapper，必须在接入验证中发现并修正。

SDK 事件经标准化后用于活动显示；已提交的风险/轮次只来自领域事务。ContextManifest 是实际请求的审计快照，不能把发送前尚未经过框架摘要的消息列表当成最终输入。恢复首先检查领域阶段 receipt，再查询 SDK thread/checkpoint；存在 pending 执行时按版本化恢复协议处理，不重复追加同一用户请求。具体 SDK 行为需测试锁定版本。

branchSession 用于用户追加假设、模型切换或从历史分析派生；记录 parentSession/contextId/parentCheckpointRef，通过框架支持的 checkpoint 分叉或基于已验证事实创建新 thread，原会话不回写。并行组件不共享 mutable messages。共享函数摘要按 snapshot、函数版本、参数/调用者假设及 producerVersion 命名，只有前提匹配才复用。不能把组件 A 的“鉴权充分”摘要无条件套到 B。

## 8. 请求账本、独立用量统计和凭据

请求账本状态为 prepared → dispatched → received → actions-applied → settled；异常可为 rejected、cancelled、outcome-unknown。发送前由 BudgetedModel 记录 ContextManifest hash、profile revision、预留量；完整响应审计落盘与工具前校验必须是被 await 的执行屏障，不能依赖异步事件订阅恰好先完成。领域动作按服务端业务命令键/actionId 去重，toolCallId 仅作关联；恢复决策以第 7 册第 7 节为准。网络请求无法承诺 exactly-once，供应商不支持结果查询/幂等时不得声称“恢复绝不重复计费”。

每个组件和验证 Agent 使用独立账本，分别记录输入、输出、请求次数以及未结算/未知用量。请求发送前可估算输入和输出占用，收到供应商 usage 后结算实际值；未知响应保留估算并在 GUI 明示，不伪装为实际计费。SDK 内部摘要也经过所属 Agent 的统计 wrapper。运行总量只是各账本相加，不因累计 Token 终止任务，也不以模型调用次数强制截断一批分析；生命周期由有效空轮、最大轮次、用户取消与实际错误决定。上下文容量限制与累计用量分开处理，不能把 UTF-8 字节数或序列化消息对象长度直接当 Token 数。

凭据由 desktop 主进程的 `ModelSettingsStore` 按需解析。按用户确认的跨平台方案，API Key 明文保存在 `userData/security-agent/models.json`（version 3），不依赖任何平台密钥服务或主密码；复制配置文件即可迁移。文件采用原子写入，POSIX 权限设为 `0600`，Windows 使用所在目录的访问权限。已保存的 Key 不能写进 argv、manifest、runConfig、日志、报告或配置读取 API 响应。旧版系统加密凭据保留原文件备份并要求用户重新填写，不调用系统解密接口。CLI 的显式环境变量读取仍由 broker 白名单处理，日志脱敏。

可信插件进程需要向 endpoint 发请求时，可短期取得所选 profile 凭据；宿主撤销后不再发新请求。进程隔离不是防止恶意插件窃取凭据的安全沙箱，第三方不可信代码不属于首版装载范围。

## 9. 关键场景的预期结果

| 场景 | 预期 |
|---|---|
| 第 8 轮上下文接近容量 | 压缩已完成材料，新 epoch 注入当前轮/空轮/队列；计数不变 |
| 摘要遗漏尚未分析 riskId | 校验拒绝切换，旧上下文/原始材料仍可读 |
| 128k 配置换为更小模型 | 重新预算/检索/压缩；放不下固定锚点就阻止切换 |
| 模型工具返回参数流中断 | 不执行半截 action；请求记 unknown/failed，费用保守结算 |
| 完整响应落盘后进程崩溃 | 恢复只执行未应用 action，不重新请求模型 |
| 组件共用模型、并行发请求 | 独立 session/contextId，资源共享限额，对话互不混入 |
| 压缩模型不可用或预算不足 | 确定性缩减或重建；仍不够则暂停，不能截掉必要事实继续 |
| 验证与发现结论相反 | 保存独立 review 和反证，进入 needs-evidence 或 rejected，不删除历史 |
