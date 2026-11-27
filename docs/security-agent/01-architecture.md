# 架构、插件协议与主程序组装

所属：[总设计](../SECURITY-AGENT-DESIGN.zh-CN.md)。本册与其余分册均为拟实现方案，示例路径、接口及配置尚未存在于产品。设计先交付一个可信内置插件，不预先建设插件市场。

Agent 框架采用[第 7 册决策](07-framework-selection.md)：直接使用 Deep Agents TypeScript SDK。少量组件业务循环代码管理轮次和汇总，不再额外构建外层 StateGraph；通用 Agent 机制复用 SDK。

## 1. 技术决策

| 层 | 选型 | 理由与边界 |
|---|---|---|
| 语言与运行时 | TypeScript，跟随仓库 Node 24–26 与 tsconfig | 不引入 Python 服务；桌面用 Electron 自带运行时，必须在打包产物验证能力 |
| 组件循环 | ComponentLoop 业务 service + 领域阶段收据 | 只实现发现/追踪/提交/停止；SDK 内部执行使用其 LangGraph 检查点，不另套工作流引擎 |
| 桌面进程 | Electron utilityProcess，独立插件后端进程 | 复用现有服务托管形式；崩溃隔离，不承诺隔离恶意插件 |
| 独立运行 | Node 子进程 / CLI，MCP 工具适配器 | 同一 domain/runtime，不依赖 Electron |
| UI | 原生 ES module + CSS，Shadow DOM 封装插件样式 | 与现有工作台一致；首版不再加入 React/Vue 或独立前端构建链 |
| 校验 | Zod，使用仓库现有主版本，新增依赖按 lockfile 锁定 | 跨进程边界 runtime 校验；schema 生成 JSON Schema 给模型工具 |
| 存储 | 领域库 node:sqlite；图检查点优先官方 SQLite saver | saver 的 better-sqlite3 依赖需做 Electron ABI/打包验证；不默认声称无原生 addon |
| Agent / 模型 | Deep Agents createDeepAgent + LangChain model/tools/middleware | 复用 Agent loop、摘要、外置与持久状态；业务补充证据与预算策略 |
| UI 增量事件 | 同源 HTTP API + fetch 读取 SSE | 可带现有 mutation token；事件 ID 可重放；不向 UI 暴露后端进程地址 |
| 检索 | 稳定 ID 查询 + SQLite 过滤，语义排序由 Agent 辅助 | 首版不用向量数据库，避免把证据召回依赖外部服务 |
| 测试 | node:test、FakeProvider、受控 HAP、桌面冒烟 | 不用真实模型承担状态机回归测试 |

