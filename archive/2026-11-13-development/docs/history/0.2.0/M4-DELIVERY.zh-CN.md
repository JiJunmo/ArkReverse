# M4：MCP、项目与任务生命周期交付

范围：V02-20 至 V02-24；V02-19 的语义改动单独见 [对应记录](V02-19-DELIVERY.zh-CN.md)。平台为 macOS arm64；本记录交付时版本为 0.1.0，后续 0.2.0 预览冻结与实际验收范围见 [M5](M5-DELIVERY.zh-CN.md)。

## 1. 本轮完成内容

| 任务 | 交付 |
|---|---|
| V02-20 | 复用 Application 的配置、包文件、资源、函数、源码定位、诊断和批注 API；新增调查、项目和任务工具；保留已有工具与版本化资源 |
| V02-21 | 独立 stdio 与 Streamable HTTP；共享 ServiceRuntime；流式上传、后台导入、导出下载；包内 launcher、自检与桌面 AI/MCP 设置；生产依赖闭包与签名检查 |
| V02-22 | 以内容绑定顶层输入；同名/同路径内容变化要求新项目；分析使用固定原包副本；旧混合项目直接只读打开；逐次持久任务历史、基于保存输入的显式重试 |
| V02-23 | 服务级有界调度、按项目串行、交互优先、共享查询等待者、后台任务跨连接保留；真实取消中状态、退出等待资源释放；工作台查询/搜索/导出复用调度器 |
| V02-24 | 历史结果/无引用对象清理预览与执行；重新验证引用、状态与文件身份；隔离目录和恢复日志；整个项目移到废纸篓；GUI、CLI 与 MCP 入口 |

没有引入 Agent 审计、用户账号、项目归属或用户配额。HTTP 客户端共用服务级项目、任务和访问模式；服务端主机也仍需 macOS arm64。

## 2. 启动与配置

最新应用位于 `packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app`。将其复制到 `/Applications` 后可使用下面的命令；也可将应用路径替换为实际位置。

```sh
"/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp" --self-check
```

该入口使用包内 Electron 的 Node 模式、独立 headless entry、profiles 与原生程序；不打开窗口、不申请 GUI 单实例锁、不要求系统安装 Node 或保留源码仓库。GUI 和服务共用核心能力，平台路径集中在 `packages/desktop/src/shared/runtime-paths.ts`。

本地 stdio 的通用客户端配置示例：

```json
{
  "mcpServers": {
    "arkreverse": {
      "command": "/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp",
      "args": ["--stdio", "--project-root", "/absolute/path/to/projects", "--access", "read-only"]
    }
  }
}
```

桌面菜单“AI / MCP 设置…”（Cmd+,）及侧栏 AI 按钮可设置项目根目录和服务访问级别，复制配置/HTTP 启动命令，并运行独立自检。默认只读。GUI 正持有项目写锁时，只读 MCP 可共存；另一个独立 writer 会明确报冲突。

启动可信多人共享服务：

```sh
"/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp" \
  --http --listen 0.0.0.0:7789 \
  --data-dir "$HOME/Documents/ArkReverse MCP" \
  --project-root "$HOME/Documents/ArkReverse Projects" \
  --access manage
```

MCP 地址为 `http://服务器地址:7789/mcp`；健康检查为 `/health`。默认监听 `127.0.0.1`，`--listen` 可显式配置地址；端口 0 用于临时端口验证。不同客户端的远程地址配置字段以各自 MCP 客户端为准。

开发环境等价入口为 `pnpm mcp -- --http ... --worker /absolute/path/to/arkr-raw-inspect`，或 `pnpm cli -- mcp ...`；开发入口需要工作区依赖，不能据此声称独立交付。

访问模式为进程级：`read-only` 用于调查，`analysis-write` 增加导入/批注/重试，`manage` 增加导出/清理/废纸篓管理。它们不是独立用户权限。

## 3. 上传、调查与导出闭环

