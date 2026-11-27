# ArkReverse 安全分析 Agent 收敛与性能优化设计文档

> **文档状态**：运行暂停与恢复、最终报告提交、已完成会话的空间回收及请求用量诊断已实现。真实样本的收敛速度与上下文指标仍待对照测量。  
> **目标模块**：`packages/security-agent`、`packages/analysis-gateway`、`packages/workbench`（报告与状态展示）  
> **前置背景**：承接 [HAP 多 Agent 安全分析插件设计](SECURITY-AGENT-DESIGN.zh-CN.md)，针对真实大型商业 HAP 样本暴露出的“单组件 3.5 小时未收敛、3,000 万+ Token 消耗、GB 级 checkpoint 膨胀”问题，参考业界成熟方案给出从基础设施、工作流状态机到提示词的系统性重构方案。

---

## 1. 问题基线与真实样本取证

### 1.1 真实样本运行剖面（商业浏览器 `MainAbility`）

选取真实运行记录（`state.sqlite` 200 MB、`sdk.sqlite` **1.87 GB**；历史另一项目 `sdk.sqlite` 达 **3.48 GB**），目标组件仅 1 个（`MainAbility`），模型配置为 `volcengine/deepseek-v4.1-flash`（`contextWindow = 128,000`，深度思考模式），总运行 `3 小时 28 分钟`（12,514 秒），最终因超时和断连以 `partial` 中止且 `findings = 0`。

| 指标 | 实测值 | 异常说明 |
|---|---:|---|
| 总耗时 | **12,514 秒（3h 28m）** | 仅 Round 1 就消耗 **2h 23m**，Round 2 跑了 1h 05m 中止 |
| LLM 调用总耗时 | **12,151 秒（占 97.1%）** | 380 次请求：365 次分析均值 28.2s + **15 次摘要压缩均值 125.0s（占 31.3 分钟）** |
| ArkReverse 工具耗时 | **410 秒（占 3.3%）** | 537 次逐调用历时合计，平均 764 ms。去重叠后占用约 **336 秒（2.7%）** |
| Token 消耗 | 输入 **3,050 万** / 输出 **68.6 万** | 单次输入均值 **80,689 Token**（请求体中位数 422 KB、最大 707 KB）；`reasoning` 占输出 59.2% |
| 请求内工具数 | 平均约 **1.5 工具/分析请求** | **51.0%** 的 LLM 回合只调用 1 个工具；`get_graph` 仅调用 **1 次**，`search` 高达 137 次 |
| 阶段耗时拆解 | `r1:discover` 10.6m → `r1:trace:b1` **80.1m** → `r1:trace:b2` **49.2m** → `r2:discover` 26.3m → `r2:trace:b1` 36.3m | 单个 6 风险追踪批次耗时 80 分钟（152 次 LLM 调用） |
| `sdk.sqlite` 体积 | **1.87 GB**（746 checkpoints） | 单条 checkpoint 最大 **4.70 MB（904 条 messages）**，均值 2.50 MB |
| 产出与收敛 | 17 风险 / 17 条 trace / **0 findings** | 17 风险里 **16 个是分发器/入口壳**；10 个未翻页查询组仍在 `query-continuations` 中 |

### 1.2 根因的三层归属矩阵

本次运行可确认两类问题。阶段长时间未提交结果，且普通查询分页游标被读取为后续待办。串行模型请求占了绝大部分耗时，提示词、上下文和模型选择的贡献需要用单变量对照确认。

