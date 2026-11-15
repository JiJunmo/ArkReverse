# M2：包内容、配置与资源

日期：2026-11-03。范围：0.2.0 规划 V02-07 至 V02-11。产品版本暂保持 0.1.0，M3–M5 仍待实现和验收。

## 交付

| 任务 | 实现 | 可核对的结果 |
|---|---|---|
| V02-07 | FileArchive 定点读取；PackageFileService 管项目原包、目录、文件身份、分页、读取预算 | 原始 HAP 删除后重开项目仍可浏览；跨项目伪造 ID 拒绝；同名嵌套文件身份不同；121 条目跨页无重复遗漏 |
| V02-08 | AppInfoService 管配置、应用/模块、权限、主 Ability/Extension、profile 页面、ABC 版本 | JSON Pointer 可回看原始字段；同容器路径唯一匹配可打开源码，多个目标保留候选；缺失/不安全入口不猜测 |
| V02-09 | 工作台独立原包树；文本/JSON/HTML/SVG 原文、常用图片、二进制元数据与原样导出、本地库筛选 | 新增侧栏三个入口，资源文件不用先生成 JS；架构明确标注来自包路径，未声称核验 ELF |
| V02-10 | ingest 的 V1/V2 resource-index 读取器；独立受控样本与官方来源 | 两个官方编译输出各 5 ID/10 配置值，覆盖中英文、深浅色和密度；未知/损坏/复合类型明确降级 |
| V02-11 | PackageResourceService 资源查询/详情、类型/配置/名称/ID/值筛选、分页、配置和当前源码关联 | ID → 多配置值/媒体文件 → 原始表偏移；配置引用和源码语法候选区分；不将普通整数建立成资源 Xref |

服务位于 application，可由无头调用方复用，Workbench HTTP 只做适配。新的 stdio MCP 工具和随包无头命令接入属于 M4，本阶段没有宣称已新增 MCP 工具。资源预算、格式依据与限制见 [M2 资源说明](M2-RESOURCES.zh-CN.md)。

## HTTP 接口

| GET 路径 | 行为 |
|---|---|
| `/api/package/roots` | 当前项目保存的原包；独立 ABC 项目明确没有原包 |
| `/api/package/files` | root/container、prefix、recursive、q、kind、cursor、limit；真实过滤分页 |
| `/api/package/files/:fileId/preview` | 受限文本/图片/二进制预览描述 |
| `/api/package/files/:fileId/image` | 经图片魔数校验的内容；SVG/HTML 不作为文档执行 |
| `/api/package/files/:fileId/content` | 预算内的原始文件下载，带内容摘要 |
| `/api/app-info` | root 可选；配置、组件、路由、ABC profile 与原始证据 |
| `/api/resources` | root/index、q/type/qualifier、cursor/limit；按配置值分页 |
| `/api/resources/:resourceKey` | 一个资源的全部配置、表偏移和匹配文件 |
| `/api/resources/references` | 配置中的明确资源声明与证据 |
| `/api/resources/source-references` | 当前 file/sourceId 的资源语法候选；旧 sourceId 明确失效 |

## 验证

- `pnpm build`、模块边界、依赖锁与 `git diff --check` 通过。
- 一轮 `pnpm test`：288 项，285 通过、3 项因完整 OpenHarmony 编译器缺失跳过、0 失败。最后的跨项目隔离、无 index rawfile、原包 HTTP 和资源表读取补充核对通过；未重复全量大应用测试。
- `node scripts/build-resource-fixtures.mjs` 复现两个官方编译输出。受控用例覆盖 CRC/本地头、路径安全、受限读取、原包移走、重开、嵌套身份、过滤分页、配置证据、多条件资源与误报排除。
- 实际小型 HarmonyAppAnalyzerDemo HAP 建立 14 单元/160 函数目录，检查入口跳转到 EntryAbility、profile 页面候选、配置资源引用、base/dark 资源详情和 PNG 预览。浏览器控制台无新增错误。
- 浏览器现有项目只读读取：1 模块、12 组件、41 权限、17 配置、8 profile 页面；V2 表 4,769 ID / 79,496 配置值。包含未解码复合值，范围明确不完整。
- 钱包原包只读取资源表：V1，12,853,299 字节，5,583 ID / 102,611 配置值；复数值未解码，保留原始区间。未重新分析两个应用、未全量生成 JS、未新增解压副本。

桌面包仍位于 `packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app`，清理测试文件后约 334 MiB；结构与临时签名校验通过。使用包内 Electron/Node 24.22.0、包内原生工具和依赖，在源码仓库以外工作目录完成小 HAP 导入，移走该临时输入，再核对 14 个源码单元、组件源码、14 项资源、2 个颜色配置、PNG 预览和 48 条配置资源引用。证据见 `benchmarks/baselines/2026-11-03-m2-packaged-runtime.json`。它是 M2 开发预览包，不是 0.2.0 正式发行；此核对不是全新机器安装、公证或完整桌面原生交互验收。

## 合入前清理

- 移除 application/ingest/printer 中未使用的导入、参数、私有字段及旧测试变量；相关包通过 `--noUnusedLocals --noUnusedParameters` 检查，恢复结果的 Raw/SIR 固定样本仍通过。
- 清理涉及恢复源码内容，因此同步三个现有 profile 的 recoveryRules 摘要、buildId 及固定测试基线；版本范围与能力声明不变。新分析使用新的构建身份。
- 成品包排除所有内部包 `dist/test` 和网页 `.test.js`；包内检查确认测试目录/网页测试脚本均为 0，随后完成小 HAP 运行时验证。
- 修正切换原包/资源页后搜索框保留已清空筛选文字的问题。
- 旧后端握手测试的模拟程序改为直接输出协议数据，避免测试并发时额外 Node 启动超过 2 秒；保留全部协议/缺失后端断言，正式后端的超时策略不变。
- 工作区没有发现失去源码对应关系的编译文件；保留 52 KiB 的正式资源语料、必要构建输出和最新应用包。M2 临时脚本、调试输出和临时项目清理，正式验证记录保存到 benchmarks。

合入前最终 `pnpm test`：288 项，285 通过、3 项因完整编译器缺失跳过、0 失败。模块边界、依赖锁、三个版本的语义/构建身份、生成指令映射以及 Raw/SIR 固定样本检查均通过。回归与清理摘要见 `benchmarks/baselines/2026-11-03-m2-regression-cleanup.json`。

## 使用

打开或刷新已有正式项目后，左侧新增：

1. **原包文件**：浏览目录、筛选本地库/配置/图片、预览或下载原文件；嵌套包按需进入。
2. **应用信息与组件**：看包名/版本/权限/主组件和 profile 页面，打开真实源码候选或原始配置字段。
3. **资源表与引用**：筛选名称、ID、类型和限定条件；点资源名看全部配置与原表偏移，再打开媒体文件。

若要看源码中的资源关联，先打开完整源码文件，再到资源页选择“查看当前已打开源码的资源引用”。它不触发全应用源码生成。JSON5 提供原文；缺少原包的历史项目需重新导入原包到正确项目，不从旧宿主路径静默补入。

下一阶段为 M3：源码编辑器、语义导航、快捷键/交叉引用、重命名与搜索体验。资源复合类型、跨模块/系统资源的运行时选择和精确字节码资源引用不在本阶段扩大支持声明。
