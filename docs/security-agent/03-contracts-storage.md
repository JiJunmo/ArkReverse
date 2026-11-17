# 数据契约、API 与持久化

所属：[总设计](../SECURITY-AGENT-DESIGN.zh-CN.md)。以下为接口设计，实施时从 Zod schema 生成 TS 类型和 JSON Schema，避免三份手写类型漂移。示例为主要字段，完整错误联合与 schema 在首个实现阶段固定。

按[框架决策](07-framework-selection.md)，Deep Agents 使用底层 checkpointer 保存权威会话和内部执行状态，领域库保存组件循环、风险与阶段收据。以下 session/message/summary 字段用于索引、审计与投影，不另建第二套可写会话历史。

## 1. 身份分层

| 身份 | 定义与失效条件 |
|---|---|
| projectId | 宿主项目身份，移动项目目录不改变内容身份 |
| attachmentEpoch | 一次宿主会话连接的随机身份；切项目或重启立即失效 |
| snapshotId | 输入/配置摘要、baseline、反编译生产者身份和批注 revision 的规范 hash |
| runId | 某次冻结配置下的运行；规则、提示词和模型方案版本保存在 runConfigHash |
| componentTaskId / roundId | 组件任务及其累计轮次；恢复不创建新的“同一轮” |
| sessionId / sessionEpoch | 逻辑会话和上下文重建代次；不同于供应商 thread 或 HTTP session |
| requestId / attemptId | 单次逻辑模型请求和网络尝试；二者分别计费/恢复 |
| riskId / traceId / findingId | 风险位置、路径和候选问题的独立身份 |

核心分析 snapshot 与 Agent 规则/模型配置分开：换模型不会改变 ABC 位置身份，但必须生成会话 epoch 或新运行分支。核心总设计中“快照固定规则”的要求由 runConfigHash 与 snapshotId 联合实现。

## 2. 工具、Agent 和 UI 契约

```ts
type BlobRef = { hash: string; bytes: number; mime: string };
type EvidenceRef = { evidenceId: string; hash: string };
type SourceTarget = {
  projectId: string; snapshotId: string; artifactId: string;
  entityKey: string; pc?: number;
  sourceId?: string; range?: { start: number; end: number };
};
type ToolEnvelope<T> = {
  schemaVersion: 1; snapshotId: string; queryKey: string;
  data: T; evidence: EvidenceRef[];
  coverage: { complete: boolean; nextCursor: string | null;
    truncated: boolean; gaps: string[] };
};
interface AnalysisToolPort {
  invoke(name: string, args: unknown, scope: {
    projectHandle: string; attachmentEpoch: string; snapshotId: string;
    requestId: string; signal: AbortSignal;
  }): Promise<ToolEnvelope<unknown>>;
}
type AgentAction =
  | { kind: "query"; tool: string; args: unknown }
  | { kind: "read-evidence"; evidenceId: string; offset: number; limit: number }
  | { kind: "propose-risk"; locationEvidence: EvidenceRef; proposal: unknown }
  | { kind: "propose-trace"; riskId: string; proposal: unknown }
  | { kind: "propose-finding"; traceIds: string[]; proposal: unknown }
  | { kind: "emit-lead"; targetComponentId: string; evidence: EvidenceRef[]; body: unknown }
  | { kind: "finish-step"; coverageClaims: unknown; unresolved: string[] };
```

tool name 实施时枚举，args 随工具名使用判别联合，不允许任意 shell、任意路径读写。Action 是提案，不等于数据库事实。ResultValidator 检查 schema、证据存在/摘要匹配、位置确实来自工具结果、引用实体归属及 snapshot。关联可达性仍由 Agent 分析并由验证流程复查，代码校验不能代替语义证明。

Evidence 同时保存 `origin = config/source/disassembly/cfg/index/device`、稳定 locator、质量、正文 BlobRef、获取工具与参数 hash、时间和 producer identity。原始证据与摘要/推断分表保存，不能因压缩把假设升级为事实。

入口归一化 DTO 另保存 `policyId / policyHash / platform / apiVersion / configModel`、`permissionState=declared|defaulted|unknown`、`permissions: string[] | null`、`scopeComplete` 和 `coverageGaps`，以及配置内容摘要与 JSON pointer。unknown 使用 null，不伪装为空数组；defaulted 必须引用匹配规则。raw-only/invalid 配置只形成缺口，不生成推测组件。具体降级规则以总设计第 3 节为准。

