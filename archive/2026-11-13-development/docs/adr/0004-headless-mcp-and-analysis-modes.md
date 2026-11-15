# ADR-0004：无头核心、MCP 与按需/流式分析模式

- 状态：已接受
- 日期：2026-10-29
- 影响范围：应用服务、分析流水线、项目存储、CLI、桌面端、后续 MCP Server

## 背景

ArkReverse 当前已经形成 Electron 桌面端、CLI、10 阶段项目流水线和全应用 Raw/CFG/SIR/源码/索引产物。该实现证明了反编译链路能够跑通，也暴露了两个结构性问题：

1. 大型应用在主流程中全量物化多层中间结果，首次可用时间长，项目体积可达到十几 GiB。
2. 后续产品不只有 GUI，还要提供不依赖 GUI 的本地无头 MCP Server，供 AI 以函数、源码文件、引用和搜索为粒度调用。

对 JADX 源码的复核表明，其 GUI 和 CLI 共用同一反编译核心，但采用不同编排：GUI 先建立结构和引用信息，具体类按需反编译并缓存最终 Java；CLI 明确使用 `NoOpCodeCache`/`EmptyUsageInfoCache`，按依赖分批反编译并直接写最终源码。类完成代码生成后会卸载指令、块和区域等工作集。两种模式都不会默认长期保存每一层中间表示。证据见 JADX 的 [CLI 入口](https://github.com/skylot/jadx/blob/15cba22e6c374d0c86d2eaa28f454586cb9eb779/jadx-cli/src/main/java/jadx/cli/JadxCLI.java#L64-L84)、[批量源码保存](https://github.com/skylot/jadx/blob/15cba22e6c374d0c86d2eaa28f454586cb9eb779/jadx-core/src/main/java/jadx/api/JadxDecompiler.java#L401-L425)、[按类后台加载](https://github.com/skylot/jadx/blob/15cba22e6c374d0c86d2eaa28f454586cb9eb779/jadx-gui/src/main/java/jadx/gui/treemodel/JClass.java#L80-L88) 和 [工作集卸载](https://github.com/skylot/jadx/blob/15cba22e6c374d0c86d2eaa28f454586cb9eb779/jadx-core/src/main/java/jadx/core/dex/nodes/MethodNode.java#L124-L140)。

## 决策

### 1. 一个无头核心，三个正式入口

ArkReverse 只维护一套 `ApplicationService + DecompilerService`：

- Electron 桌面端：本地交互入口。
- CLI：脚本、CI 和一次性批处理入口。
- MCP Server：AI 使用的长期或按连接无头入口。

三个入口不得各自实现 ABC 解析、反编译、缓存或索引逻辑。它们只能完成参数适配、权限边界、输出格式和生命周期管理。

### 2. 三种执行模式

| 模式 | 使用方 | 行为 | 默认持久化 |
|---|---|---|---|
| `interactive` | 桌面端、MCP 查询、CLI 单文件/单函数 | 全局轻量目录与引用索引；源码、Panda 指令和图按文件/函数生成 | 最终 JS、紧凑来源映射、引用摘要、诊断 |
| `batch-export` | CLI 全量导出、MCP 导出任务 | 依赖感知分批；函数/文件完成后立即写最终输出并释放工作集 | 最终源码、导出 manifest、质量报告；可选紧凑索引 |
| `debug` | 开发和缺陷复现 | 允许保留选定函数或批次的 Raw/CFG/SIR/pass 结果 | 明确设置预算和保留期限的诊断产物 |

`standard` 不再表示“先全量生成再清理”，而表示 `interactive` 的可复现最终缓存。已有 10 阶段流水线作为兼容和开发诊断路径保留，不能继续作为新项目默认主流程。

### 3. 轻量全局基线

首次导入需要完成一次全应用基线扫描，以支持目录结构、类继承、函数名、字符串和 Xref，但不得构建所有函数的完整 CFG/SIR。基线包含：

- 包、ABC、record/module、类、函数、字段和原始 locator。
- 继承、接口、模块绑定、静态可解析的方法/字段/字符串引用。
- 每个函数的代码偏移、长度、指令数量、异常表摘要和分析状态。
- 输入、profile、解析器和索引格式的内容哈希。

引用边使用整数实体 ID 和紧凑列存储；重复名称和 64 字符哈希不进入每条边。详细证据由 `(artifact, function, pc)` 定位，需要时从原始 ABC 重读。

### 4. 中间表示生命周期

正常反编译单元优先采用“源码文件/类”，内部可以按函数处理：

```text
ABC 随机读取
→ RawFunction
→ CFG/SIR/分析事实
→ SourceAst
→ JS + compact source metadata
→ 提交最终缓存
→ 释放 RawFunction/CFG/SIR/事实
```

原始 ABC 是 Panda 指令的权威来源。默认不为全应用保存反汇编文本。控制流图在请求时由当前版本重建；若需要精确复现历史图，只在 debug 任务中保存规范化切片。

### 5. MCP 产品边界

首版 MCP Server 使用本地 `stdio`，stdout 只传 MCP 协议，日志写 stderr。远程 Streamable HTTP 在身份认证、项目授权、并发和配额完成前不开放。实现使用锁定版本的[官方 TypeScript Server SDK](https://github.com/modelcontextprotocol/typescript-sdk/tree/main/packages/server)；SDK、协议版本和兼容策略进入 lock 与能力报告。

启动时必须声明访问级别：`read-only` 只查询且按需结果不落盘；`analysis-write` 允许在已有项目中建立基线和代码缓存；`manage` 才允许创建项目、导入和导出。所有级别都受允许的项目根限制，不能由一次 tool 调用临时扩大。

MCP 暴露小粒度工具，不把整个 16 GiB 项目或全应用源码塞入一次响应。建议首版工具：

| 工具 | 作用 | 是否可能触发反编译 |
|---|---|---:|
| `arkreverse_project_open` | 打开或创建本地项目，返回项目身份和能力 | 否 |
| `arkreverse_artifact_import` | 导入 ABC/HAP/APP/HSP，建立轻量基线 | 否 |
| `arkreverse_list_source_files` | 分页列出恢复目录、类和函数摘要 | 否 |
| `arkreverse_get_source` | 读取文件/类/函数的最终 JS；缺失时按需生成 | 是 |
| `arkreverse_get_disassembly` | 分页读取指定函数的 Panda 指令 | 是，仅低层解码 |
| `arkreverse_search` | 名称、字符串、系统 API 和已生成源码搜索 | 视搜索模式而定 |
| `arkreverse_find_references` | 调用者、被调用者、字段/字符串/模块引用 | 否 |
| `arkreverse_get_graph` | 获取有界 CFG 或调用图切片 | 是 |
| `arkreverse_export_sources` | 创建流式全量导出后台任务 | 是，全量批处理 |
| `arkreverse_job_status` / `arkreverse_job_cancel` | 查询、等待或取消长任务 | 否 |

大文本通过 MCP resource/resource link 返回，工具结果只包含摘要、质量状态、资源 URI 和下一页游标。资源 URI 使用项目内部稳定 ID，不能包含未校验的任意宿主路径。

首版资源模板固定为：

```text
arkreverse://project/{projectId}/manifest
arkreverse://project/{projectId}/source/{sourceUnitKey}
arkreverse://project/{projectId}/function/{functionKey}/disassembly
arkreverse://project/{projectId}/function/{functionKey}/diagnostics
arkreverse://project/{projectId}/job/{jobId}/report
```

### 6. 搜索分层

- 符号、路径、字符串、引用：基线索引完成后立即可用。
- 已生成源码全文：只搜索最终 JS 缓存。
- 全应用源码全文：显式的渐进任务，逐文件反编译并报告进度；不能伪装成瞬时查询。

### 7. 缓存与失效

最终代码缓存键至少包含：

```text
ArtifactId + Entity/File identity + profile buildId + core version
+ semantic table hash + pass config hash + recovery rules hash
+ printer version + source mode
```

缓存值只保存最终 JS、紧凑来源/跳转/符号 span 元数据、质量摘要和诊断。内存使用小型 LRU；磁盘按源码单元存储。用户 overlay 独立于基础反编译缓存：纯符号显示名可通过紧凑 span 派生；确需结构重印时重新执行该源码单元，不要求保存或重建全应用 CFG。

## 后果

### 正面

- 桌面端和 MCP 可以较快展示目录和查询关系，不等待全应用源码生成。
- 全量导出仍能使用全部 CPU，但只写最终产物。
- 项目体积从“所有阶段之和”转为“输入 + 紧凑索引 + 实际访问/导出的最终源码”。
- GUI、CLI 和 MCP 的结果由同一核心生成，避免能力漂移。

### 代价

- 第一次打开某个未缓存文件会有等待时间。
- 全应用 JS 全文搜索可能触发长任务。
- 需要实现 ABC 随机读取、源码单元缓存、轻量引用图和从旧项目迁移的兼容层。
- 仅删除现有中间文件不会带来相同效果；必须改变执行编排和提交边界。

## 验收

以 HwWallet 和 Huawei Browser 两个真实样本同时测量：

1. 导入到目录/符号/Xref 可用的时间。
2. 首次打开代表性源码文件的时间。
3. 热缓存再次打开的时间。
4. 首次读取 Panda 指令和 CFG 的时间。
5. 全量流式导出总时间和峰值 RSS。
6. 项目落盘体积、最终源码体积和调试产物体积。
7. CLI、桌面和 MCP 对同一源码单元生成的内容哈希一致。

没有完成上述对比前，不承诺具体提速倍数或压缩比例。