| 根因编号 | 现象与代码证据 | 归属层 | 为什么无法靠单层修补 |
|---|---|---|---|
| **R1** | `analysis-tools.ts:603-610` 将所有未翻完页的 `nextCursor` 永久写入 `query-continuations` 并回灌 `pendingWork`，导致 `component-loop.ts:145` 中 `hasPendingWork` 恒为 `true` | **基础设施 / 工作流 Bug** | 查询组未读到末页时持续进入待办，空轮无法计入收敛 |
| **R2** | `json-round-agent.ts:67` 跨轮次、跨阶段复用同一 `threadId`；`SummarizationMiddleware` 不物理删除 LangGraph `state.messages`；`durability: "sync"` 每步全量写盘 | **Agent 基础设施** | 导致 80K 常驻上下文、15 次 125s 压缩、压缩失忆重查（`"Re-verified..."`）和 1.87 GB 写放大 |
| **R3** | `analysis-result.ts` 与 `json-round-agent.ts:175-191` 缺少四态判决，Schema 强制每条 `trace.steps[]` 必须有真实 `pc`，安全路径也被迫调 75 次 `get_disassembly` 打点 | **工作流协议与提示词** | 代码 Schema 堵死了“命中强守卫立刻剪枝结案”的路径 |
| **R4** | 缺少函数/Sink 级安全合约缓存，导致浏览器 `Native/Phone/Search/HotWord/WeiXin` 等多个 `WantHandler` 反复下钻同一底座（`tabLogic.newTab`、`DeeplinkApiImpl`、`WebPageController`） | **基础设施与提示词** | 缺少跨批次可复用的结构化合约表，仅靠零散 `notes` 模型不敢直接信任 |
| **R5** | 收敛判据依赖模型自由生成的 `pendingWork: string[]` + 连续两轮空转（`emptyRoundsToStop: 2`）；`discover.md:14` 又把分发器记作 `risk_site` | **工作流状态机与提示词** | 自由文本待办自我繁殖，一个分发器风险展开成 50+ 函数子树，没有清晰终点 |
| **R6** | `attack-surface.ts` 只提供函数名清单、未预拉入口源码和 1 跳调用图；`security-service.ts:395` 未设兜底 `recursionLimit`（默认 10,000）；`query-scheduler.ts:34` 的 `DEFAULT_MAX_HEAVY = 1` 强制重工具串行 | **工作流与网关** | 模型前几十轮盲搜热身，且并行调用读函数时在网关层被排队串行化 |

---

## 2. 业界成熟方案借鉴与映射

调研 GitHub 上成熟的移动端/代码库级安全审计 Agent 开源方案，最具架构参考价值的是以下三个项目（而非仅做工具桥接的 `jadx-ai-mcp` / `Mobilytix` 或依赖人工盯盘的 `Android-Pentesting-Skill`）：