1. 调用 `arkreverse_upload_info` 获取上传契约。向 `/upload?name=<URL编码文件名>` POST 原始文件体，类型为 `application/octet-stream`，不使用 multipart；支持 ABC/HAP/APP/HSP/ZIP。默认最大 2 GiB，可用 `--max-upload-bytes` 设置。
2. 上传流式写入临时文件，完成后以 SHA-256 提交并返回 `artifactId`。同内容复用上传身份；中断/超限不会提交部分文件。上传不会直接启动分析。
3. 调用 `arkreverse_artifact_import({artifactId})`，服务分配独立 `.arkr` 项目并返回 `projectId`、`jobId`、`reportUri`。本地 stdio 保留 `inputPath` / `projectPath` 导入方式。
4. 通过任务状态与报告确认完成，再读取文件目录、配置、组件、资源、源码、指令和引用。资源 URI 属于服务，不要求客户端访问服务器磁盘。
5. 查询批注 revision 后执行重命名/批注；过期 revision 返回冲突。原始名字和输入不变，最终源码、搜索、导航与导出继续使用同一套 overlay 契约。
6. HTTP 调用 `arkreverse_export_sources({projectId})` 可省略本地目标路径，服务生成结果及流式 `.tar.gz` 包，完成报告给出 `downloadPath`。GET 该路径下载；stdio 也可显式提供已有授权目录，或读取管理模式下报告的 `archivePath`。

文件、资源和诊断沿用 M2/M3 已验证的范围；没有增加资源格式或猜测调用目标。大结果经资源 URI 返回，原包读取提供字节 offset/limit，索引、引用和资源查询保留游标与真实截断信息。

## 4. 工具清单

现有 12 个工具加 21 个新工具，共 33 个。表中省略统一的 `arkreverse_` 前缀。

| 工具 | 用途 | 最低访问模式 |
|---|---|---|
| server_info | 版本、真实传输类型、路径与能力 | read-only |
| artifact_import | 本地/上传输入建立独立项目并启动后台分析 | analysis-write |
| project_open | 按授权路径或共享项目 ID 打开结果 | read-only |
| list_projects | 配置根目录内发现与已打开项目 | read-only |
| project_close | 无活动工作时卸载共享项目 | analysis-write |
| list_source_files | 源码目录、类与继承摘要 | read-only |
| get_source_file | 文件成员和结构目录，返回资源 | read-only |
| get_source | 版本化可读/底层 JS | read-only |
| get_function | 精确函数身份、函数体、质量和诊断 | read-only |
| get_disassembly | 有界 Panda 原始指令页 | read-only |
| resolve_symbol | 版本化源码位置或实体定位；不确定目标不猜 | read-only |
| search | 索引、已生成源码或显式全文任务 | read-only |
| find_references | 引用与调用位置游标 | read-only |
| get_graph | 有界调用图/控制流图 | read-only |
| list_package_files | 原包根、嵌套容器和文件分页 | read-only |
| read_package_file | 原始文件的有界字节范围 | read-only |
| get_app_info | 应用、组件、权限与配置证据 | read-only |
| list_resources | 资源与限定条件分页 | read-only |
| get_resource | 精确资源键及多条件值 | read-only |
| get_diagnostics | 已记录的质量与真实诊断 | read-only |
| get_annotations | 名称/批注与 revision | read-only |
| set_annotation | 精确实体显示名或批注，检查 revision | analysis-write |
| undo_annotation | 撤销指定实体的覆盖，检查 revision | analysis-write |
| upload_info | HTTP 原始文件体上传契约 | analysis-write |
| export_sources | 流式源码导出及管理目录下载 | manage |
| list_jobs | 服务级活动/近期任务 | read-only |
| job_status | 状态、进度、错误、报告 URI | read-only |
| job_cancel | 显式协作取消任务 | read-only |
| project_history | 项目内逐次分析记录，包括首次分析失败 | read-only |
| retry_analysis | 基于保存输入重试失败/取消/中断的准备流程 | analysis-write |
| cleanup_preview | 历史结果或无引用对象清理计划 | manage |
| cleanup_execute | 按计划 ID 与 digest 重新校验并执行 | manage |
| project_trash | 确认项目 ID 后关闭并移到宿主账户废纸篓 | manage |

`list_projects` 当前发现范围为配置根目录向下两层、最多 500 项，显式报告范围不完整；可用已知授权路径打开其他层级项目。资源 handoff cache 有界，临时资源被淘汰会明确要求重做查询；版本化源码资源可重新生成或报告过期，不返回其他版本文本。

## 5. 项目、任务与存储语义

