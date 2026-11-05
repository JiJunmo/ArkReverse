# 源码、质量、查询与位置契约

0.2.2 最终身份（2026-11-05）：视图为 `source-view@0.2.2-final-1`，代码缓存追加 `/v022-m4-final-v1`；覆盖循环/指令/上下文、标准模块和 M4 整理修复。三个 profile 的恢复摘要与 buildId 已同步。旧项目按需生成受影响文本，不删除原包、索引或批注；旧 sourceId 的位置不能继续使用。可读输出仍只承诺函数级来源。见 [M4 收口](../history/0.2.2/M4-DELIVERY.zh-CN.md)。

0.2.2 M3 补充（2026-11-05）：`readable-js` 使用有证据的标准 ES Module 声明并按模块语法校验，底层视图保持原契约。当前单元的模块请求/槽元数据通过可选 `moduleBindings` 传递，不重复保存全局恢复上下文。导入别名、用户重命名和符号位置由同一 SourceView 生成；未解析的模块绑定使用 `SOURCE_MODULE_BINDING_PARTIAL` 文件级诊断（`functionEntityKey=null`），与真实函数体覆盖分开。未知数据导出和延迟读取不补造顶层值或提前初始化；可读来源仍仅为函数级。视图身份为 `source-view@0.2.2-m3-readable-2`，代码缓存追加 `/v022-m3-readable-v1`。实现与边界见 [M3 交付](../history/0.2.2/M3-DELIVERY.zh-CN.md)；下文保留最初契约背景，不表示当前产品仍为 0.1.0。

任务：V02-01；状态：M1 的默认按需入口已接入，见 [M1 记录](../history/0.2.0/M1-DELIVERY.zh-CN.md)。实现位置：packages/protocol/src。软件版本仍为 0.1.0，本文的 schemaVersion=1 是新契约自身的版本，与产品版本和旧 decompiled-source-unit schema 无关。

## 1. 对外源码结果

`SourceResultV1` 的 kind 固定为 `source-view-result`。它不复用旧 `decompiled-source-unit` kind，避免消费者将旧运行辅助实现误认成新可读视图。

结果包含：identity、sourceId、原始 logicalPath、language=javascript、text、syntax、逐函数结果、coverage、diagnostics、symbols 和 origins。logicalPath 保留原始 .ets/.ts 路径作为证据，不代表已恢复这些语言的完整源码；输出目标是 JS。

identity 保留原有 CodeCacheKeyInput 的全部兼容维度，并加入原始 artifactId、projectRevision、viewBuildId、overlayRevision、overlayId。

- sourceMode 明确区分 readable-js 与 low-level-js，viewBuildId 包含可读整理及元数据生成规则版本。
- overlayRevision 表示当前名称/批注修订，overlayId 是当前代码名称覆盖的摘要或 null；撤销到空覆盖时修订仍可大于零。
- projectRevision 是不可变分析修订身份，不是会随每次访问变化的 project-state 写计数。
- `createSourceViewCacheKey()` 返回独立的 `source-view-cache:v1:sha256:*` 身份，不能与旧 code-cache:v1 键混用。
- `createSourceViewId()` 将兼容身份和准确文本一起散列；模式、规则、输入修订或覆盖变化都会使相关文本位置失效。
- 哈希使用固定字段元组与 JSON 编码，不依赖调用方对象属性顺序；区分孤立 UTF-16 代理项与替代字符。

`assertSourceResult()` 验证边界数据，不能代替 JS 语法解析或语义测试。syntax=valid 必须由生产者执行实际语法校验后填写；生成 bodyRange 也必须由打印/整理过程提供，不能用寻找花括号来推测。

## 2. 质量分母与状态

发现的函数恰好属于以下一个状态：

| 状态 | 含义 | 计入实际源码生成数量 |
|---|---|---:|
| not-generated | 已枚举，尚未请求生成，或取消后尚无正式结果 | 否 |
| generating | 当前正在执行生成任务 | 否 |
| generated | 语法已检查通过且输出实际函数体 | 是 |
| unsupported | 缺上下文、指令或结构规则导致无法生成 | 否 |
| failed | 执行、校验或持久化错误导致失败 | 否 |
| no-body | 原始函数确实没有可分析的函数体 | 否 |

