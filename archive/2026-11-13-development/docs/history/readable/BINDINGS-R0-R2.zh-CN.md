# 反编译核心 R0–R2 交付

日期：2026-11-11。基线：0.3.1 / `321961f`。范围来自 [核心重构设计](../../design/DECOMPILER-CORE-REDESIGN.zh-CN.md)。本记录对应工作区实现，未提升产品版本、打包、提交或推送 Git。

## 实际交付

| 阶段 | 已实现内容 | 当前边界 |
| --- | --- | --- |
| R0 | 固定三个浏览器结果及既有五文件面板；环境/初始化/绑定类型；请求区分可读与底层输出；新旧生成引擎和缓存身份分开 | 私有 ABC、旧结果与生成源码仅存本地，仓库记录摘要、实体与统计；完整应用分析不属于本轮复验 |
| R1 | 从 SIR 的函数、方法、类表、对象方法及访问器创建事件收集捕获上下文；在正常边与抛错操作位置传播环境；合流保留全部候选；有限队列求稳定结果 | 未确认创建、环境逃逸、歧义及超预算保持辅助；没有全面支持 sendable 和恢复执行环境 |
| R2 | 为槽位建立 CellId/BindingId；逐次读取的初始化证明；模块字面常量替换；普通共享捕获变量；可读输出直接接收瞬态 AST；最终范围与紧凑元数据进入既有缓存 | 第一批局部环境要求分配在入口块；复杂循环/异常环境继续兼容；完整表达式和结构计划尚未迁移 |

普通导入继续采用已有的、具备模块表证据的 import/export 规则。延迟模块读取保持原加载事件，不因检查减少而改为静态导入。缺失的业务变量名不猜测，`captureN` 只表示匿名槽位。

## 代码落点与执行路径

```text
Raw → CFG / SSA / SIR（已有）
    → analyzeEnvironments（sir）
    → 跨函数创建点固定点、CellId / BindingId（recover/bindings）
    → analyzeInitialization（sir）
    → createJavaScriptApplicationAst（printer）
    → 既有模块、ABI、作用域及语法 AST 整理（source）
    → 最终文本、范围、符号、诊断（application）
```

- `packages/sir/src/environment-model.ts`：分配点、环境栈、操作位置、访问与 revision 契约。分配点是静态身份，不等于跨调用共享一个运行时对象。
- `packages/sir/src/analyze-environments.ts`：正常/异常环境传播。不同创建上下文合并后仍不能确定同一槽时不替换；最多保留 8 个栈候选、64 层，并设函数遍历预算。
- `packages/sir/src/analyze-initialization.ts`：区分未初始化、已初始化和不确定。异常边取写前状态；未知用户调用可能修改捕获单元，相关证明失效。
- `packages/recover/src/bindings.ts`：统一创建目标、汇总全部创建上下文、识别模块常量与局部共享存储、形成读取/写入/声明和检查决策。事实绑定 graphRevision；不一致时拒绝消费。
- `packages/printer/src/javascript-adapter.ts`：保留底层 JS 入口，新增 AST 入口；读取与赋值使用已证明的绑定事实，必要检查仍保留。
- `packages/application/src/readable-unit-generation.ts`：组织新路径、验证捕获消费者实际嵌在声明范围内、生成紧凑元数据；读和写都参与声明范围校验。
- `packages/source/src/readable-ast.ts`：接收工厂 AST，节点顺序用独立表保存，不写入 TypeScript 的源码字符范围。最终文本位置仍由最终解析建立。
- `packages/source/src/readable-scopes.ts`：模块创建的顶层声明即使归在 internalFunctions，也可作为独立函数根，其内部回调可安全归属；保留旧输入兼容。
- `packages/application/src/source-view-service.ts`：恢复已生成的范围/作用域元数据，统一提供两种视图；GUI、CLI、MCP 和流式导出继续使用相同服务。

本阶段可读生成跳过“先打印完整底层 JS，再将该文本解析为可读输入”。底层视图仍由旧打印入口单独生成。旧生成路径作为单元级回退，`generation.engine` 和 `fallbackReason` 明确记录结果。没有把 SIR、环境分析图或编译器 AST 保存到项目。

可读元数据只保存范围、作用域、类名、导入别名、诊断与计数；最终代码文本只通过既有结果字段保存。TypeScript AST 限于当前生成工作集。输入解析指标只计可读转换入口，不代表辅助函数构造及整个进程零解析，也不能单独证明总体提速。

## 正确性与回退条件

模块常量要求确认唯一写入、原始值为允许的基本字面量、写入处于模块入口，并早于全部可能使用捕获环境的创建操作。模块初始化内部的读取也须在写入之后。没有证明时保留读取及检查。

局部捕获单元保持共享写入和每次调用独立分配；未初始化时以原有 hole 表示。只有读取位置的初始化证明成立，才省略对应检查；内部函数的初始化不能仅凭“父函数最终写过值”推断。未知间接写入会阻断有关槽位替换，不能确定槽号时阻断全部可能受影响的槽位。

捕获变量转换后，生成器还检查所有读者、写者是否实际位于声明范围内。结构不成立或新 AST 语法无效时，整个源码单元回到兼容生成，避免保留半套直接变量和半套运行环境。当前不在复杂单元内混选多个生成引擎。

