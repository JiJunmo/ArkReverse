# Agent 架构与框架横向调研

调研日期：2026-11-16（Asia/Shanghai）。范围包含 TypeScript Agent/workflow 框架、持久执行运行时、上下文方案及安全分析产品的架构。结论来自官方文档、官方仓库和许可文件；未安装候选包、未运行 benchmark，也未验证 Electron 打包。文档/main 分支存在不等于对应能力已进入我们可以锁定的发布版。

后续决策：用户在调研后选择直接采用 Deep Agents TypeScript SDK，当前设计以[第 7 册](07-framework-selection.md)为准。以下保留调研时的候选判断和来源，不再作为尚待二选一的实施要求；宿主解耦、风险计数、证据身份和 GUI 设计保持有效。

## 1. 结论

确实有值得新增考察的方案：**Mastra 的一体化 TypeScript runtime 与 Observational Memory、eve + Workflow SDK、Restate 的 Durable Coroutines**。但“更新”不足以证明更适合 HAP 安全分析。

建议先确定框架无关架构：**代码控制的持久组件工作流 + 有界 Agent 执行 + 共享证据库 + 独立验证**。首版重点比较两条路线：

- A：LangGraph.js + LangChain `createAgent` + 所需官方 middleware；需要更完整上下文外置能力时再采用 Deep Agents 的相关实现或 SDK。
- B：Mastra Workflows + Agents + Memory，本地持久 storage；作为同级对照，重点验证恢复、压缩和打包。

按目前文档证据，A 是优先实现基线，B 是最值得做小规模集成验证的新候选；尚无实测证据宣布 B 已超过 A。Pi 组合不再优先；独立持久运行服务留到团队共享/云端批量分析阶段。

## 2. 项目的硬要求与筛选原则

| 要求 | 对框架的约束 |
|---|---|
| 已有 TS / Node / Electron 桌面程序 | 能作为库运行；首版尽量不新增 Python/.NET、容器或服务集群 |
| 每组件独立增量循环 | 明确状态、条件边、批次与独立暂停；不靠主 Agent 自由决定是否分析某组件 |
| 连续两轮无新风险停止 | 条件读取领域事务结果，不能看模型说 done 或漏洞数 |
| 长任务、断连、进程退出 | 分开验证会话持久化、主动 suspend、节点 checkpoint 和突发崩溃恢复 |
| 大量反编译/CFG/引用 | 工具结果有界、外置、按 ID 检索；摘要不能成为原始证据替代品 |
| 多模型与私有端点 | 不锁定单一供应商；压缩与自动重试也接受预算/路由约束 |
| 最终漏洞核验 | 独立上下文与证据重取；失败/未知保留，不能直接删除未动态复现候选 |
| 可分发插件 | 许可、依赖、原生模块 ABI、资源发现路径与升级恢复可审查 |

不以 GitHub star、宣传压缩率、厂商通用 benchmark 或“有 subagents”作为主要胜出依据。尤其不把 Python 有的功能默认算到 JS SDK 上。

## 3. 候选筛选矩阵

下表“适合程度”为本项目的工程判断，不是实测排名。

