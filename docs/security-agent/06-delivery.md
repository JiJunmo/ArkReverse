# 实施拆解、验证与交付

所属：[总设计](../SECURITY-AGENT-DESIGN.zh-CN.md)。本轮产物为工程设计和交互原型，不创建生产包、不改主程序行为。实施按本册拆分，避免先建 UI 再补一个无法恢复的聊天循环。

框架选型按[第 7 册决策](07-framework-selection.md)：直接采用 Deep Agents TypeScript SDK，先做接入/打包验证，再进入生产实现；不再做无止境框架比选，也不开发额外 Agent loop、外层 StateGraph 或压缩引擎。

本轮验证：文档本地链接与代码围栏、原型 HTML ID/脚本引用和 JavaScript 语法检查通过。浏览器工具拒绝 file:// 预览，尚未完成真实浏览器交互与视觉验收；布局和交互需在实现阶段按本册 GUI 矩阵验证。

## 1. 主程序改动清单

| 当前文件/区域 | 拟改动 | 保持的边界 |
|---|---|---|
| `packages/desktop/src/main/main.ts` | 应用级 PluginHost 组装、项目切换前排空、退出清理 | 主进程不运行分析 Agent/读插件数据库 |
| `desktop/src/main/service-host.ts` | 通用 RPC 转发、取消、断线通知，区分 ready 与插件消息 | 原 workbench 服务生命周期保留 |
| `desktop/src/shared/protocol.ts` | 增加插件通道 envelope/schema version | 不加入 security 专属状态类型 |
| `desktop/src/service/utility-entry.ts` | 构造 PluginBridge，注册 CoreToolGateway attachment | 核心 runtime 配置仍先于 application import |
| `desktop/src/main/plugin-process.ts`（新增） | 实现 utilityProcess ProcessFactory | 插件宿主包不依赖 Electron |
| `desktop/src/main/model-settings.ts` | 通用 JSON 模型配置、明文 API Key 与 profile 授权 | 不依赖系统密钥服务，preload 不提供读取已保存密钥的 API |
| `workbench/src/server.ts` | 通用插件资产/API/SSE 代理、gateway 注册、项目 busy 协调 | 业务状态机不塞到 server.ts；新增小模块调用 |
| `workbench/src/plugin-router.ts`（新增） | host bridge 请求与事件重放映射 | 插件关闭仍可使用源码/包浏览 |
| `workbench/web/app.js` | 调用通用 workspace registry，注入 openSource、project、theme | 不 import security 内部页面和状态 |
| `workbench/web/plugin-workspaces.js`（新增） | mount/dispose、插槽、命令入口与 lazy module loading | 不在全局 app state 增加几十个插件字段 |
| `desktop/scripts/package-macos.mjs` | 包含 registry、插件编译产物、prompts/rules/web/迁移 | 不从源码 cwd 临时找插件资源 |
| `scripts/check-boundaries.mjs`、各 package.json | 声明新包、依赖白名单、构建/test/exports | 核心底层包不反向依赖插件 |

第一阶段需用最小样例插件验证宿主能力，包括注册工作区、调用假工具、启停和断线，不先依赖安全 Agent 的复杂流程。

在完整 A–H 实现前，先用最小测试宿主完成 0-A / 0-T / 0-R / 0-E 风险验证；这不要求先建完整 GUI 或生产宿主。0-R 是最大工程风险，不能留到最后通过一次正常运行“顺便验证”。

## 2. 依赖顺序与可验收交付

