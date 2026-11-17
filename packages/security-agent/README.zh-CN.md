# 安全分析 Agent

这是 ArkReverse 桌面版中的安全分析工作区。通过独立插件进程，使用 Deep Agents SDK 对 HAP 暴露的 Ability / ExtensionAbility 进行静态安全分析。

## 使用

1. 启动桌面版：在仓库根目录运行 `pnpm build`，然后运行 `pnpm desktop:dev`。先打开 HAP 或已有 `.arkr` 项目，等待导入与字节码分析完成。
2. 点击左侧盾牌图标 **安全分析 Agent**，进入 **模型配置**。填写 Provider ID、连接名称、API 类型、Base URL、API Key、Model ID 和上下文/输出参数。OpenAI 兼容接口通常使用服务提供方给出的 `/v1` 地址；Anthropic 接口填写服务根地址。
3. 保存配置，点击 **测试连接与工具调用**。测试发送一次小请求，并检查服务是否返回工具调用。编辑连接参数后，需要重新保存再测试。
4. 在 **新建分析** 中刷新组件、选择模型与组件，设置最大轮次和并行数。Token 用量仅统计，不设置任务总 Token 上限。暴露状态不确定的组件不会自动勾选；入口枚举不完整会显示覆盖缺口。
5. 在 **分析记录** 中查看各组件的新增风险序列、链路、候选漏洞、验证结论和原始证据。可以取消、继续原快照上的任务，或导出 Markdown / JSON。点击风险位置可返回主程序定位源码。

不要求鉴权的本地兼容服务可以填写非空占位 Key。当前适配 OpenAI 兼容与 Anthropic 两种 API 协议；模型必须支持工具调用。网络、鉴权和协议错误会显示在工作区中。

## 结果与停止条件

- 每个组件独立循环：发现一批风险操作，再追踪该批次的完整链路。新风险数量由代码按位置指纹去重计算，漏洞数量不参与停止判断。
- 连续两轮有效搜索无新增风险，且没有未完成工作时收敛；达到最大轮次会保留待办和覆盖限制。
- 返回的函数、artifact 和 PC 必须通过原始指令校验。字节码协议中的十进制字符串 PC 会在边界安全转换。
- 模型结论初始均为候选。独立验证重新读取原始证据后，才可能标为“静态支持”。本版不宣称动态漏洞确认。
- 合并依据是根因位置、缺失控制和影响边界。工作区保留各组件的原始候选、链路和证据，报告展示合并结果。

## 持久化与凭据

模型参数与 API Key 统一保存在本机 JSON 配置文件中。API Key 按用户选择以明文保存，不使用 Electron safeStorage、macOS 钥匙串、Windows 凭据管理器或 Linux 密钥服务；无需主密码，配置可以直接复制到其他平台。配置读取 API 不向界面回传已保存的 Key，分析数据库和报告也不写入 Key。Provider 地址或 API 类型变化时需要重新输入 Key；旧任务不能把新连接的凭据发送到旧地址。

模型配置位于 Electron `userData/security-agent/models.json`，文件格式版本为 `2`。可通过 `--user-data-dir <目录>` 指定独立配置目录，在目标平台使用同一参数并复制该目录下的 `security-agent/models.json` 即可迁移模型配置。文件包含明文 API Key，不要分享。写入使用临时文件加原子替换；POSIX 文件权限为 `0600`，新建配置目录为 `0700`；Windows 使用所在目录的访问权限。

旧版 `version: 1` 的模型名称、连接地址和参数继续保留，系统加密的 Key 不自动读取，需要重新填写；首次保存新配置前会保留原文件到 `models.json.v1.bak`。首次配置保存失败、尚未生成旧文件时，直接填写并保存即可。

项目的领域数据、证据、报告与 SDK checkpoint 位于 `userData/security-agent/projects/<project-id-hash>/`。执行记录先持久化，再提交业务 receipt；重复阶段优先复用结果或续跑 checkpoint。不明确的恢复状态会停止并报告原因。取消或重启后，未结算请求保留为未知用量；模型内部摘要调用归入所属 Agent 的独立用量。

项目快照或分析规则版本变化后，应新建任务，旧报告仍可查看。修改模型配置不会改写运行时冻结的参数。

## 会话、上下文与 Token 统计

每个组件使用独立 `thread_id` 和 checkpoint；同一组件的发现、追踪和后续轮次延续自己的会话。每个候选的验证另建独立会话。组件之间不共享可变消息；复用模型连接不等于共享聊天历史。

每个 Agent 独立统计输入 Token、输出 Token、请求次数，以及未结算/未知请求的估算。界面与报告的总用量只是相加，不会挤占其他 Agent 的额度，也不触发提前终止。累计输入会重复包含每次发送的历史上下文，不能把累计用量当成当前上下文长度。模型配置中的“上下文窗口”和“最大输出 Token”分别控制单个 Agent 的上下文容量与单次请求输出，与任务总用量不同。

提示词文本集中在 `packages/security-agent/prompts/`：`system.md`、`component.md`、`discover.md`、`trace.md`、`verifier.md`。修改提示词后应同步更新 `src/runtime/prompts.ts` 的 `PROMPT_VERSION`，重新构建并重启插件；旧版本记录保留查看，不混用新提示词续跑。

## 验证

- `pnpm --filter @arkreverse/security-agent --filter @arkreverse/workbench --filter @arkreverse/desktop test`
- `node packages/desktop/scripts/security-smoke.mjs`：macOS 桌面操作验收，使用独立临时目录、合成 HAP、测试 Key 和本地模拟模型。覆盖通用文件配置、凭据不回显、连接测试、组件枚举、逐轮分析、独立验证、导出、重启持久化、取消后恢复与源码导航；生成窗口截图。
- `ARKREVERSE_SMOKE_APP=<ArkReverse.app> node packages/desktop/scripts/security-smoke.mjs`：使用真正的打包应用执行同一套 GUI 验收，通过独立 `--user-data-dir` 隔离现有配置，不读写用户凭据。
- `pnpm --filter @arkreverse/desktop package:mac`：构建并校验 macOS 应用包。打包器保留不同依赖版本各自的解析上下文，运行时链接使用可迁移相对路径。
- `ELECTRON_RUN_AS_NODE=1 <ArkReverse.app>/Contents/MacOS/ArkReverse packages/desktop/scripts/security-package-smoke.mjs <ArkReverse.app> <测试.hap>`：在成品 Electron 运行时中加载随包依赖与原生解析器，验证完整分析与独立验证。省略 HAP 参数时只验证模型及 Agent 流程。

模拟模型验证的是应用流程与协议，不代表对真实应用发现了漏洞。实际分析效果取决于所选模型、可恢复的字节码与原始证据。