## 3. 后端服务 API

以下路径为插件内部 API，在宿主经 `/api/plugins/arkreverse.security-agent` 代理；用户不直接连接后端进程。

| 方法与路径 | 含义 |
|---|---|
| GET /status | 插件/宿主 API、存储 schema、模型连接可用性，不返回密钥 |
| POST /entry-preview | 按当前 attachment 枚举候选，返回 snapshot、scopeComplete 和缺口 |
| POST /runs | 校验完整配置、预算和快照，幂等创建，202 返回 runId |
| GET /runs?cursor= | 历史运行，分页 |
| GET /runs/:id | 一致性投影与 eventSeq、配置、统计、停止原因 |
| POST /runs/:id/commands | pause / resume / stop / revise-budget，带 commandId 与 expectedRevision |
| GET /runs/:id/components、/risks、/findings | 过滤、稳定游标分页，明确 total 是否已知 |
| GET /components/:id/rounds/:roundId | 轮次、策略、证据和提交状态 |
| GET /traces/:id | 路径、候选边、防护与反证 |
| GET /sessions/:id、/sessions/:id/contexts/:contextId | 会话分支、上下文清单、压缩版本，不回显凭据 |
| GET /evidence/:id?offset=&limit= | 有界正文、摘要、locator；默认 32 KiB、最大 256 KiB |
| GET /events?runId=&after= | SSE 持久事件回放；先回放再转实时，保持序列 |
| GET/POST /model-profiles；POST /model-profiles/:id/test | 读取脱敏配置、保存 revision、测试能力 |
| POST /runs/:id/exports | 创建 JSON/Markdown/HTML 导出作业，返回 jobId；不从模型接受任意路径 |

```
// 通用命令体
{ "commandId": "uuid", "expectedRevision": 12, "command": "pause" }
```

结构化错误：`code, message, retryable, requestId, details`。主要 code：INVALID_ARGUMENT、REVISION_CONFLICT、SNAPSHOT_CHANGED、PROJECT_DETACHED、CAPABILITY_DENIED、BUDGET_EXHAUSTED、PROVIDER_RATE_LIMIT、PROVIDER_AUTH、CONTEXT_OVERFLOW、STORAGE_UNAVAILABLE、EVENT_GAP。命令 revision 冲突返回 409 和最新 revision；UI 重新加载后让用户重试，不覆盖新状态。

## 4. 事件与请求重放

```ts
type DomainEvent = {
  schemaVersion: 1; seq: number; eventId: string; runId: string;
  aggregateId: string; revision: number; occurredAt: string;
  type: string; payload: unknown;
};
```

关键事件：run.created/state-changed、component.state-changed、round.committed、risk.linked、trace.updated、finding.reviewed、context.compacted、session.forked、request.usage、budget.changed、project.detached、report.ready。UI 只依赖已提交事件。模型输出增量和调试日志为易失 stream，不参与事务，也不能恢复成事实。

持久事件与实体修改同事务。前端重放按 seq；inbox 按 eventId 去重。UI 最近事件保留在内存小窗口，其余按游标从数据库查询。事件清理后若请求游标过旧，返回 EVENT_GAP，并要求重新拉快照。运行期间原则上保留全部 domain events；token delta 不落 domain event 表。

## 5. 表结构与事务边界

单个插件后端进程拥有数据库写权限，同步 SQLite 操作保持短小。模型/网络/大型文件读写全部在事务外。最低表集合：

