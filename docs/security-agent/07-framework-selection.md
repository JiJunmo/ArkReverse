# 框架决策：直接采用 Deep Agents SDK

状态：2026-11-16，按用户选择将 **Deep Agents TypeScript SDK** 作为首版设计基线。尚未安装或锁定依赖，集成与 Electron 验收仍需执行。本册为当前决策；[横向调研](08-architecture-survey.md)保留为决策依据。

## 1. 选择与范围

直接使用 `deepagents` 的 `createDeepAgent` 创建分析 Agent，复用其工具循环、摘要、大结果外置、流事件及底层 LangGraph checkpointer。模型与工具采用 LangChain 接口。首版不再叠加 Pi，不另写通用 Agent 框架，也不在 SDK 外再套一套自定义 StateGraph 来表达同一组件循环。

“直接使用”指嵌入开源 SDK，而不是部署 Managed Deep Agents、Agent Server 或 LangSmith；这些都不是桌面插件的前置条件。Deep Agents 本身使用 LangChain/LangGraph，因此使用其 checkpointer 等底层 API 属于同一生态接入。[SDK 概览](https://docs.langchain.com/oss/javascript/deepagents/overview)、[定制接口](https://docs.langchain.com/oss/javascript/deepagents/customization)

## 2. 组件循环与工具循环分开

```text
RunCoordinator（业务代码：持久运行、组件准入、阶段汇总）
  ├─ ComponentLoop A：发现批次 → 追踪批次 → 原子提交 → 判断继续
  │       └─ 直接调用 Deep Agent A，使用独立 thread
  ├─ ComponentLoop B
  │       └─ 直接调用 Deep Agent B，使用独立 thread
  └─ 整理 / 独立验证 / 报告：专用 Deep Agents 与独立 thread

Deep Agent 内部：模型 → 工具 → 模型 → … → 本次调用结束
```

外层 ComponentLoop 只实现本产品的业务顺序、有效轮次、停止条件和已完成阶段恢复，规模为少量 service/纯函数，不建设通用图执行/租约/脚本引擎。内层多次模型与工具调用由 SDK 完成。一次 invoke/stream 结束不等于业务收敛；先核对 finish-step、证据、分页与待查队列，再提交本轮。

保持 `emptyStreak>=2` 或 `roundNo>=maxRounds`，漏洞数不参与。SDK recursion limit、模型调用上限、工具调用上限只是资源防失控保护，不等于业务轮数。达到限额但未完成本批次时记录 yield/partial，不冒充有效空轮。

## 3. 模块职责与目录

| 模块 | 我们实现的业务内容 | 框架复用内容 |
|---|---|---|
| RunCoordinator / ComponentLoop | 固定组件清单、轮次、停止、跨组件重入队、最终阶段 | 无需另写通用状态图 |
| DeepAgentFactory | 角色 prompt、模型、工具、middleware、backend、checkpointer 组装 | createDeepAgent |
| AgentRunner | invoke/stream、取消、检查点定位、阶段收据、标准事件 | Agent 工具循环、流式执行 |
| SessionRegistry | component/role → thread/namespace/checkpoint，快照与配置版本 | SDK 内部会话状态与 LangGraph persistence |
| ToolAdapter / EvidenceBackend | 宿主查询、领域提案、只读证据与隔离 scratch | LangChain tools、Deep Agents backend 协议 |
| ContextPolicy / SummaryValidator | 固定事实、证据选择、摘要条件/ID 校验与审计 | 框架摘要、工具结果外置和上下文重建 |
| BudgetedModel / ResourceBroker | 所有模型调用的配额、usage、重试归属 | LangChain model 接口与官方限制 middleware |
| Domain repositories | 风险、Trace、Finding、Coverage、round/step receipt | 不放进有损聊天摘要 |

```text
src/agents/
  deep-agent-factory.ts          创建固定角色 Agent
  agent-runner.ts                SDK 调用、取消与阶段收据
  session-registry.ts            thread/namespace/checkpoint 索引
  role-config.ts                角色与工具策略
src/middleware/
  phase-tool-policy.ts          每阶段可用工具、禁止所有子 Agent 委派
  context-policy.ts             固定锚点和证据检索
  summarization-policy.ts       配置/替换框架摘要与领域校验
  event-audit.ts                实际请求上下文与活动投影
src/models/
  model-factory.ts               LangChain provider 组装
  budgeted-model.ts              每请求预算、并发与 usage
  registry.ts / router.ts / request-ledger.ts
src/backends/
  evidence-backend.ts            不可变证据虚拟访问
  scratch-backend.ts             每 thread 的持久隔离工作区
  checkpoint-factory.ts          持久 saver 配置
src/application/
  run-coordinator.ts / component-loop.ts / round-commit-service.ts
```

其余宿主协议、domain、storage、transport 和 web 按原设计。删除原 Pi harness/session/provider 实现目录，以及单独 component-graph/finalization-graph 目录的实现计划。

## 4. 权威数据分区与无共同事务

每个组件使用独立 Deep Agent thread；discover/trace 在同一组件会话中按阶段推进，阶段切换注入新的任务包与只读业务锚点。verifier 每个命题使用全新 thread，不继承发现对话。共享同一个 compiled Agent 配置也必须按不同 thread 和运行上下文隔离；同一 thread 不并发 invoke。

| 存储 | 权威内容 |
|---|---|
| `agent-checkpoints.sqlite` | SDK/LangGraph 保存的会话、工具执行状态和摘要后上下文 |
| `state.sqlite` | 组件轮次/待查队列、风险、证据索引、阶段收据、预算与 UI 事件 |
| 证据 blobs / backend | 原始配置/源码/指令/图，外置结果与 scratch 的持久内容 |

不再维护 Pi JSONL 会话，不把另一份 messages 数组当权威对话。ContextManifest 是每请求实际上下文的审计清单，session/message/summary 表是 checkpoint 的索引或只读投影。领域轮次与 SDK checkpoint 分属不同事务，恢复必须对账。

这是首版最大的工程风险：两套存储分别对各自数据权威，并不存在覆盖二者的共同提交点。SDK checkpoint 只证明框架曾保存该状态，不能证明 round/step 已提交；领域 receipt 也不能证明 SDK 已经结束该次执行。第 7 节的恢复协议及第 8 节的故障注入必须先验证，通过后才能进入完整单组件闭环。

持久 checkpointer 优先验证官方 JS SQLite saver；它当前依赖 better-sqlite3，必须在锁定版本下做 Electron ABI/打包验证。MemorySaver 仅用于测试。若确需 node:sqlite 兼容适配，只实现 saver 协议并做契约测试，不重写运行时。[检查点](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)、[SQLite saver 依赖](https://github.com/langchain-ai/langgraphjs/blob/main/libs/checkpoint-sqlite/package.json)

两种驱动只访问各自数据库文件，不交叉写同一个文件；同目录或同属 SQLite 不构成跨库原子事务。验证锁定的 Electron/Node/架构矩阵，使用正式打包方式加载 saver 与 node:sqlite，实测读写、WAL、关闭、杀进程恢复、备份和重开。开发模式能 import 不能作为 ABI 验收。门槛前置到开发计划 0-A，并在发行阶段重复验收。

## 5. 工具、文件系统和委派的约束

SDK 的自定义 `tools` 参数不代表只有这些工具：默认 harness 还可能带文件系统和 general-purpose subagent。工厂需检查实际暴露工具清单，应用阶段工具白名单，并通过已验证的配置/middleware 去除或阻止未授权工具，不能仅传 `subagents: []` 就声称没有默认委派。[当前 JS 工厂源码](https://github.com/langchain-ai/deepagentsjs/blob/main/libs/deepagents/src/agent.ts)

**首版禁止 Agent 派生任何子 Agent，包括固定 helper、general-purpose、同步、异步及动态委派。** 组件、整理、独立验证和报告 Agent 全部由 RunCoordinator 显式创建，彼此是应用调度的同级任务。摘要 middleware 直接调用受预算控制的摘要模型，不获得创建 Agent 的权限。发现、追踪、核验工具权限分离。

工厂按锁定 SDK 版本生成最终工具 schema 清单并与角色/阶段白名单比较：发现新增或未知工具时拒绝启动；阶段切换后重新校验。禁止的委派入口必须从模型可见工具中移除，调用路径仍以 middleware 拒绝执行作为第二道约束。若某版本无法移除默认委派工具，则接入门槛不通过，不能靠提示词宣称已禁用。分别注入模型直接调用、嵌套调用和内部调用测试，断言未创建子 thread/Agent、未产生委派模型请求；合法的 middleware 摘要调用另行验证预算。

框架文件系统使用插件自己的虚拟 backend，证据只读、scratch 每 thread 隔离，不把真实工程根目录作为任意读写空间。默认外置大结果必须落持久 backend；原始证据还保存独立摘要与 locator，不依赖 scratch 作为唯一存档。

## 6. 上下文、压缩与模型管理

复用 Deep Agents 的摘要与结果外置机制。固定锚点、risk/work ID、路径条件、防护和反证保留在领域库；每次模型请求重新读取必要锚点。摘要策略通过框架公开配置/可替换 middleware 适配，不使用 Pi hook 名称，也不另写通用 compactor。[上下文管理](https://docs.langchain.com/oss/javascript/deepagents/context-engineering)

首版要求：可取得摘要输入来源、输出及模型 usage，摘要引用通过校验后才能进入有效上下文；关键业务事实不允许仅存在于摘要中。若选定版本不提供摘要提交前校验，需要替换摘要 middleware 为受控实现并复用其切片/外置能力，不能默默跳过校验。

模型由 LangChain provider 包提供，主模型和摘要模型均显式使用归属当前 Agent 的用量统计 wrapper，覆盖自动摘要和重试。组件与验证 Agent 的账本独立；运行汇总仅求和，不设置任务总 Token 硬上限，也不使用官方模型/工具调用次数限制作为正常分析停止条件。

## 7. 恢复与暂停

先持久化稳定 `stepKey=(run,component,round,phase,batch)` 和调用意图，再调用 Agent。工具提案按 actionId 幂等写领域库；完整阶段结果通过校验后保存 receipt。本轮完成后用领域事务提交新增数、emptyStreak、覆盖、pending 和 outbox。

`stepKey` 不含 attempt、thread、session epoch 或模型输出。`toolCallId` 只是供应商调用关联 ID：模型重生成时可能变化，不能直接充当跨恢复幂等键。工具适配器使用服务端规范化的业务命令键（stepKey、操作类型、目标实体与有效载荷摘要），在同一领域事务中保存 actionId、payloadHash、结果及实际变更；重放同一命令返回原结果。同键异载荷拒绝覆盖；不同命令但语义重复的风险/关联由领域唯一约束去重。复杂 Trace/备注的语义去重不能只靠文本 hash。

阶段 receipt 保存 stepKey、snapshot/config 身份、起始 checkpointRef、已接受 actionRefs、结果摘要、coverage、领域 revision 和已知终止 checkpointRef（未知时为空）。receipt 发布前必须满足该阶段完成条件；只有 round commit 可以推进 roundNo/emptyStreak，并以唯一 roundId + revision 防止重复计数。

恢复先冻结该 thread 的准入并核验 snapshot/config，按下面的决策执行：

| 持久状态 | 恢复动作 |
|---|---|
| 已有 round/step receipt，SDK 也已确认终止 | 直接复用已接受结果，进入下一个未完成阶段，不重发输入 |
| receipt 已提交，但 SDK checkpoint 仍 pending 或终止未知 | 不再续跑旧 pending；保留旧 thread 审计，以已接受领域结果重建新 epoch/thread 后继续，记录父 checkpoint |
| 无 receipt，SDK 有可恢复 pending | 核对 stepKey 和 action 收据，按 SDK 恢复协议继续；工具重放返回幂等结果，不重复应用变更 |
| 无 receipt，SDK 已结束但领域阶段未提交 | 从持久完整输出/已接受提案重建阶段结果，校验后提交；不能仅凭“Agent 说完成”补记成功 |
| 无 receipt，SDK checkpoint/完整响应缺失或状态矛盾 | 标记 recovery-required 或 outcome-unknown；无法证明安全恢复时保持 interrupted，不猜测完成或默认重发 |

第一、二类都以领域 receipt 的业务结果为准，不用较旧 SDK 状态回滚它；第三、四类未完成对账前不计算有效轮次。请求结果未知的费用继续保守预留。该协议保证的是本地领域动作幂等和状态可解释，不承诺外部模型请求不会重复执行/计费。备份与迁移必须保存检查点库、领域库、证据对象及对应身份，不能只拷贝其中一个数据库。

重启首先检查领域 round/step receipt：已提交阶段不再重新输入同一请求；未完成阶段查询对应 thread/checkpoint，按锁定版本的恢复语义处理 pending 执行。不能把重复发送用户输入当作恢复；外部动作结果未知时保留 unknown，模型费用也保守结算。SDK checkpoint 不保证外部副作用 exactly-once。[重放边界](https://docs.langchain.com/oss/javascript/langgraph/fault-tolerance)

暂停停止准入并取消在途请求，保存最近有效检查点及未完成工作；恢复仍受原累计轮数限制。模型切换/会话重建增加 session epoch 或创建带 parentCheckpointRef 的 thread，组件计数保持不变。

## 8. 接入验证门槛

1. 仅用 Deep Agents SDK 完成一个组件的五轮测试 `[6,0,2,0,0]`，不另构建外层 StateGraph；漏洞始终为零也在第 5 轮结束。
2. 实际枚举工具，验证所有子 Agent 委派均移除并拒绝执行，文件工具符合白名单；两组件与 verifier 的上下文、scratch 和检查点隔离。
3. 强制触发摘要与大结果外置，重启后正文可回取，risk/work ID、条件、反证和 usage 不丢失。
4. 所有模型调用（含摘要/重试）均计入所属 Agent 的独立用量；运行汇总不能中止其他 Agent，也不能把失败调用计作成功空轮。
5. 对第 7 节全部恢复分支，在调用意图、请求/工具结果固化、领域动作提交、SDK checkpoint、阶段 receipt 和 round commit 前后设置确定性故障点并强杀进程。使用相同数据库反复恢复，包含“领域领先”和“checkpoint 领先”、toolCallId 改变、同键异载荷、证据文件缺失。断言风险/事件/轮次不多算，已提交结果不回滚，未知请求费用保留。先用 FakeModel 验证，再验证锁定 SDK；不以仅测试正常暂停代替。
6. 完成前置 ABI/打包门槛及入口枚举门槛：node:sqlite 与 saver 分库验证；按固定 EntryNormalizationPolicy 解析 evidence.value，JSON5 raw-only 和 scopeComplete=false 的样本不误报完整覆盖。发行时重复 ABI 与重启验证。

这些是选定方案的实施门槛，不意味着继续进行无限框架比选；遇到缺口优先通过受控配置/middleware 解决，并记录明确的上游限制。