`SourceCoverageV1.counts` 要求六项完整、都是非负安全整数，总和等于 totalFunctions。无函数体仍计入总分母，若另行计算“有体函数成功率”必须同时展示其分母。

目录状态、索引状态与源码覆盖分别用 `AnalysisAvailabilityV1` 表达。directory=ready 不代表 index=ready，也不代表所有函数都已生成；未请求函数不能填成零个未支持后宣称全量成功。

正式 SourceResult 是一个已结束的单元结果，其函数状态只能为 generated/unsupported/failed/no-body，逐函数集合必须唯一且与 coverage 完全一致。进行中的状态由任务/项目统计表达，不把半结果写入最终代码缓存。取消不是源码语义失败：没有已提交结果的部分回到 not-generated，任务状态另记取消。

generated 必须有当前文本的 bodyRange 且 syntax=valid；其余状态必须 bodyRange=null。unsupported/failed 必须有结构化诊断，避免只写一行占位注释而没有原因。对于语法校验失败的整个输出，生产者不得仍将其中函数标记为 generated。

诊断分类固定为 context、instruction、structure、execution、syntax、mapping；code、stage、message 可扩展，severity 为 info/warning/error。诊断带函数位置时，其 functionEntityKey 必须与该函数一致。一个函数允许多个原因；原因次数不可充当不支持函数总数。

## 3. 位置与导航

- SourceTextRangeV1 使用当前 sourceId 的 UTF-16 半开范围 [start,end)，end 不超过 text.length，不允许切开 emoji 等代理对。
- BytecodeLocationV1 使用 artifactId、functionEntityKey 和十进制字符串 PC 区间。使用 BigInt 比较，不能经过 Number 损失精度；不接受十六进制、前导零或负数。
- SymbolOccurrenceV1 指定 definition/reference 和 exact/candidate/unresolved。候选列表去重、非空，并说明原因；有多个可能目标时不能附加一个假唯一目标。
- SourceOriginV1 区分 instruction、region、function、unavailable。精确/区域映射必须带有效文本跨度和字节码证据；函数级映射只有实体身份，不携带伪造文本/PC 区间；不可用必须有原因。
- 来源映射必须属于当前单元中的函数及其 artifactId；符号引用则可以指向单元之外的实体。
- 可读重排后的 span 必须重新生成；不能沿用底层文本位置。只有函数关联可确认时使用 function 精度。

导航端必须把当前 sourceId 连同偏移传给服务。服务发现 sourceId 过期后要求重新获取源码，不按旧偏移跳到另一版文本；候选显示由统一导航层处理。

## 4. 分页与完整性

`QueryPageV1<T>` 的 kind 为 query-page。字段定义：

| 字段 | 含义 |
|---|---|
| queryId | 项目/输入修订、查询、过滤、排序和分页单位的规范身份 |
| snapshotRevision | 实际索引/查询快照修订 |
| items / returned | 当前页和准确长度 |
| total | 当前过滤作用域的精确总数；没有计算时必须为 null |
| hasMore / nextCursor | 有下一页时必须同时给非空游标且本页有进展；结束时游标为 null |
| truncated / truncationReason | 硬资源预算导致结果丢弃；与正常分页不是同一状态 |
| scopeComplete | 搜索或索引的底层作用域是否完整，与当前是否最后一页分开 |

普通分页允许 hasMore=true、truncated=false、scopeComplete=true；只搜索已生成缓存可能 scopeComplete=false；最后一页也可能因预算截断而 truncated=true。

Xref 的引用组和组内调用位置是两个分页维度，不能先裁掉每组 50 个位置后宣称完整。M1 使用一个同时携带 artifact、组偏移、组内位置偏移的游标；limit 是位置预算，returned 是当前返回组数，returnedSites 是位置数，siteCount 是该组完整位置数。HTTP 将当前组的位置展开成行，不丢掉下页游标。调用方必须传入 item 校验器；查询/快照校验可通过 assertQueryPage 的 expected 参数进行。过滤与排序必须在取页之前执行。