| 表 | 主键/唯一约束 | 主要内容 |
|---|---|---|
| runs / run_configs | runId；configHash | 项目、快照、冻结配置、状态、revision、父运行 |
| components / rounds | taskId；UNIQUE(taskId, roundNo) | 状态、空轮、累计轮数、范围、策略、暂存与提交 |
| phase_intents / phase_receipts | stepKey；每 stepKey 最多一个已接受 receipt | 调用意图、snapshot/config、起始/终止 checkpointRef、已接受 actionRefs、结果与 coverage 摘要、领域 revision |
| domain_actions | actionId；UNIQUE(stepKey, commandFingerprint) | 服务端规范化业务命令、payloadHash、原结果、变更结果；toolCallId 另作关联信息 |
| risk_sites | riskId；UNIQUE(runId, fingerprint) | 稳定位置和类别；跨运行只复用摘要，不直接混合结论 |
| component_risks | UNIQUE(taskId, riskId) | firstRoundId、上下文可达性、追踪状态 |
| traces / trace_edges | traceId；edgeId | 传播、条件、防护、证据、精确/候选状态 |
| findings / finding_traces / reviews | findingId；reviewId | 根因、合并记录、独立核验、人工备注 |
| evidence / blobs | evidenceId；hash | 不可变证据描述和内容寻址对象 |
| coverage / work_items | scopeKey；workId | cursor、已查范围、业务任务类型、优先级、准入状态；Agent 内部执行由 Deep Agents 管理 |
| sessions / messages / context_manifests | sessionId；(sessionId, seq)；contextId | SDK thread/namespace/checkpoint 索引、只读消息投影、每请求上下文清单；权威会话由 SDK checkpointer 保存 |
| summaries / summary_sources | summaryId；(summaryId, sourceId) | 框架摘要与外置材料的只读审计投影、保留项及验证结果 |
| model_profiles / model_requests / request_attempts | profileId+revision；requestId；attemptId | 脱敏配置、usage、预留、传输状态、响应 hash |
| budget_reservations / usage_ledger | reservationId；usageId | 请求预留、实际结算、未知费用及预算 revision |
| outbox / inbox / events / commands | eventId；eventId+consumer；seq；commandId | 消息交付、投影、命令去重 |
| migrations / exports | version；exportId | schema 升级、导出作业和产物身份 |

RiskSite 在一轮中暂存，round commit 事务：校验 attachment/revision 与 stepKey 收据 → 发布该 round 首次关联 → 计算新增 → 决定 emptyStreak/状态 → 更新业务 coverage/work queues → 生成 outbox/events。重放按 roundId 和 firstRoundId 计算，不能因暂存条目已存在而把新增变成零。活跃未提交轮次不对其他组件传播已确认关联，跨组件 outbox 在提交后投递。

domain_actions 结果与对应领域变更在同一事务提交。actionId/commandFingerprint 不直接使用可能重生成的 toolCallId，stepKey 不含 attempt/thread/epoch；重复命令返回已保存结果，已有 actionId 的载荷冲突拒绝执行。风险位置、组件关联、round commit、事件投递还有各自业务唯一约束，不以命令 hash 代替语义去重。完整的双存储恢复决策见[框架决策第 7 节](07-framework-selection.md#7-恢复与暂停)。checkpoint 和 receipt 无共同事务，任何恢复分支都不能直接据 SDK 状态改写已提交的领域计数。

证据正文先写临时文件、校验 hash 并原子 rename，再提交 evidence 行；事务失败可留下未引用 blob，由 GC 清理。数据库引用的 blob 不允许丢失。报告生成读取固定 committedSeq，流式读取分页，写入导出对象后登记 report.ready，不占用长数据库事务。

## 6. 存储目录与保留策略

```text
<pluginDataRoot>/arkreverse.security-agent/
  manifest-state.json
  state.sqlite[ -wal / -shm ]      领域数据和 step receipts
  agent-checkpoints.sqlite        Deep Agents / LangGraph 持久检查点
  scratch/                        每 thread 隔离的持久虚拟工作区
  blobs/sha256/xx/<hash>          原始工具返回、源码片段、响应、上下文包
  exports/<runId>/<exportId>/     Markdown / JSON / HTML
  tmp/                           原子写入临时材料
  logs/                          脱敏轮转日志
  backups/schema-<n>/             迁移前一致性备份
```

默认不把证据写回 .arkr，不修改核心 index.sqlite。数据库记录项目当前路径作为定位信息，重新打开时按 projectId+输入摘要核对。项目被移除时报告仍可读，继续分析需重新 attach。复制插件目录实现本地迁移；API key 不能随目录明文复制，需重新配置 SecretBroker。

默认保留完整运行元数据和被报告/上下文引用的证据；调试日志按体积轮转。磁盘不足暂停写入型任务并保持已有结果，不静默删证据。用户删除运行时，先终止该运行并删除其引用，再 mark/sweep 只回收无引用 blob；全文证据与审计消息的删除策略显式展示。已完成的压缩材料不因“不在最近上下文”而删除。

schema 升级先排空写者、备份、事务迁移，再激活新版本；失败回滚并停用该插件。降级只读旧版可识别导出，不直接打开新 schema 写入。证据格式与 provider transcript 各自带版本，不依赖供应商消息对象直接反序列化。