SQLite 实现仅使用仓库已采用的 API，不能按最新 Node 文档假设全部新增 API 在 Node 24 或 Electron 中存在。[Node SQLite 文档](https://nodejs.org/api/sqlite.html)用于开发对照；Electron 打包验收是发布门槛。独立进程方式参考 [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)，具体可用 API 以仓库锁定版本为准。

ABI 门槛同时前置为开发计划 0-A：用最小正式打包程序在目标 Electron/Node/架构矩阵实测 node:sqlite 与 better-sqlite3 加载、分库读写、WAL、关闭与强杀后重开；领域库和 checkpoint 库只由各自驱动访问。两库之间没有共同事务，恢复对账按第 7 册协议，不能以驱动都使用 SQLite 推导原子提交。该门槛未通过时不扩展完整 SDK 集成，发行阶段还要再验。

不预设固定模型名称或最大上下文。每个模型配置声明并探测工具调用、结构化输出、上下文/输出容量和 usage 能力。主要集成成本是 SDK 检查点与领域收据之间的恢复一致性、每请求预算以及领域摘要校验，见第 4/5/7 册。

## 2. 进程与依赖边界

```mermaid
flowchart LR
    U[工作台 Renderer：插件面板] -->|同源 API / SSE| W[Workbench utility process]
    W -->|通用插件 RPC| D[Desktop 主进程：PluginHost]
    D --> P[Security Agent utility process]
    P -->|受限工具请求| D
    D --> G[Workbench 内 CoreToolGateway]
    G --> A[已有 HeadlessProjectSession / application]
    P --> L[模型 API]
    P --> S[插件 SQLite / 证据对象]
    U -->|SourceTarget| W
```

主程序只认识 Plugin SDK 的 manifest、RPC、工具和 UI 插槽。Security 插件不导入 desktop/workbench/application/反编译内部包，不持有 ProjectService，不打开项目 index.sqlite。

新包依赖：

```text
plugin-sdk          → zod（纯契约，browser/node 分离导出）
plugin-host         → plugin-sdk（通用注册、RPC、进程抽象）
analysis-gateway    → plugin-sdk, application（核心会话适配）
security-agent      → plugin-sdk, zod, deepagents, langchain, @langchain/core
                      LangGraph checkpointer / 选定 LangChain provider 包
                      MCP client（仅独立运行适配器）
workbench          → plugin-sdk, analysis-gateway
desktop            → plugin-host, plugin-sdk
cli                → plugin-host（独立插件命令接入时）
```

plugin-host 通过 ProcessFactory 接口获得进程，Electron/Node 分别在 desktop/CLI composition root 提供实现，宿主包本身不导入 Electron。插件 UI 只导入 SDK 的 browser entry。`scripts/check-boundaries.mjs` 必须登记上述包及 import 白名单；pnpm-workspace 已覆盖 packages/*。

## 3. 插件与宿主目录

```text
packages/plugin-sdk/
  src/{manifest,rpc,errors,capabilities,source-target,tool-contracts}.ts
  src/browser.ts                 UI host contract，不加载 Node 模块
  src/node.ts                    后端端口契约
packages/plugin-host/
  src/registry.ts                manifest/协议/版本/能力检查
  src/supervisor.ts              启停、健康、重启、排空
  src/rpc-peer.ts                请求 ID、取消、超时、背压
  src/process-port.ts            注入 ProcessFactory
packages/analysis-gateway/
  src/project-attachment.ts      借用宿主 session，不拥有项目生命周期
  src/query-adapter.ts           归一化核心 API 返回值
  src/tool-policy.ts             白名单、限额、快照一致性
  src/query-scheduler.ts         同项目重操作串行、共享查询去重
packages/security-agent/
  plugin.json
  src/domain/{run,component,risk,trace,finding,coverage,budget}.ts
  src/application/{create-run,run-coordinator,component-loop,round-commit-service,report-service}.ts
  src/agents/{deep-agent-factory,agent-runner,session-registry,role-config}.ts
  src/middleware/{phase-tool-policy,context-policy,summarization-policy,event-audit}.ts
  src/backends/{evidence-backend,scratch-backend,checkpoint-factory}.ts
  src/runtime/{result-validator,prompt-loader,step-receipts}.ts
  src/scheduler/{component-dispatcher,resource-broker}.ts
  src/context/{selector,summary-validator,context-audit}.ts
  src/models/{model-factory,budgeted-model,registry,router,request-ledger}.ts
  src/tools/{host-gateway-port,mcp-port,evidence-reader,agent-actions}.ts
  src/storage/{database,repositories,blob-store,migrations}.ts
  src/verification/{static-verifier,device-port}.ts
  src/transport/{rpc-controller,events}.ts
  src/entry/{plugin-main,cli-main}.ts
  prompts/{discover,trace,review,cross-component,compress,report}.md
  rules/{risk-catalog,exposure-stage}.json
  web/{entry,api,store,workspace,run-wizard,component-detail,
       finding-detail,context-inspector,model-settings}.js
  web/styles.css
  test/{domain,scheduler,recovery,context,providers,contracts,fixtures}/
```

文件按职责拆分；不是首轮就创建每个空壳。domain 不包含网络或 SQL，application 编排端口，adapters 实现端口，entry 完成组装。Deep Agents/LangChain 自带的模型与工具循环、会话持久化、摘要和外置能力不再复制实现。后续加入原生二进制分析通过工具端口扩展，不反向导入底层包。

## 4. Manifest 与装载协议

```json
{
  "id": "arkreverse.security-agent",
  "version": "0.1.0",
  "hostApi": { "major": 1, "minMinor": 0 },
  "backend": "dist/src/entry/plugin-main.js",
  "frontend": "web/entry.js",
  "contributes": {
    "workspaces": [{ "id": "security-analysis", "title": "安全分析" }],
    "commands": ["security.start", "security.openRuns", "security.models"]
  },
  "capabilities": ["project.read", "source.generate", "navigation.open",
    "plugin.storage", "models.invoke"]
}
```

宿主 API 独立版本，major 不匹配拒绝启用，minor 协商能力。manifest 中路径只允许插件根目录内相对路径，启动时校验构建摘要、入口是否存在。首版发布清单由构建生成，运行时只加载可信内置插件；不从项目目录或 HAP 自动加载代码。

启动顺序：registry 读 manifest → 协商能力 → 启动后端 → RPC hello/ready → 提供 UI 插槽 → 用户创建运行时 attach 当前项目。插件失败只显示该插件不可用，不阻塞主工作台启动。启用/禁用修改下一次激活状态；有运行时先请求暂停、等待检查点再卸载。首版升级要求排空后重启，不做代码热替换。

## 5. Desktop 与项目会话装配

当前 `startWorkbenchServer()` 在函数局部打开 ProjectService 和 index，`HeadlessProjectSession.attach()` 借用它们；服务重启会关闭这些资源。因此不能让插件另起 MCP 写会话重新 open 同一项目，也不能跨项目切换保留旧 session 引用。

拟调整为：

1. `desktop/main/main.ts` 在应用级创建 PluginRegistry / PluginHost，注入 utilityProcess 工厂、userData 目录和 SecretBroker。
2. `WorkbenchServiceHost` 支持通用 RPC 消息转发；现有 ready/error/shutdown 消息仍保留，另加带 channel 的 RPC envelope。
3. `service/utility-entry.ts` 将通用 `PluginBridge` 注入 `startWorkbenchServer(options)`。workbench 用已有 session 建立 CoreToolGateway，并以 `projectHandle + attachmentEpoch` 注册到 desktop。session 是否可用由网关掌握。
4. 插件运行绑定 handle、epoch、snapshotId。每个工具请求由 desktop 校验插件能力，再转发到对应网关；网关复查 scope、当前快照和参数。返回值是 SDK DTO，SDK 不泄漏 application 类型。
5. 工作台增加 `/api/plugins/*` 通用代理和插件资产路由；插件 UI 调用代理，代理经同一 RPC 到后端。后端不自行监听公网或新增桌面 HTTP 端口。
6. 源码导航通过 UiHost.openSource(SourceTarget) 回到现有 source workflow。插件只发实体身份，不调用 window.arkreverseDesktop 内部项目操作。

RPC 请求字段统一为 `protocolMajor, requestId, pluginId, method, attachmentEpoch, payload`。最大 inline payload 256 KiB；大文本使用分页 BlobRef。取消用 requestId，并随 epoch 撤销在途工具。长运行返回 runId，不能让一次 HTTP/RPC 持续整个分析生命周期。

项目切换先冻结旧 handle → 暂停相关运行并终止在途查询 → 落检查点 → detach 确认 → 原工作台服务关闭 → 新服务注册新 epoch。默认暂停旧项目的运行，不为后台继续分析额外打开项目。重新打开相同项目需校验快照才可恢复。关闭窗口/退出应用采用相同顺序；超时强制终止后标记 interrupted，重启时提供恢复入口。

初版支持主窗口中的独立“安全分析”工作区，不额外创建 BrowserWindow。后续若增加独立窗口，必须先改当前 ipc-router 只信任主窗口的校验；不通过放宽 sender 检查来实现。

## 6. 网关、MCP 和核心任务协调

AnalysisToolPort 的桌面 HostGatewayAdapter 与独立 McpAdapter 输出同一种 ToolEnvelope。MCP resource URI 先读取并固化为插件 Evidence 对象；工具名称可映射现有 ark工具，不能把任意工具名透传给宿主。

桌面 CoreToolGateway 复用已有项目的 HeadlessProjectSession 和源文件服务；为插件查询引入 QueryScheduler（重操作同项目 1、轻查询默认 4、相同 key 共用 Promise）。现有 MCP 的 TaskScheduler 只约束 MCP runtime，本次接入不能假设它会自动约束 workbench。

导入/索引重建/清理属于项目状态变化操作。运行持有只读分析 attachment lease；这些操作要么等待运行暂停释放 lease，要么返回 PROJECT_BUSY。用户打开源码允许插队，但不抢占已进入原生执行的查询。插件 source.generate 可更新派生代码缓存，不授予配置/批注/项目删除能力。

独立命令：`arkreverse-security run --project <path> --profile <name>`，连接用户配置的 ArkReverse MCP；若桌面已占用项目写会话，提示通过桌面运行或先关闭项目，不绕过锁。插件 CLI 不另实现 HAP 导入算法，创建项目仍调用 ArkReverse 的导入入口。

## 7. UI 装载与打包

宿主维护通用 workspace registry，前端根据 manifest 插槽加载可信 module，调用 `mount(container, uiHost)`，离开调用 dispose。模块 assets 使用 `/plugins/<id>/<buildHash>/...`，禁止相对路径越界；Shadow DOM 隔离样式，不把它当权限隔离。

发行打包增加插件 manifest、编译 JS、web、prompts/rules 和迁移文件；路径基于资源根目录解析，不能依赖 cwd 或源码工作区。桌面构建装入 registry，不把插件源文件拼到 app.js。独立 CLI 使用同一发布插件目录。无插件安装时工具主线完整可运行。

组装的最小接口示意：

```ts
const host = new PluginHost({ processes, secrets, dataRoot, manifests });
const bridge = host.createWorkbenchBridge();
// 通过 utility process bootstrap 传递端口；不序列化上面的对象实例。
const workbench = await startWorkbenchService({ pluginBridge: bridge });
await host.registerProjectGateway(workbench.projectAttachment);
```

实现时这些对象各在本进程创建，跨进程只传协议消息。应用层恢复不要求复原 JavaScript 对象或模型供应商会话。