| 参考项目 | 核心机制 | 直接解决 ArkReverse 的哪个痛点 |
|---|---|---|
| **[GitHubSecurityLab/seclab-taskflows](https://github.com/GitHubSecurityLab/seclab-taskflows)** & **[seclab-taskflow-agent](https://github.com/GitHubSecurityLab/seclab-taskflow-agent)**<br>（GitHub 官方安全实验室，实战检出 OsmAnd / Wikipedia 等真实 Android 漏洞） | 1. 反对单长会话自由漫游，用声明式流水线驱动；<br>2. 先枚举有限入口落表 `mobile_entry_point`；<br>3. 每个入口/子任务起**独立短会话**，结论落结构化 `audit_notes` 与 `audit_result`（显式 `has_vulnerability` 判决）。 | 直接解决 **R1 / R2 / R5**：用“有限入口清单 + 单任务独立短会话 + 显式结案表”替代单 `threadId` 滚雪球和自由文本 `pendingWork` 循环。 |
| **[PurCL/RepoAudit](https://github.com/PurCL/RepoAudit)**<br>（仓库级 LLM 静态审计 Agent，支持 Java/C++/Go/二进制） | 1. **Agent Memory（函数摘要缓存）**：跨函数分析完公共函数后沉淀参数到污点/守卫的结构化摘要，后续调用方直接复用；<br>2. Demand-driven 切片探索 + 独立 Validator 路径剪枝。 | 直接解决 **R3 / R4**：对 `tabLogic.newTab`、`DeeplinkApiImpl.checkUriIsValid` 等公共底座只分析一次，命中强守卫即剪枝，消灭重复下钻。 |
| **[protectai/vulnhuntr](https://github.com/protectai/vulnhuntr)** & **[CompassSecurity/xvulnhuntr](https://github.com/CompassSecurity/xvulnhuntr)** | 框架主动按静态调用链将入口与关键被调函数源码拉进上下文，而不是让模型靠泛字符串搜索逐个打开文件。 | 直接解决 **R6**：增强 `attackDossier` 预取入口源码与 1 跳调用图，消除前 20 轮盲搜热身。 |

---

## 3. 目标架构与三层职责边界

### 3.1 设计铁律（基础设施/工作流 vs 提示词）

- **确定性边界全部下沉到代码层（基础设施 + 工作流）**：凡是决定“能不能停下来、上下文会不会膨胀、结论能不能跨任务复用、数据协议允不允许早停”的逻辑，绝不依赖“求模型自觉遵守提示词”。
- **语义判断集中到提示词层**：提示词只负责讲清“什么算真正的 Sink / 信任边界”、“什么强度算有效守卫”、“如何组合并行工具查链”。

### 3.2 后续候选执行流

下图保留供后续评审。工作队列出栈只表示计划项完成，现有收敛口径仍按连续两个有效空轮判定。

```mermaid
flowchart TD
    A["Phase 0: 确定性预取与有限清单构建<br/>(attack-surface.ts)"] -->|"预拉入口源码 + 1跳调用图 + 高危Sink锚点<br/>初始化有限 component_work_items"| B["Phase 1: Sink-First 发现<br/>(独立短会话 threadId: discover)"]
    B -->|"划掉 entry-probe 清单<br/>沉淀公共底座 contract<br/>仅对真正 Sink/缺校验点落 risk_sites"| C{"还有未完成的<br/>risk_sites 或<br/>受控 work_items?"}
    C -->|"有待分析公共底座"| D["Phase 2a: 公共底座合约分析<br/>(1 Hub = 1 独立短会话)<br/>写入 function_contracts"]
    D --> E["Phase 2b: 单/双风险独立追踪<br/>(traceBatchSize=1~2, 独立短会话)<br/>自动注入相关 function_contracts"]
    C -->|"仅有待追踪风险"| E
    E -->|"产出四态 Verdict"| F{"Verdict 分流"}
    F -->|"guarded / expected-behavior / external-gap"| G["轻量结案出栈<br/>(源码证据即可, 无需反汇编 PC)"]
    F -->|"exploitable"| H["精确 PC 取证 + 写入 finding<br/>进入独立 Verifier 复核"]
    G --> I{"有限队列清空?"}
    H --> I
    I -->|"否 (仍有受控新项且未达上限)"| C
    I -->|"是 (全部 entry 已查 & 全部 risk 已入终态)"| J["本轮计划执行结束<br/>提交本轮，按空轮规则判定收敛"]
```

---

## 4. 核心模块详细设计

### 模块 A：按 Step 隔离的短会话与轻量 Checkpoint（Agent 基础设施层）

**目标**：先稳定阶段的停止与恢复，再单独验证短会话和检查点清理对上下文与磁盘的影响。

1. **阶段时限与断联暂停（Phase 1）**
   - 按发现、追踪批次和单次验证计墙钟。默认每阶段 10 分钟，新建分析时可设 1–60 分钟。语义验收沿用模型自身的输出配置。
   - 当前阶段到时或模型连接中断时，经共享的取消信号结束本次运行。单组件或并行组件使用同一暂停状态，已经提交的回执、证据与检查点保留。暂停不计入失败尝试和已完成轮数。收到信号后需等待底层请求退出，阶段时限表示发出中止信号的时间。
   - 「继续分析」以原运行身份重入原检查点。旧运行继续沿用其原有线程身份，首次读取缺少阶段时限的旧记录时使用默认值。运行详情显示当前阶段、轮次/批次、模型调用和已用时。
   - Graph 步数与模型请求次数分开统计。步数限制可以单独验证兜底，墙钟时限由本阶段机制负责。
2. **短会话与磁盘清理（独立交付）**
   - 若切换到按 `stepKey` 分配线程，先为新运行声明独立的运行时身份。旧任务必须继续使用原线程规则，或在「继续分析」前明确告知版本不兼容。
   - 「分析记录 → 回收会话空间」在当前项目空闲时执行。只有运行已完成、最终报告已提交，且检查点线程可确认属于该运行时，才能移除对应记录。暂停、取消、失败、未完成的任务及所有报告、对话、证据和审计记录均保留。
   - 最终状态与报告在 `state.sqlite` 的同一事务提交。后台 Worker 清理 `sdk.sqlite`，合并 WAL 并压缩空闲页。界面展示回收前后占用，状态记录保留主库、WAL 和清理线程数。若进程在跨库清理之间退出，可重新发起回收，已完成的线程清理可重复执行。
3. **上下文测量（独立交付）**
   - 「分析记录 → 分析结果与证据 → 查看请求用量诊断」读取当前运行的审计记录，展示分析和摘要请求的样本数、存档字节数、模型报告与本地估算输入 Token 的中位数和 P95、请求耗时与上下文压缩次数。
   - 只在数据存在时计入分布。已跳过的请求单独计数，未记录结束时间的请求不计入耗时分布。累计耗时为请求耗时之和。8 KB 注入体积和 15K–40K 请求长度仍为实验目标。

---

### 模块 B：项目级函数 / Sink 安全合约库（`function_contracts`，借鉴 RepoAudit）

**目标**：让公共底座（如 `tabLogic.newTab`、`DeeplinkApiImpl.checkUriIsValid`、`WebPageController.loadUrl`）在全项目中**只分析一次**，所有入口/组件共享结论。

1. **SQLite Schema（Migration v3）**
   - 改动文件：[state-database.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/storage/state-database.ts)

```sql
CREATE TABLE IF NOT EXISTS function_contracts (
  contract_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  function_entity_key TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  logical_path TEXT NOT NULL,
  contract_kind TEXT NOT NULL,       -- 'guard' | 'sink-hub' | 'sanitizer' | 'trust-boundary'
  taint_summary TEXT NOT NULL,       -- 一句话总结：参数是否可控、经过何种校验、到达何种能力边界
  enforced_checks_json TEXT NOT NULL,-- string[]，如 ["scheme in {http,https}", "callerAppIdentifier in whitelist"]
  trust_verdict TEXT NOT NULL,       -- 'blocks-untrusted' | 'safe-normal-sink' | 'privileged-sink' | 'conditional'
  evidence_json TEXT NOT NULL,       -- EvidenceRef[]
  created_by_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, function_entity_key, contract_kind)
);
CREATE INDEX IF NOT EXISTS function_contracts_run_fn
  ON function_contracts(run_id, function_entity_key);
```

2. **新增工具 `security_record_contract`**
   - 改动文件：[analysis-tools.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/tools/analysis-tools.ts)
   - 允许 Agent 在 `discover` / `trace` 阶段一经读透关键守卫或公共底座函数，立即调用 `security_record_contract` 持久化（必须附带真实 `evidenceId + hash`）。
   - 同时在 `security_read_analysis_memory` 的 `MEMORY_SECTIONS` 中新增 `"contracts"`。

3. **自动匹配与注入**
   - 在构建每个 `trace` 短会话的 `durableFacts` 时，工作流自动筛选：
     - 本组件相关函数及 `attackDossier.reachableAnchors` 命中的全部 `function_contracts`；
     - 同 `run_id` 下其他组件已沉淀的高复用 `sink-hub` / `guard` 合约（最多前 12 条）。
   - Prompt 明确规定：**调用链触达已有 `function_contracts` 且输入前置条件匹配时，将 `contract_id` 作为来源索引，结案仍须核对本次上下文与证据范围**。

---

### 模块 C：四态终态判决（`TraceVerdict`）与分层取证协议（工作流协议层）

**目标**：建立清晰的早停剪枝语义，把精确字节码 PC 取证成本从“全量路径”收缩到“真正可疑/可利用路径”。

1. **领域模型扩展**
   - 改动文件：[analysis-result.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/domain/analysis-result.ts)

```ts
export type TraceVerdict =
  | "exploitable"       // 确认外部可控 + 缺失/可绕过守卫 + 实际安全影响 -> 必须产出 Finding + 精确 PC 链
  | "guarded"           // 命中已验证强守卫（签名/权限/严格白名单/scheme限制）-> 立刻剪枝结案
  | "expected-behavior" // 仅触发组件固有预期功能，未跨越信任边界（如浏览器打开普通 http/https 网页）-> 立刻结案
  | "external-gap";     // 依赖运行时动态注册/服务端配置/跨组件且已投递线索 -> 显式记录缺口并结案，不死循环

export interface AnalysisTrace {
  readonly traceId: string;
  readonly riskIds: readonly string[];
  readonly verdict: TraceVerdict;
  readonly steps: readonly TraceStep[]; // guarded/expected/external-gap 允许 pc = null（源码函数级即可）
  readonly reusedContractIds?: readonly string[];
  readonly conclusion: string;
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
}
```

2. **分层取证校验（关键降本点）**
   - 改动文件：[json-round-agent.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/agents/json-round-agent.ts)、[analysis-tools.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/tools/analysis-tools.ts)
   - **`verdict === "exploitable"`**：保持零妥协高标准——要求完整 `steps[]`（每步含真实 `artifactId + functionEntityKey + pc`），并校验对应 `finding` 与真实 `evidence`，随后送入独立 `verifier` 复核。
   - **`verdict === "guarded" | "expected-behavior" | "external-gap"`**：
     - 允许 `steps[].pc` 为 `null`（只要求给出真实 `functionEntityKey` 与至少 1 条源码级 `evidence`）；
     - 强制 `counterEvidence.length >= 1`（写清具体是哪个守卫、哪个预期功能边界、或哪个外部动态缺口）；
     - 校验通过即写入 `traced_risks`（立即标记该风险完成并出栈），保留对应的证据范围。证据哈希用于校验完整性。

3. **UI 与报告透明化**
   - 改动文件：[report-service.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/application/report-service.ts)、[packages/security-agent/web/entry.js](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/web/entry.js)
   - 报告中显式展示四态处置汇总（如：`共核查 12 处风险点：0 可利用 / 7 强守卫阻断 / 4 预期行为 / 1 动态注册缺口`），既避免“跑完只有 0 漏洞像没干活”，又支持安全工程师按 `external-gap` 精准人工补查。

---

### 模块 D：有限集合驱动的确定性收敛状态机（借鉴 seclab-taskflows）

**目标**：彻底根除“游标死锁”和“自由文本 `pendingWork` 无限套娃”，使收敛成为代码可证明的有限停机过程。

1. **移除 `query-continuations` 自动回灌**
   - 改动文件：[analysis-tools.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/tools/analysis-tools.ts#L603-L610)、[analysis-memory.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/context/analysis-memory.ts#L97-L106)
   - `arkreverse_search` / `arkreverse_list_source_files` / `arkreverse_list_resources` 的 `nextCursor` 仅保留在当次工具响应的 `coverage` 中供模型自主决定是否翻页，**不再写入 `query-continuations`、不再污染 `pendingWork`**。

2. **用结构化有限工作队列替代自由文本 `pendingWork`**
   - 新增 SQLite 表 `component_work_items`（Migration v3）：

```sql
CREATE TABLE IF NOT EXISTS component_work_items (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,          -- 'entry-probe' | 'hub-contract' | 'risk-trace' | 'page-hop'
  target_key TEXT NOT NULL,    -- functionEntityKey / fileId / riskId（强去重键）
  label TEXT NOT NULL,
  status TEXT NOT NULL,        -- 'pending' | 'done' | 'skipped'
  created_round INTEGER NOT NULL,
  completed_round INTEGER,
  UNIQUE(task_id, kind, target_key)
);
```

   - **收敛控制规则**（改动 [component-loop.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/application/component-loop.ts) 与 [round.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/domain/round.ts)）：
     1. **初始化**：组件启动前由 `attackDossier` 自动填入有限个 `entry-probe`（暴露生命周期函数，≤ 8 项）和跨多入口共用的 `hub-contract`（如高扇入/高危锚点，≤ 4 项）。
     2. **受控扩展**：模型在 `discover` 阶段如遇到 `loadContent` / `router.pushUrl` 等需要跟进的下游页面，只能通过结构化字段 `followTargets: [{ kind: "page-hop" | "hub-contract", targetKey, label }]` 提交（强去重，单组件总新增上限 16 项）；模型输出的说明性文本仅记录在 `coverageGaps`，**不再驱动开启新一轮**。
     3. **小批次追踪**：`traceBatchSize` 默认值从 `6` 降为 **`2`**（支持配置 `1–3`）。
     4. **工作项出栈与收敛分开**：工作项处理完毕后提交本轮，由连续两个有效空轮判定收敛。有新风险点时重置空轮计数。覆盖缺口或阶段暂停须在报告中单独标记。

---

### 模块 E：入口预取、网关并发解堵与提示词对齐

1. **增强 `attackDossier` 预取（借鉴 vulnhuntr）**
   - 改动文件：[attack-surface.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/src/application/attack-surface.ts)
   - 在 `buildComponentAttackDossier` 中额外预拉取（带单条 4 KB 截断与总预算 24 KB 上限）：
     - 每个 `entryFunctions`（前 4 个）的反编译源码摘要；
     - 每个入口函数 1 跳 outgoing `callees` 名称与 `entityKey`；
     - 若发现高扇入下游 hub（被 ≥ 2 个入口共同调用或直接命中 `loadUrl` / `javaScriptProxy` / `startAbility`），自动标为 `priorityHubs` 优先建合约。
   - **效果**：模型在 `r1:discover` 第 1 回合就掌握全貌，直接砍掉前 15–20 轮盲搜热身。

2. **解除 `QueryScheduler` 的单并发串行瓶颈**
   - 改动文件：[query-scheduler.ts](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/analysis-gateway/src/query-scheduler.ts#L34-L35)
   - 当前 `DEFAULT_MAX_HEAVY = 1`，导致即便模型在一回合内并行调用 4 个 `arkreverse_get_function` / `arkreverse_get_source_file`，也会在网关层全部排队串行执行（且容易触发工具超时）。
   - 优化：分别测量排队、实际执行和取消释放的耗时。只有对照证实网关为瓶颈且工作台保持响应时，再评估并发配置。

3. **提示词重构（升级 `PROMPT_VERSION = "2026-11-26.1"`）**
   - 改动文件：[system.md](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/prompts/system.md)、[discover.md](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/prompts/discover.md)、[trace.md](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/prompts/trace.md)、[component.md](file:///Users/jixiaokui/Documents/projects/MyProjectInGithub/ArkReverse/packages/security-agent/prompts/component.md)
   - 核心规则收紧为 5 条硬纪律：
     1. **Sink-First 定义**：禁止把纯路由/分发器（如 `WantHandler` 调度入口）直接记为 `risk_site`；`risk_site` 必须落在具体敏感终端（WebView 加载/JSBridge、文件/DB 读写、特权 IPC/RPC、敏感信息外泄、或已确认缺失权限校验的关键状态写入）。
     2. **合约优先复用**：遇到已有 `function_contracts` 的函数（如校验器或公共打开页面底座），记录 `contract_id` 和适用条件，报告仍可独立核对该次证据。
     3. **强守卫即剪枝 & 预期行为直结**：命中已验证强守卫立刻输出 `verdict: "guarded"`；确认仅触发应用预期功能（如浏览器按 `http/https` 打开普通网页）立刻输出 `verdict: "expected-behavior"`；报告保留结论的证据适用范围、反例和尚未覆盖的条件。
     4. **并行批调用 & 图优先**：每回合优先用 `arkreverse_get_graph` / `arkreverse_find_references` 定向定位，并**单回合并行发起 3–6 个独立工具调用**，禁止逐个文件串行 `search → get_function`。
     5. **结构化缺口替代猜想**：运行时动态注册/服务端下发白名单等静态不可判定项，输出 `verdict: "external-gap"` 留给人工或后续动态插件，禁止在静态循环里原地空转。

---

## 5. 分阶段实施路线与风险控制

| 阶段 | 核心交付 | 涉及文件 | 风险与兼容策略 |
|---|---|---|---|
| **Phase 1：停止、恢复和进度** | 普通分页退出自动待办，按墙钟时限和断联暂停，展示阶段、轮次、批次与已耗时。 | `phase-pause.ts`、`security-service.ts`、`analysis-tools.ts`、`analysis-memory.ts`、`web/entry.js` | 保持同一运行的线程身份和两轮空轮规则。验证旧运行继续、已提交阶段跳过和重新连接。 |
| **已实现：最终报告与空间回收** | 原子提交最终状态与报告，后台回收已完成会话的检查点空间。达到轮次上限时在记录顶部标记覆盖限制。 | `state-database.ts`、`checkpoint-maintenance-worker.ts`、`security-service.ts`、`web/entry.js` | 无需迁移存量数据库。报告缺失或只存在旧的未完成报告的记录保留检查点。 |
| **已实现：请求用量诊断** | 对比分析和摘要请求的输入规模和耗时分布，展示已记录的压缩次数。 | `state-database.ts`、`request-metrics.ts`、`web/entry.js` | 使用已有审计记录。旧记录缺失的字段显示为无可用样本。 |
| **待验证：其他候选设计与性能指标** | 对照评估上下文指标、覆盖状态和诊断分类。 | 领域协议、报告与界面 | 旧 trace 保留原始证据和未知状态。性能试验与报告语义变更分开验收。 |


---

## 6. 量化验收门禁（以 `MainAbility` 真实样本为基准）

| 验收指标 | 优化前实测基线 | 优化后验收目标 | 验证方式 |
|---|---:|---:|---|
| 单组件完整收敛耗时 | 3h 28m（未完成） | 性能目标 ≤ 12 分钟，待同样本实测。暂停单独计数 | 相同 `MainAbility` + 相同模型实测 |
| 单组件总 LLM 请求次数 | 380 次 | **≤ 50 次** | 统计 `agent_activity` 中 `model-start` |
| 单组件总输入 Token | 3,050 万 | **≤ 250 万（降幅 > 90%）** | 统计 `usage_metadata.input_tokens` |
| 摘要压缩触发次数与耗时 | 15 次 / 31.3 分钟 | **0–1 次 / ≤ 1 分钟** | 统计 `summary:*` 记录 |
| 检查点存储 | 1.87 GB（历史最高 3.48 GB） | 回收已结束会话占用的页，保留可续跑会话 | 分开记录 SQLite 主库和 WAL 的文件字节数，验证未完成会话仍可读取 |
| 工具耗时 | 逐调用合计 410 秒，时间区间并集 336 秒 | 报告排队与执行的 P50/P95、超时次数 | 单次工具追踪和工作台响应实测 |
| 暂停和恢复 | 断联触发整轮失败重试 | 阶段超限或断联后记录暂停，已完成轮次和失败尝试账本保持原值 | 模拟慢响应、断联、重开服务并从同一运行继续 |
| 报告口径 | 17 条 trace，0 findings，中途报错 | 报告区分已提交、未完成和覆盖缺口，保留证据来源 | 本地合成样本与同一输入回归 |
