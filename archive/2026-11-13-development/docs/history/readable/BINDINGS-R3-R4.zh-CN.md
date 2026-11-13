# 核心重构 R3–R4 交付

2026-11-11，基于 [R0–R2](BINDINGS-R0-R2.zh-CN.md) 继续实现 [核心重构设计](../../design/DECOMPILER-CORE-REDESIGN.zh-CN.md)。本轮为工作区交付，产品版本保持 0.3.1；未打包、提交或推送 Git。

## R3：身份与求值顺序

`recover/expression-plan.ts` 统一决定数值转换融合、方法接收者、独占调用链、参数求值、未逃逸对象/数组构造、条件生产者和复制消除。输入、依赖和移除操作都使用 SIR 的 functionId、graphRevision、operationId、ValueId。原始函数名和属性名仍从字节码取值，不猜业务变量名。

计划在语法生成前比较实际可观察操作顺序；改变 getter 次数、接收者、参数求值顺序、异常先后或对象首次观察位置的合并仍拒绝。已有调用和字面量规则迁入恢复层，打印器负责执行已选决策。

`source/readable-analysis.ts` 以词法声明身份建立唯一事实，作用域查找、读写集合、活跃性和复制替换都能区分不同块中的同名变量。名字索引仅为尚未迁移的、要求名称无歧义的语法规则提供兼容摘要。每轮树改写后重建事实，不把某轮身份用于后续树。

插入表达式之前还校验其自由名称在目标位置仍解析为同一声明。函数/类表达式的内部声明不算自由引用；外层捕获如果被目标块遮蔽，则保留原副本。闭包观察、arguments 别名、常量写入错误和提前读取错误继续参与保护。

SIR 的最小跨块支持限定为支配全部使用位置、当前 JS 表示没有外部名称依赖的不可变叶子：字符串、整数、布尔、null、undefined 和已支持整数位常量。对象、调用、属性读取、浮点位转换以及 NaN/Infinity 形式保留原调度限制。调度器与校验器共用 `expression-policy.ts`，不单凭“无副作用”移动可变槽读取。

## R4：结构、环境边界与来源

`recover/source-plan.ts` 组织同一函数修订的表达式和控制流决策。`recover/control-flow-plan.ts` 接管 async 协议、隐式拒绝处理器、正常区域、保护区域、无环图、自然循环及最终调度降级的选择，保留拒绝原因、块/边/边上复制归属和无环展开预算。无环主路径即使没有额外处理器，也须通过展开预算检查。

输出策略在恢复层集中选择，打印器消费这份计划；这不表示全部 CFG 算法只运行一遍，候选证明仍复用或读取已有的 SIR 区域与结构事实。`javascript-adapter.ts` 从 R2 的 2670 行减为约 1470 行，迁出的语义决策不在打印器留第二份实现。

验证过的 async 协议提供 Resume → Suspend 对应关系，环境分析从挂起位置取回环境。跨块恢复依赖发生变化时重新传播；无法匹配的恢复位置明确标记 `RESUME_ENVIRONMENT_UNKNOWN`。挂起可能允许外部代码修改捕获槽，初始化证明仍保守失效。任意生成器、复杂异常环境及 sendable 链没有宣称全面支持。

当捕获变量的语法归属无法确认时，以整个环境及相关联环境组为单位保留表示，重新生成一次。一个单元最多一次这种重试；仍不能证明时继续使用原有单元回退。此机制避免一个局部环境阻断整个文件，诊断为 `CAPTURE_FRAME_RETAINED`。保留帧可继续由兼容作用域规则处理；不保证最终每帧都呈现为辅助函数。

`printer/source-origins.ts` 在创建节点时记录原函数、操作、来源集合、BindingId 与 CellId。`source/readable-origins.ts` 记录 AST 改写关系，复制表达式保持来源链接，合并取来源并集；不把显示名称或遍历序号当作指令来源。

最终打印后，函数归属和语法锚点按结构校验后转换为字符范围。范围无法完整对齐时退到函数级，不生成貌似准确的位置。工厂节点与解析节点的 Block 判断依赖不同的 parent 状态，锚点明确排除这种不稳定的分类。

Application 从最终节点范围构造区域映射，同一个操作在多个不相交输出位置可保留多份范围。来源只允许落入对应函数；原始 PC 从 SIR 来源集合取得。SourceView、缓存、流式导出和现有导航服务均能消费这些映射，按 PC 反查可读区域已验证。

可读映射报告 **region**，没有冒充逐字符或逐条指令精确恢复。没有可靠节点归属的操作仍可经函数定位到底层 JS / Panda。底层 JS 的精确映射继续保留。