| 阶段 | 实现内容 | 独立验收出口 |
|---|---|---|
| 0-A：运行时与 ABI | 锁定 SDK/saver/Electron 试验版本，用正式打包路径加载 node:sqlite 与 better-sqlite3，分库运行 | 目标 Node/Electron/架构矩阵通过加载、WAL、关闭、强杀后重开、备份恢复；开发模式 import 不算通过 |
| 0-T：最终工具面 | 实枚举默认及最终 schema；固定角色/阶段白名单；禁止所有子 Agent 委派；隔离 backend | 未知工具拒绝启动；委派工具对模型不可见且执行端拒绝；注入调用不产生子 Agent/thread，文件读写仅在授权虚拟范围 |
| 0-R：双存储对账 | 按 07 第 7 节实现阶段意图/收据、领域命令幂等与恢复决策，先 FakeModel，再锁定 SDK | 所有强杀点反复恢复不多算风险/事件/轮次；领域领先/SDK 领先、toolCallId 变化、同键异载荷、unknown 费用均有明确结果；缺证保持 interrupted |
| 0-E：入口降级 | 固定 EntryNormalizationPolicy 与 fixture，从 evidence.value 提取组件权限并传播覆盖缺口 | 区分 declared/defaulted/unknown；JSON5 raw-only、未知版本、无效字段和 scopeComplete=false 不被当成完整入口或空权限 |
| A：契约与宿主 | SDK、manifest、registry、进程工厂、RPC、通用 UI 插槽、SecretBroker | 无插件启动正常；样例插件启停/崩溃不影响源码浏览；API major 不匹配可解释拒绝 |
| B：工具网关 | 复用已有 session、DTO 转换、snapshot/epoch、查询调度、项目 lease | 插件能取配置/函数/图；桌面同项目不产生第二写会话；切项目旧请求被拒绝 |
| C：SDK 与业务内核 | DeepAgentFactory/AgentRunner/持久 saver、ComponentLoop、领域事务、RiskSite 去重、事件/outbox、step receipts | FakeHarness 给定新增序列，轮数/空轮/恢复结果确定；重放不多算 |
| D：模型与上下文 | LangChain models、BudgetedModel、阶段工具/context/摘要 middleware、EvidenceBackend、请求账本 | 工具调用 round trip；压缩丢 ID 被拒绝；响应后崩溃不重复应用 action |
| E：单组件闭环 | 风险规则、发现/链路 prompt、ResultValidator、静态报告 | 受控 HAP 有证据定位；持续发现但零漏洞仍循环；有效空轮两次收敛 |
| F：并行与验证 | 公平资源仲裁、共享摘要、跨组件事件、独立 verifier、根因合并 | 公共 sink 多入口各追踪；晚到线索重开；不同根因不误合并 |
| G：完整 GUI | 向导、六视图、链路导航、模型方案、上下文检查器、导出 | 前端重连无丢状态；主程序源码导航匹配；暂停/继续/取消与后端一致 |
| H：发行 | 打包、存储升级、断电/退出恢复、无网络/磁盘不足、文档 | 干净机器无源码目录可运行；主程序无插件回归；恢复和导出可用 |

设备验证作为 I 阶段可选能力，交付 VerificationPort 的设备 adapter、调用者身份与轨迹记录。H 阶段必须有可用静态核验，不把设备支持缺失变成整个插件不可交付。

依赖顺序：0-A/0-T 固定可运行的 SDK 组合后，0-R 验证实际恢复语义；0-E 可用配置 fixture 并行验证。四项均为进入完整 C/D/E 的门槛，失败先调整接入方案，不用扩展 GUI 掩盖。C/D 扩展时持续复跑 0-R，H 重复执行正式打包的 0-A 与恢复矩阵。每项记录版本/平台、重现脚本、故障点、预期与实际状态、未决缺口；“设计已经写了”不能作为门槛已通过。

## 3. 配置设计

配置分为安装级（插件路径、数据根、凭据文件）、用户级（model profiles、角色方案、默认并发）、运行级（输入、入口、风险类别、maxRounds）和会话级（model revision、prompt version、active summary）。Token 按 Agent 独立统计，不设置任务总 Token 硬上限。优先级为运行显式值 > 用户默认 > 内置默认；安装级能力约束不可被下层覆盖。