V02-05 已接入真实 SQLite 分页，查询在读事务中固定修订；游标绑定项目、查询、模式、过滤与索引修订。查询变化返回 INVALID_CURSOR，索引变化返回 STALE_CURSOR。正常分页的 truncated=false 不代表 hasMore=false，scopeComplete 仅描述底层索引覆盖。

## 5. 旧缓存迁移决策

`classifySourceViewCache()` 是无 I/O、无写入的决策函数：

| 遇到的值 | 处理 |
|---|---|
| 新 source-view-result，校验通过，完整身份相同 | hit，可作为当前视图使用 |
| 新结果文本/位置/状态损坏 | miss / invalid-result，重新生成或报告缓存损坏 |
| 新结果兼容身份不同 | miss / identity-mismatch |
| v0.1.0 decompiled-source-unit 或对应 metadata | legacy-input-only，只是低层转换输入候选 |
| 未知格式、未来 schema | miss / unknown-format，绝不当成空成功 |

legacy-input-only 不表示旧缓存已通过内容验证，也不允许直接返回其文本。调用方必须先使用现有旧缓存 loader 校验 artifact/unit/key/sourceId、元数据及位置，再视作低层输入，执行新输出转换、语法/元数据校验并以新身份提交。

无论新请求是 readable-js 还是 low-level-js，旧 readable-js 标签都不能直接命中。不能改写旧 key/mode 使其伪装成新结果；原始对象、旧缓存和用户批注在本任务中保持原状。

后续 V02-03 的接入步骤：

1. 为实际视图构造完整 SourceViewIdentity，查新缓存命名空间。
2. 若未命中，按旧 loader 或核心生成服务取得已验证低层结果。
3. 统一 SourceViewService 输出目标模式，同时生成该文本的函数/符号/来源跨度。
4. 执行语法校验与 assertSourceResult；通过后原子写新缓存。
5. GUI/CLI/MCP/导出只读取同一服务结果；overlay 变化使用新身份，不能污染基础结果。

V02-01 阶段只固定契约；现已在 V02-03 完成 GUI/CLI/MCP 和流式导出的视图迁移。DecompilerCodeCacheService 的旧元数据标签继续作为内部兼容输入，新视图必须经过 SourceViewService 校验并使用独立缓存身份。

## 6. 验证与后续接入责任

V02-01 的针对性测试位于 packages/protocol/test/source-contracts.test.ts，覆盖状态分母、旧缓存分类、所有身份维度失效、UTF-16/超大 PC、函数占位与诊断、候选目标和分页完整性。

- V02-02 已接入模块表和初始化函数证据；恢复摘要说明普通函数/闭包的延迟范围。
- V02-03 已接入真实语法检查及四入口一致性；历史物化导出仍保留自身的兼容路径。
- V02-04 已接入紧凑质量账本、函数/项目真实诊断及进程内生成状态。
- V02-05 已接入真实索引/引用分页与修订校验；旧兼容查询接口仍标明有界截断。
- V02-13/17：实体与字节码映射，生成准确的位置和可信度。

本契约明确拒绝不一致数据，但不会自动修复旧服务中的这些问题。软件能力仍以实际接入与验收结果为准。

## 0.2.2 M2 恢复图补充说明

Raw 指令异常标记与原始 CFG 的候选异常边保持原样。恢复阶段根据已有审核副作用补充间接异常点，并仅对完整、无类型、非交叉保护区按原表顺序选择实际处理器。SIR 因而是带语义依据的恢复图，不能误称与原始候选图逐边相同。出处仍指向原指令和 PC，不改写异常表。

旧模块请求表只在需要时按原记录身份读取到当前单元上下文，不写回项目；缺方法引用、缺长度等情况仍诊断。复杂分块/对象方法正文保留辅助表达式，未做作用域证明前不运行逐行可读化简。详见 [M2 记录](../history/0.2.2/M2-DELIVERY.zh-CN.md)。
