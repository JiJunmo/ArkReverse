# M2 资源格式、证据与读取边界

日期：2026-11-03。对应 V02-07 至 V02-11。资源编译器版本、资源表格式和 ABC 版本是三种不同的身份；不能相互推断兼容性。

## 官方依据

按 OpenHarmony 的公开结构和解析流程实现独立 TypeScript 读取器，未复制官方实现：

- [资源描述结构 res_desc.h](https://github.com/openharmony/global_resource_management/blob/master/frameworks/resmgr/include/res_desc.h)：V1/V2 文件头、限定条件、ID、名称和值区。
- [资源类型与限定条件 res_common.h](https://github.com/openharmony/global_resource_management/blob/master/interfaces/inner_api/include/res_common.h)：类型枚举与限定条件枚举。
- [V1 读取流程](https://github.com/openharmony/global_resource_management/blob/master/frameworks/resmgr/src/hap_parser_v1.cpp)、[V2 读取流程](https://github.com/openharmony/global_resource_management/blob/master/frameworks/resmgr/src/hap_parser_v2.cpp)。
- [资源编译器 ResourceTable](https://github.com/openharmony/developtools_global_resource_tool/blob/master/src/resource_table.cpp) 与 [官方命令说明](https://github.com/openharmony/developtools_global_resource_tool/blob/master/README_zh.md)。

本轮检视 master 中的结构，再以本机官方 SDK restool `6.1.0.003` 的实际输出验证；没有把滚动分支当作所有历史版本的兼容承诺。固定可重放证据是仓库中的受控资源源码、编译输出和独立 ResourceTable ID 清单。

## 已验证布局

| 项目 | Restool V1 | Restool V2 |
|---|---|---|
| 已实测头标记 | `Restool 6.1.0.003` | `RestoolV2 6.1.0.003` |
| 文件头 | 128 字节版本、总长、限定条件数，共 136 字节 | 另含 DATA 偏移，共 140 字节 |
| KEYS | 指向该配置的 IDSS 偏移、参数数量、类型/值对 | 配置 ID、参数数量、类型/值对 |
| 名称与 ID | IDSS 中 ID/条目偏移；条目包含类型、ID、值与名称 | IDSS 按类型组织 ID、DATA 偏移、名称 |
| 多配置值 | 同一 ID 在不同 KEYS 下出现，按 ID 合并保留配置 | DATA 的每个资源包含配置 ID/值偏移列表 |
| 文本 | u16 长度，包含末尾 NUL；条目 size 不包含自身 4 字节 | u16 长度，值不带末尾 NUL；值池位于 DATA 记录区之后 |

两种格式均保留 `id/hexId/type/typeCode/name`，每个配置值保留限定条件、原表字节偏移、原始长度、解析状态。UTF-8 严格读取；越界、长度不符、重复 V2 ID、无效配置引用等返回 invalid，未知头返回 unsupported。界面展示诊断，原表仍可浏览/导出。

本阶段解码字符串、整数、布尔、颜色、浮点/尺寸及媒体/profile/SVG 路径等标量，保留编译器原始值文本，不替用户选定运行设备的最终值。字符串数组、整数数组、复数、主题、模式等复合类型保留名称、ID、配置和原始区间，值标为 unsupported。出现此类值时 `scopeComplete=false`，并列出类型。资源别名没有递归求值，不声称获得设备运行时最终资源。

## 可复现受控样本

`fixtures/resources/input` 是自有输入，包括默认/en_US/zh_CN 字符串、默认/深色颜色、默认/深色/xldpi 媒体、页面 profile 与 rawfile。`compiled.json` 保存官方编译输出的 base64 和编译器生成的 ResourceTable 清单，每个格式 **5 个 ID、10 个配置值**；不是由待测读取器生成期望值。

执行 `node scripts/build-resource-fixtures.mjs` 重新编译并逐字节核对基线；设置 `ARKREVERSE_RESTOOL` 可指定同版本工具，`--update` 才会替换基线。测试直接读取已提交的小样本，不依赖 SDK。V2 样本显式给出 minAPIVersion 60000020 / targetAPIVersion 60101024；这只是该样本的复现参数。

验证：独立 ID/名称表、字符串内容、语言/地区、深浅色、density:320、媒体路径、原始偏移，以及截断、越界、伪造长度/配置数量与未知格式。

## 原包与内存预算

- 原包继续复用项目 CAS，不另存一份解压目录、资源数据库或图片副本。顶层 ZIP 仅定点读取中央目录和选中文件，不整包载入内存。
- 沿用容器限制：最大 2 GiB 归档、20,000 条目、单条目 512 MiB、总解压量 2 GiB、压缩比 1,000；ZIP64 不支持。中央目录另限 16 MiB。
- 嵌套 APP/HAP/HSP/ZIP 最多两层，单个嵌套包限 128 MiB，按需展开；最多缓存两个容器。大嵌套包明确拒绝自动展开，文件清单保留大小和身份。
- 文本/图片预览限 2 MiB；单文件原样下载限 64 MiB；超限显示原因。PNG/JPEG/WebP/GIF 按魔数作为图片提供，HTML/SVG 始终作为文本。
- 单资源表限 16 MiB、65,536 配置、100,000 ID、500,000 配置值和 32 MiB 累计解码文本；应用摘要最多 32 容器、128 配置文件；资源扫描最多 32 容器、64 表、合计 32 MiB 原表。超限范围不标为完整。
- 文件 ID 含原包内容身份、容器条目序号链、文件序号；客户端不传宿主路径。项目必须登记该原包；读取校验本地头、CRC、长度并拒绝加密项、符号链接等。重复同内容输入可去重，同包不同位置的嵌套容器仍具有不同身份。

## 关联的可信度

配置引用来自明确 `$type:name` / `$type:ID`，保留文件 ID 和 JSON Pointer。同容器表内唯一匹配为 exact；多表匹配保留 candidate；系统资源为 external；缺失或矛盾为 unresolved。媒体路径只有与实际包条目吻合才提供跳转。

源码引用来自当前 SourceResult 的明确 `$r(...)`、`$rawfile(...)` 和资源对象语法，带 sourceId、UTF-16 范围及可得的函数身份；普通整数、孤立字符串和注释不生成引用。来源统一标记 `generated-source-syntax` / candidate，`bytecodeReferencesComplete=false`。其中资源表或 rawfile 的唯一目标匹配不等于已证明原始指令资源用途。本阶段不宣称全应用资源 Xref 已完整持久化，也不扫描所有函数来补引用。

同一 ABC 若出现在多个容器中，保留所有有依据的本地候选；无法证明容器链归属时不强行匹配。组件和 profile 页面入口按同容器 ABC 目录的规范路径匹配，多个目标由用户选择，不根据类名猜入口。