## 固定真实面板

**2026-11-11 对照补充：** 下表是相同历史目录 seed 的 R2→R4 比较，其中钱包两个条目和浏览器包装层尚未包含最新目录恢复信息，不能直接代表当前生产上下文。使用最新目录重新生成并与 xpanda 3.1.1 对照的结果见 [R4 后差距复核](XPANDA-R4-GAP-REVIEW.zh-CN.md)。本轮的架构及来源改进没有消除主要的真实可读性差距。

证据为 `benchmarks/baselines/2026-11-11-bindings-r34.json`，与 R2 的相同 ABC 摘要、目录 seed 和函数实体比较。八个检查条目去重后仍为 **七个源码单元、148 个函数**，函数状态、函数体与语法均未退化，最终均使用新生成路径。

<!-- r34-results-start -->
| 固定条目 | 函数 | 临时声明：R2 → R4 | 辅助调用：R2 → R4 | 词法检查：R2 → R4 | 有区域来源的操作 |
| --- | --- | --- | --- | --- | --- |
| filemanager | 23 | 30 → 25 | 13 → 9 | 6 → 2 | 1241 |
| wallet-ability | 23 | 141 → 129 | 207 → 206 | 99 → 98 | 1221 |
| wallet-stage | 27 | 149 → 129 | 408 → 406 | 155 → 155 | 1631 |
| browser-lazy-wrapper | 35 | 435 → 416 | 632 → 632 | 231 → 231 | 2915 |
| AccountPluginManager | 10 | 125 → 102 | 37 → 33 | 8 → 4 | 423 |
| DevToolsAbility | 14 | 34 → 32 | 31 → 30 | 14 → 14 | 633 |
| MainAbility | 16 | 5 → 5 | 5 → 5 | 1 → 1 | 105 |
<!-- r34-results-end -->

临时量统计只包含 tmp/phi/v/acc 这类生成声明，辅助统计只计算调用次数，均不是业务恢复率。AccountPluginManager 仍保留 1 个原有整函数分派；其他条目的分派数没有增加，浏览器包装层此前恢复的结构化异常处理保留。钱包残留的大量检查与延迟读取没有宣称在本轮全部消除。

正式浏览器旧项目还通过 `HeadlessProjectSession → SourceViewService` 读取 AccountPluginManager、DevToolsAbility、MainAbility：40 个函数全部生成，均有区域映射，原 PC 覆盖保留，三文件底层 JS 与 R0 输出逐字相同。记录在 `benchmarks/baselines/2026-11-11-bindings-browser-r34.json`。

## 验证与复跑

工作区构建通过；protocol、sir、recover、printer、source、application **270 项通过**。GUI/CLI/MCP 与 Web **62 项通过、1 项跳过**；跳过的是需要完整 OpenHarmony 编译器的 CLI 编译闭环。包依赖、版本一致性、三份 profile 规则摘要与差异空白检查通过。

新增反例验证同名分支声明分别简化、自由引用遮蔽不能改变绑定、跨块快照不得移动、恢复点环境未知时保留诊断。已有行为语料继续覆盖 getter 顺序、接收者、回调修改、短路、异常前写入、重复求值、循环捕获和浏览器包装层。官方 release/debug 绑定语料同时核验区域 PC 来源、捕获单元身份及实际导航。

固定面板复跑（需本地私有 seed 与匹配摘要的 ABC）：

```sh
pnpm build
node scripts/capture-bindings-panel.mjs reports/core-bindings-inputs reports/bindings-r34.json reports/core-bindings-r34-panel build/dev/native/arkr-raw-inspect R3-R4
```

正式项目的只读核验：

```sh
node --max-old-space-size=2048 scripts/capture-bindings-production.mjs <browser.arkr> benchmarks/baselines/2026-11-11-bindings-r0.json reports/browser-r34.json reports/browser-r34
```

本轮没有两个大应用的全量导入/导出，也没有执行真实应用业务函数；真实文件的行为正确性不能仅凭函数数量或字符减少证明。没有全面测量冷生成耗时或峰值内存，不能据输入解析减少宣称整体提速。

## 后续 R5

继续退役已被替代的兼容规则、收敛过渡开关和生产入口，最后进行成品包验收。当前来源表和编译器 AST 都只在单元生成期间存在；缓存新增的是最终范围、身份与必要来源元数据，没有恢复全应用中间图持久化。SourceView 冷构建仍会从最终文本恢复符号树，额外最终解析的共享留待入口收口。