| 诊断 | 含义 |
| --- | --- |
| `ENVIRONMENT_JOIN_AMBIGUOUS` | 入口或路径合流后的环境身份不确定 |
| `ENVIRONMENT_ANALYSIS_BUDGET` | 环境传播达到预算，结果不用于证明替换 |
| `CREATION_OR_PROTOCOL_UNSUPPORTED` | 创建目标、环境逃逸或执行协议尚未完整确认 |
| `INITIALIZATION_PROOF_MISSING` | 本次读取的初始化状态无法证明 |
| `LAZY_MODULE_READ_RETAINED` | 保留模块的延迟读取时机 |
| `CAPTURE_PLACEMENT_UNPROVEN` | 实际生成的声明范围不支持已计划的捕获，单元回退 |
| `READABLE_AST_INVALID` | 新 AST 未通过语法校验，单元回退 |
| `READABLE_BODY_MISSING` | 新路径缺失应有的函数体，单元回退 |

诊断保留函数实体和操作证据，最终视图按函数汇总原因。可读来源目前仍为函数级；逐操作 PC 精确来源继续由底层视图提供。AST 节点顺序以 `ast-order` 标记，不当作字符偏移或原始 PC。

## 固定真实面板

证据：

- `benchmarks/baselines/2026-11-11-bindings-r0.json`：三个浏览器文件的 0.3.1 结果摘要与函数实体。
- `benchmarks/baselines/2026-11-11-bindings-r2.json`：八个检查条目的新旧引擎、函数状态、来源与计数。
- `benchmarks/baselines/2026-11-11-bindings-browser-r2.json`：正式旧项目经 HeadlessProjectSession / SourceViewService 的三文件核验。

八个条目合计 164 次函数检查；浏览器 MainAbility 与原五文件面板重复，去重后为 **七个源码单元、148 个函数**。没有函数状态退化、函数体丢失或语法失败。

| 正式浏览器视图 | 函数体 | 原检查数 → 当前检查数 | 字符数变化 |
| --- | --- | --- | --- |
| AccountPluginManager | 10 / 10 | 14 → 8 | 40170 → 39839 |
| DevToolsAbility | 14 / 14 | 14 → 14 | 8518 → 8518 |
| MainAbility | 16 / 16 | 1 → 1 | 2447 → 2447 |

三文件底层 JS 与 R0 保存的 0.3.1 输出逐字一致。FileManager MainAbility 的 23 处读取和检查通过新事实路径处理，但最终检查数与兼容路径相同，不能把内部处理数当作净收益。DevToolsAbility 同样有已被旧路径处理的常量；钱包两个固定文件的检查数量本轮没有减少。

可读转换阶段的输入解析计数由 1 变为 0，最终打印/解析仍各 1 次。SourceView 冷构建从紧凑元数据恢复符号树时，还会解析最终文本；这不包含在转换阶段计数中，不能宣称全链路只解析一次。后续入口收口可继续共享一次冷构建的结果。上述统计不代表全应用成功率、普遍性能提升或所有词法辅助均已消除。R3 的表达式顺序与绑定身份整理仍有必要。

## 验证

工作区 `pnpm build` 通过。protocol、sir、recover、printer、source、application 共 **265 项通过**；CLI、MCP、工作台服务及 Web 共 **62 项通过、1 项跳过**。跳过项是需要完整 OpenHarmony 编译器的 CLI 语料编译闭环。最后补核应用层缓存、绑定行为及流式导出 4 项通过，属于前述测试的重复定向验证。

新官方语料 `fixtures/bindings/` 固定 es2abc 生成的 release/debug ABC 和摘要，日常无需编译器。行为对照验证提前调用闭包仍抛 ReferenceError、延后读取返回原值、只写闭包与读闭包共享槽、不同调用不串值、普通类方法保留模块标签。已有语料继续覆盖循环逐次捕获、嵌套闭包、注销身份、this、遮蔽、异常与构造。

新增图级反例验证不同分配点合流、分配抛错前的环境、分支未初始化、无法收敛的循环，以及存在保护边却无法确定抛错操作时的保守结果。缓存测试验证引擎命名空间、内存/磁盘命中和冷重开。包边界、版本一致性与三份 profile 规则摘要检查通过。

复跑固定面板需要本地私有 seed 和匹配摘要的 `filemanager.abc`、`wallet.abc`、`browser.abc`：

```sh
pnpm build
node scripts/capture-bindings-panel.mjs reports/core-bindings-inputs reports/bindings-panel.json reports/core-bindings-panel
node --test packages/application/dist/test/semantic-bindings.test.js packages/sir/dist/test/environments.test.js
```

生成源码与旧输入均在被忽略的 reports 目录，不提交真实应用源码。本轮没有执行钱包/浏览器全量导入、全量导出或真实业务函数，也没有新增大型中间缓存。

## 后续边界

R3 处理跨作用域同名临时量、单次求值和表达式合并；R4 集中结构选择与节点来源，并深化异常/恢复环境。R5 再退役被替换的兼容规则、收敛过渡入口及成品包验证。当前仅完成 R0–R2 的第一批能力，不宣称整个新核心或全指令恢复已经完成。