每次运行保存归一化配置快照，禁止恢复时重新从“用户当前默认”覆盖旧配置。prompt/rules 也保存版本/hash，开发时修改文件不能让已跑到第 5 轮的任务静默换规则。用户想试新规则时从旧运行派生，复用原证据但重新验证相关结论。

## 4. 测试矩阵

| 类别 | 必测用例 |
|---|---|
| 状态机 | `[6,0,2,0,0]` 第 5 轮结束；漏洞始终 0 不影响；上限 12；失败不算空轮；链路新增重置计数 |
| 并发 | 两组件同指纹、同 thread 重复 invoke、乱序响应、旧 attachment/revision、晚到 inbox、outbox 重投 |
| 崩溃恢复 | 意图提交、响应/工具结果固化、领域动作、SDK checkpoint、阶段 receipt、round commit 各边界前后强杀；双存储互相领先、toolCallId 重生成、重复恢复与载荷冲突 |
| 上下文 | 大中文/代码、schema token、tool call/result 原子组、小容量模型、丢失待查 ID、摘要引用越界 |
| 供应商协议 | fragmented SSE、混合文本与多 tool、stream 中断、429、401、usage 缺失、错误 stopReason |
| 核心边界 | 页面源码并行查询、项目导入/重建、用户改批注、切项目、清理/关闭时 active lease |
| 入口降级 | permissions 缺失/无效、与 requestPermissions 混淆、JSON5 raw-only、不支持版本、原配置证据不一致、scopeComplete=false 的 UI/报告传播 |
| 工具白名单 | 枚举并对比最终角色/阶段工具清单；默认 task/general-purpose、同步/异步/动态/helper 均不可派生；SDK 升级新增工具时拒绝启动 |
| GUI | 首次快照与事件无缝衔接、重复 seq、event gap、窄屏/键盘、报告静态结论标签、sourceId 过期 |
| 存储 | 数据库迁移失败回滚、blob 先写后事务失败、磁盘满、mark/sweep 不删在用证据 |
| 发布 | Electron node:sqlite + better-sqlite3 正式打包 ABI/分库/WAL/重开、fetch、资源路径、credentials 不入包/日志、无插件退化、独立 CLI |

Provider fixture 只保存脱敏请求响应；真实模型 smoke 由开发者显式启用，花费不进入普通测试。核心算法使用断言/性质测试：相同输入序列、不同网络完成顺序，应得到相同风险身份和确定的已提交状态，允许证据追加时间不同。

## 5. 性能与可用性目标

设计初值：4 个组件并行、全局 4 个模型在途、同项目 1 个重操作、单次 inline 256 KiB、UI 每页 50 条、证据默认 32 KiB。它们是配置初值，需要在开发机和目标打包运行时验证，不是现有性能承诺。

验收测量 50 个组件、10000 个 RiskSite 的合成状态和持久事件，检查列表分页不加载全集、报告流式生成、单组件不饿死、停止/暂停反馈及时。工具/模型响应时间独立记录；不能把模型延迟误归为 GUI 卡顿。原始工具数据大于上限时分页/外置对象，不扩大 IPC 来传整应用源码。

## 6. 设计评审决策与后续扩展

首版设计已选定：可信内置插件、单窗口独立工作区、直接使用 Deep Agents SDK、独立插件进程、宿主项目网关、SQLite、显式证据检索、版本化摘要、角色模型配置、独立静态核验。第 7 册集成门槛用于验证该方案并锁定具体版本，不再引入第二套 Agent runtime。

未来插件市场、多租户远程部署、多个后台项目同时运行、向量检索和自动 PoC 生成不进入首版。增加这些能力需分别补充装载信任、项目会话所有权、凭据与验证语义；不能凭“插件化”推导它们已经具备。

项目完成定义：GUI 能启动受控 HAP 分析，组件循环与上限可解释，证据可定位/回取，压缩/切模型/重启不丢状态，独立核验可审计，报告说明缺口；关闭或移除插件后 ArkReverse 原有导入、反编译、查询、MCP 和项目管理仍可正常工作。