| 路线 | 已核对的能力/特点 | 本项目主要成本 | 结论及直接来源 |
|---|---|---|---|
| LangGraph + LangChain / Deep Agents | 图式流程、Agent loop、checkpoint；middleware 和 Deep Agents 补充摘要/上下文外置 | 仍需领域收据、资源配额、证据校验 | 首选基线；[LangChain](https://docs.langchain.com/oss/javascript/langchain/overview)、[Deep Agents](https://docs.langchain.com/oss/javascript/deepagents/overview) |
| Mastra | TS 工作流/Agent/Memory；循环、并行、持久 storage | 恢复策略、OM 审计和本地打包需验证 | 最强新增对照；[控制流](https://mastra.ai/docs/workflows/control-flow)、[存储](https://mastra.ai/docs/storage) |
| Pi SDK | 单 Agent 工具循环、会话与压缩可嵌入 | 另配工作流时带来跨存储与消息协议衔接 | 轻量执行候选，不优先叠加；[SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) |
| eve + Workflow SDK | TS Agent harness + 持久工作流；可自托管 | 独立服务/构建/World 后端及桌面接入；新版本需观察 | 跟踪，不直接作为首版底座；[部署](https://eve.dev/docs/guides/deployment) |
| Restate | Durable Functions / Virtual Objects / Coroutines，适合并发持久会话 | 独立 runtime server；服务端许可不等同 SDK 许可 | 服务化备选；[TS 编程模型](https://docs.restate.dev/develop/ts/services) |
| Temporal + OpenAI Agents SDK | 明确的 workflow / activity 恢复模型；已有官方 TS 集成 | 额外 server/worker 运维；当前集成文档标记 prerelease | 云端批量运行再考虑；[官方集成文档](https://github.com/temporalio/documentation/blob/main/docs/develop/typescript/integrations/openai-agents.mdx) |
| Inngest + AgentKit | 事件/持久执行、network state、自定义路由 | 耐久运行涉及 Inngest 部署；network 还需映射组件计数 | 服务化备选；[平台](https://www.inngest.com/docs/platform-overview)、[路由](https://agentkit.inngest.com/concepts/routers) |
| Strands TypeScript | 模型/工具/事件、Graph/Swarm、session persistence | session snapshot 与强持久步骤语义仍需逐项验证 | 保留备选；[当前 TS 源码入口](https://github.com/strands-agents/harness-sdk/tree/main/strands-ts)、[session](https://strandsagents.com/docs/user-guide/sdk/agents/session-management/) |
| Google ADK TypeScript | 官方 TS SDK、工具、graph/multi-agent 工作流 | 流程 API 演进与 provider/session 能力需核对 release | 跟踪；[官方 SDK](https://github.com/google/adk-js)、[流程迁移提示](https://github.com/google/adk-docs/blob/main/docs/workflows/patterns.md) |
| VoltAgent | TS workflow、循环/并行、可持久 suspension state | 官方 workflow 文档仍标 Preview；恢复和上下文方案需验证 | 次级对照；[workflow](https://voltagent.dev/docs/workflows/overview/) |
| Microsoft Agent Framework | Agent、harness、图工作流等集成 | 当前核对到的主 SDK 文档为 .NET/Python/Go；未确证同等 TS 核心方案 | 不为首版增加语言服务；[官方概览](https://learn.microsoft.com/en-us/agent-framework/overview/) |
| Vercel AI SDK 单独使用 | stopWhen / prepareStep、模型和工具循环 | 单独的 Agent loop 不等于完整持久 workflow；仍需大量宿主业务设施 | 可做执行层，不作为整套编排；[循环控制](https://ai-sdk.dev/docs/agents/loop-control) |

## 4. 新方案中真正值得借鉴的部分

### 4.1 Mastra：统一框架与后台观察记忆

Mastra 的工作流支持条件循环和有界 foreach 并行；Memory 与 workflow 均可接持久 storage。对我们而言，其吸引力是减少不同生态之间的 adapter 和状态衔接，而非“自动带来更高漏洞检出率”。[控制流](https://mastra.ai/docs/workflows/control-flow)、[存储域](https://mastra.ai/docs/storage)

Observational Memory 使用 Observer 将旧消息转成观察记录，Reflector 在记录继续增大后进一步归纳；原始近期消息与观察记录共同构成当前上下文。它针对连续多步骤任务，并支持本地 LibSQL 存储。[官方 OM 文档](https://mastra.ai/docs/memory/observational-memory)

可借鉴做法：后台整理已完成的分析片段，降低下一次请求前集中压缩的压力。但风险点、PC、路径条件、防护与反证仍放在结构化证据库；OM 仅保存进展/解释/待查摘要。不能采用“摘要说这里安全，所以不再查看原始证据”的策略。Observer/Reflector 的调用也计入预算，必须隔离组件会话，避免错误共享调用者前提。

Mastra 不只有 suspend 后快照；Workflow reference 还提供运行快照持久策略、活动运行重启选项和不同存储版本。具体行为与 engine/adapter/配置有关，不能只读 suspend 教程就宣布任意 kill 后都能原地继续；也不能反过来认定它只支持主动暂停。[WorkflowOptions](https://mastra.ai/reference/workflows/workflow)、[suspend/resume](https://mastra.ai/docs/workflows/suspend-and-resume)

许可需按实际包核验：当前仓库非 ee 区域为 Apache-2.0，ee 目录有独立许可。首版只评估所需基础包，不把整个仓库都记为同一许可。[官方 LICENSE](https://github.com/mastra-ai/mastra/blob/main/LICENSE.md)

### 4.2 eve：更完整，但刚发布的上层 runtime

官方 changelog 记载 eve v1.0.0 于 **2026-11-15** 发布。它组装 Agent、memory、subagents、工具和 Workflow SDK；支持自托管 Node 服务。属于本轮发现的近期候选。[发布记录](https://eve.dev/changelog)、[入门](https://eve.dev/docs/getting-started)

对我们的限制是部署形态：自托管依赖 workflow world、模型与可选 sandbox 等后端；关闭默认工具并嵌入桌面还需专门适配。Workflow SDK 的 Local World 文档定位为开发/测试，不能直接把它当成已经证明可靠的桌面生产后端。[eve 部署](https://eve.dev/docs/guides/deployment)、[Workflow 部署](https://workflow-sdk.dev/docs/deploying)

判断：值得跟踪，更适合作为完整 Agent 应用平台评估；当前没有证据表明它比库内 LangGraph/Mastra 更省 ArkReverse 的集成工作。刚到 1.0 也不等于项目不成熟，只表示我们需要核对选定版本的实际兼容和升级历史。

### 4.3 Restate：持久协程与组件实体

Restate 在 **2026-11-03** 发布了 TS Durable Coroutines 的官方介绍，支持一个 handler 内多个多步骤任务并发执行。Virtual Object 可以用组件 ID 定位有状态实体，与“组件拥有独立循环状态、接受晚到线索”的模型相近。[发布介绍](https://restate.dev/blog/durable_coroutines)、[Virtual Objects / Workflows](https://docs.restate.dev/develop/ts/services)

这是服务化架构的有价值方向，但不能因官方性能数字就推断我们的模型/反编译流程会更快。它需要 runtime server，部署与核心工作流代码约束也要纳入交付；不适合作为桌面零额外服务的默认前提。

许可明确区分：TS SDK 为 MIT，当前服务端 LICENSE 为 BSL 1.1，文件明确说明它不是开源许可证。这里仅记录许可事实，不推断具体商业用途的法律结论。[SDK 说明](https://docs.restate.dev/develop/ts/services)、[服务端 LICENSE](https://github.com/restatedev/restate/blob/main/LICENSE)

## 5. 现有路线中容易误判的点

1. **LangGraph 无需再叠 Pi 才能有 Agent。** LangChain createAgent 基于 LangGraph；官方 middleware 已覆盖摘要、重试、fallback、模型/工具调用上限，Deep Agents 进一步组装 context offloading 等能力。[Agent](https://docs.langchain.com/oss/javascript/langchain/agents)、[middleware](https://docs.langchain.com/oss/javascript/langchain/middleware/built-in)
2. **不必默认引入完整 Deep Agents harness。** 我们的组件枚举、轮次和停止规则已明确，首先验证精简 Agent + 需要的 middleware。需要文件式上下文外置/skills/专用委派时再引入对应能力，避免把自主 task 委派误当成稳定组件调度。[Deep Agents 定制](https://docs.langchain.com/oss/javascript/deepagents/customization)
3. **节点重放不等于外部动作 exactly-once。** LangGraph 官方明确节点重试/恢复会重执行，外部动作需要幂等。选任何库都保留 request/step/action 收据与 unknown 费用处理。[故障边界](https://docs.langchain.com/oss/javascript/langgraph/fault-tolerance)
4. **新教程可能使用旧 API。** ADK 当前流程文档已提示 Python/TS 的 SequentialAgent、ParallelAgent、LoopAgent 被弃用并转向 graph；Strands 旧 TS 仓库已迁移到 harness-sdk。最终须按锁定发布版核对，不能复制旧循环示例。[ADK 提示](https://github.com/google/adk-docs/blob/main/docs/workflows/patterns.md)、[Strands 迁移](https://github.com/strands-agents/sdk-typescript)

## 6. 推荐的架构改进

以下是结合调研与 HAP 分析需求作出的设计推断，不是某个框架开箱即用的模板。

```mermaid
flowchart TD
    E[HAP 入口清单] --> C[持久组件工作流 A / B / N]
    C --> D[发现批次]
    D --> R[确定性校验、风险身份与去重]
    R --> T[有界链路任务]
    T --> K[提交轮次、更新待查范围]
    K --> S{两次有效无新增或轮数上限?}
    S -->|继续| D
    S -->|结束| M[跨组件整理]
    D <--> B[共享证据与线索库]
    T <--> B
    B --> M
    M --> V[独立验证]
    V --> O[按根因合并报告]
    W[受全局配额控制的 Agent 执行器池] -.执行发现与追踪.-> D
    W -.-> T
```

保留“一个组件一个逻辑 Agent/工作流”，但不把它等同于永久驻留的模型会话或独占一个进程。任务状态持久，执行器只领取有限工作；在阶段/批次边界可以压缩或重建上下文。工具、模型请求和反编译分别限流。

具体变化：

- **组件工作流保有所有权**：roundNo、emptyStreak、risk associations、coverage、pending work 与 inbox 都属于组件状态，执行器替换不影响计数。
- **以工作为单位调度**：discoverBatch / traceBatch / verifyFinding 为有界工作，避免一个大组件占满全部资源；初版仍让同组件发现与追踪顺序执行，不引入共享会话并写。
- **共享结构化证据，不广播全部对话**：公共函数原始事实/摘要可复用，入口可达性、调用者权限和参数条件各自验证。共享库不是把一个 Agent 的推断自动提升成全局事实。
- **发现范围显式推进**：保存 frontier/cursor 和未展开边；双空轮要求两次有效搜索，失败、未读分页和未处理线索不算。
- **Agent 状态与证据状态分离**：框架记忆负责执行连续性；证据库保存定位、条件、反证和结论。领域事实不依赖有损摘要。
- **独立核验按候选执行**：验证 Agent 读取命题和原证据，避免只复述发现会话的摘要。模型一致意见不能替代原指令或设备观测。

这些做法与公开的多 Agent worker、外置记忆和长期任务结构化交接经验相符，但是否改善我们的检出率仍需受控 HAP 验证。[Anthropic 上下文工程](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)、[长期任务 harness](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)

## 7. 安全分析专用项目：借鉴结构，不直接拿来替代底座

Strix 的公开项目强调多 Agent 动态测试与实际验证，运行需要 Docker；Shannon 的公开架构有候选整理/去重、验证队列和报告阶段。这些可以借鉴“发现与验证分阶段”的设计。[Strix README](https://github.com/usestrix/strix)、[Shannon 架构](https://github.com/KeygraphHQ/shannon#architecture)

但两者面向应用/网络或 Web/API 的工具链，不是已确认支持 HAP/ABC 的可嵌入宿主 SDK。Shannon 的“没有实证利用就不报告”策略也不能直接搬过来：我们的风险点和静态待验证候选必须保留，循环停止仍只看新风险，不看是否得到漏洞。不是有安全 Agent 成品就能省掉鸿蒙入口、字节码和权限模型。

## 8. 进入最终选型前的对照验证

调研时提出的 A/B 对照场景保留如下；按后续选定 Deep Agents 的决策，首版将其作为同一方案的接入验收，不再要求实现另一套框架。使用 ToolPort、FakeAgentPort、受控 HAP 和运行配置执行：

| 场景 | 验收要求 |
|---|---|
| 新增 `[6,0,2,0,0]`、漏洞始终为 0 | 第 5 轮停止；失败尝试不增加空轮 |
| 同一个组件两种不同策略复查 | cursor 与 gap 完整；无新增结论可回查 |
| 多组件重复发现公共风险 | 全局位置去重、每组件关联与追踪不丢 |
| 主动 pause / kill / 断网分别测试 | 明确恢复粒度；不把半响应动作当完成 |
| 模型完成、领域提交、框架 snapshot 各边界崩溃 | 幂等收据一致，已完成动作不重复应用 |
| 连续多轮大量源码/CFG 输入 | 上下文有界、risk/work ID 与关键条件可回取 |
| 自动摘要/OM/重试 | 每次模型调用都受配额与费用账本约束 |
| 晚到跨组件线索 | 对应组件可在累计上限内恢复，不无限新建循环 |
| Electron 打包、无开发目录启动 | 无额外用户安装服务；原生依赖、资源与凭据路径正确 |

实测记录自定义 adapter 代码量、依赖/打包体积、状态恢复正确性、全请求 usage 覆盖、摘要引用保真和执行等待，不采用无数据的百分制评分。当前按第 7 册直接验证 Deep Agents；其他候选保留为调研材料，不参与首版全部实现。