- 输入绑定基于内容，嵌套 HAP/HSP/ABC 归属同一顶层应用。不同内容（包括同路径的新版本）要求独立项目，不静默替换旧 context。输入在固定副本生成期间变化时拒绝提交错误身份。
- 旧混合项目的调查入口直接只读打开，不先申请 writer 或恢复别人的运行记录。需要写入时，显式为各应用建立独立项目；既有 `migrate plan/execute` 仍用于旧式产物的受控存储迁移，不自动拆分或删除混合项目。
- 历史记录区分每次尝试，不再以同一个项目 ID 覆盖最新任务。重试重新准备目录、复用匹配的索引检查点，并优先使用项目保存的原包；不是从任意原始指令断点继续。
- HTTP 连接关闭/删除 MCP 会话只释放协议连接。后台任务由服务持有，另一连接和重连均可查询/取消。stdio 进程退出或 HTTP 服务停机则取消并等待其拥有的工作释放资源。
- 取消先显示 `cancelling`，实际收束后才为 `cancelled`。服务异常退出后，持久 MCP 活动记录恢复为 `SERVICE_INTERRUPTED` 失败，底层项目运行记录保留中断信息，不假装任务继续运行。
- 默认全局昂贵工作并发为 2、排队上限 64，可通过 `--concurrency` / `--max-queued` 配置；同一项目一次只有一个后台任务。源码搜索/导出按单元让出调度，交互查询优先，共享等待者离开不取消其他人仍需要的工作。原有 worker 256 单元回收保持不变。
- 数据目录包含 `projects/`、`artifacts/`、`jobs/`、`exports/` 与服务锁。上传输入与项目自身原包分别持有；本轮不自动清除上传库和导出库，也不自动压缩历史索引。

## 6. 清理方式与保证

桌面侧栏“清理产物”先展示预览，再由用户执行；项目旁的删除按钮区分历史分析清理与整个项目移到废纸篓。CLI 同样可使用：

```sh
pnpm cli -- cleanup preview --project /path/app.arkr --scope unreferenced
pnpm cli -- cleanup execute --project /path/app.arkr --plan PLAN_ID --digest PLAN_DIGEST
pnpm cli -- cleanup preview --project /path/app.arkr --scope analysis --analysis RUN_ID
```

整个项目的 CLI 移动需要 `cleanup trash --project PATH --confirm-project PROJECT_ID`；默认使用宿主账户废纸篓，测试/专用部署可显式设置 `--trash-dir`。

执行前重新计算项目状态、全部保留记录、当前上下文、索引/批注引用、派生产物中的传递引用、文件内容身份与计划摘要。保留原始输入、未知媒体对象、当前源码结果及仍被引用的文件；当前使用的结果不能作为历史结果删除。索引仍引用历史对象时继续保留，不承诺一次清空全部历史占用。

清理先将精确文件移入隔离目录，原子提交对象目录状态，再释放隔离文件；运行日志支持在重新获得 writer 后回滚未提交移动或完成已提交清理。计划被篡改、引用变化、活动任务或符号链接导致无法证明安全时拒绝执行，不扩大删除范围。

## 7. 验证与限制

- 工作区回归：316 项，313 通过、3 项因完整 OpenHarmony 编译器缺失跳过，0 失败；没有钱包/浏览器全量重分析。
- 官方 MCP 客户端验证 stdio/HTTP、双连接、断线后继续查询、结果跨服务重启、原始上传限额及清理；另验证 `2025-11-25` 初始化协议。
- 受控 HAP 包含独立编译 ABC、配置、资源表及文件：完整执行上传→分析→配置/资源→函数/JS/Panda/引用→批注与撤销→清理→导出下载→重启后读取。
- 输入变化与旧混合只读、索引对象/传递引用保留、过期/篡改计划拒绝、清理提交窗口恢复、真实取消与交互调度均有小型针对性验证。
- 包内独立运行验证使用 `scripts/validate-packaged-mcp.mjs`；最终证据见 [成品运行记录](../../../benchmarks/baselines/2026-11-03-m4-packaged-runtime.json)。从仓库外含空格临时目录与不含系统 Node 的 PATH 启动，检查 stdio/HTTP、7 个函数输出、独立导出及正常退出。

这是开发机隔离验证，不等同于干净机器/独立账户验收。完整桌面人工流程、两真实应用的候选版抽样与性能、正式签名/公证及版本冻结继续由 M5 执行。临时签名、macOS arm64、已验证资源格式、动态调用定位和复杂异常结构等原有边界继续有效。
