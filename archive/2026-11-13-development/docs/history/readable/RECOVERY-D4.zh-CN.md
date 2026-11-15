# D4：区域工作图、迭代器与共享清理

2026-11-12。对应[恢复执行计划](../../design/DECOMPILER-RECOVERY-EXECUTION-PLAN.zh-CN.md)的 D4。

**状态：D4 已完成限定范围的结构与语义验收。** 默认可读路径使用同一个可组合区域工作图；真实目标、跨层循环退出、嵌套与提前返回清理的正例通过，未知及输入异常形态保留明确边界。最终机器记录 `semanticSignoff: complete`，D5–D7 尚未实施。产品版本仍为 0.3.1，未打包、提交 Git 或修改远程。

## 实际替换的生成链

可读路径在 `planFunctionControlFlow` 中只调用一个区域工作图，直接消费其结果或明确保留；不再依次尝试正常区域、保护区域、无环、单循环等完整函数方案。底层视图继续使用原兼容入口；两种视图的职责和来源身份保持。

工作图维护原始块集合、正常/异常出口和原边身份。迭代器协议形成循环区域，异常区域以受影响候选工作队列重试；已归约的内层区域能够继续参加外层归约。正常分支与循环复用原有有效算子，在区域内和根图消费，不另建完整规划器串行试探。多个独立 catch、循环内 catch、嵌套保护范围及无副作用的完成中继已接通。只有无可观察作用的中继和已求值返回才允许越过保护范围边界。

未知协议尝试隔离到单入口循环区域，前后代码继续结构化；无法证明隔离才保留整函数分派。局部保留不删除异常处理器，也不以函数包装改变 return 的作用对象。原因包含具体入口或未合并异常边。

## 同步迭代器恢复

`recover/iterator-regions.ts` 通过值身份及完整协议识别 `getiterator`、缓存 next、对象检查、done/value 读取、循环回边和异常关闭。没有应用路径、业务函数名、PC 常数或寄存器编号条件。

协议入口前仅允许编译器的中性转发及基本常量设置；不能将迭代器获取跨越用户调用。next、对象检查、done 的顺序和保护边界必须匹配；协议值不能逃逸到业务代码。读取 done/value 失败时不新增关闭。

`iterator-protocol.ts` 对允许的编译器操作做有限抽象执行，枚举 return 缺失、null、可调用、不可调用、getter 抛错、调用抛错及非对象返回；未知指令或无法确认的分支拒绝恢复。异常路径必须保持原业务异常的优先级。普通提前返回/break 的内联关闭经过同样核对后，由语言循环承接；continue 不额外关闭。原始复制边及返回值快照保留。

Printer 仅按计划生成 `for…of`、必要的带标签 break 及完成状态，不在源码文本中猜循环。迭代器被语言结构承接的指令保留区域来源。

## 共享 finally 与已有规则退出

`sir/finally-regions.ts` 在异常区域与正常结构形成后，匹配同一挂起异常、正常 hole 哨兵、共享清理及对应重抛，生成显式 finally 区域。返回路径已有的清理副本不作猜测性合并：进入共享 finally 前用明确的返回绕过标志保持原行为。返回值先求值和保存，成功后才写绕过标志，求值抛错仍走原异常处理；嵌套区域的标志逐层传递。用户 catch 的可观察代码不能被当成编译器中继删除。

需要异常边复制时，保留必要 catch/rethrow 以保存清理所需状态。路由变量声明位于 try 之前时也能输出 finally，不因多一个前缀声明丢失函数体。原 pending 检查由语言结构承接，不生成未声明的死 phi 写入。已由工作图恢复 finally 的函数退出 `readable-finally.ts` 的旧 AST 语义推断；旧输入和未迁移形态仍有明确兼容入口。

普通共享清理的两层 finally、清理抛错时的覆盖顺序、以及清理读取异常前不同赋值快照均经过自有受控源码/底层/可读三方行为对照。

## 七个真实单元的结果

保持 148 个原函数全部生成，来源跟踪重放与生产结果相同。底层输出与 D2/D3 逐字一致，没有新增整函数状态机。没有进行钱包或浏览器全量导入、导出，也没有执行其业务函数。

| 单元 | 临时声明：D2/D3 → 本轮 | 字符数：D2/D3 → 本轮 |
| --- | ---: | ---: |
| 文件管理 MainAbility | 36 → 36 | 17,169 → 17,195 |
| 钱包 MainAbility | 23 → 15 | 31,681 → 30,930 |
| 钱包 MyAbilityStage | 7 → 7 | 41,924 → 41,982 |
| 浏览器 MainAbility | 5 → 5 | 5,003 → 5,027 |
| 浏览器延迟包装单元 | 257 → 255 | 60,661 → 60,643 |
| AccountPluginManager | 99 → 47 | 38,226 → 10,372 |
| DevToolsAbility | 31 → 31 | 12,085 → 12,085 |

`AccountPluginManager.createPluginList` 从 **30,939 → 3,069 字符**：整函数分派消失，生成一个 `for…of`，没有手工 next/return/迭代器关闭支架。归约摘要同时记录循环协议、分支和序列消费。循环输出使用正式声明绑定，并保留与原 SSA 值的赋值关系，避免赋值式循环头让旧整理器整体退出；这不是猜业务变量名。临时声明和调用组合尚有明显冗余，属于 D5，不能用字符减少宣称已达到参考源码的简洁度。

本轮曾引入钱包异步函数整体分派，原因是同一异步返回对象经过多层 Phi/Move，旧分析只接受完全相同的输入编号；已按唯一根值识别修复，保持拒绝未知来源，底层兼容路径未变。还修复了读取迭代值的边复制引用已消除别名、finally 路由前缀导致函数无法生成及死 catch 写入未声明变量的问题。

## 轨迹、缓存与存储边界

工作图的详细轨迹只在当前单元分析和显式审计中保留，记录算子、原块/操作、复制边和异常边。最终生产函数结果只保存算子计数与必要诊断，不将完整工作图再次写入项目缓存。指定目标的详细轨迹写入冻结审计基线，私有源码位于被忽略的 `reports/`。

更新了可读源码缓存身份和视图构建身份，三个 profile 包含新增规则文件并重新计算摘要；旧缓存不冒充新结果。没有引入全应用中间表示落盘。

## 两个反例的输入层定位（后续核对）

两个分歧都已在**不经过 CFG、SSA、恢复计划和生成 JS 的直接寄存器执行**中复现，覆盖固定的 release/debug 两份原 ABC。测试解释器只实现这两个受控函数涉及的指令；按原 PC 跳转、按原寄存器读写、按原异常表次序分发，没有修补输入。未知指令在执行前拒绝，不能被字节码中的 catch 吞掉。

| 形态 | release 原指令中的问题 | debug 复核 | 当前恢复边界 |
| --- | --- | --- | --- |
| 嵌套循环、标签 continue | PC 948 的 `sta r21` 将保存的外层 next 从函数覆盖成 undefined；回边恢复该值后，PC 37 调用失败。此前 visit 为 `(1,1)、(1,2)` | PC 199 覆盖 r19，PC 51 调用失败 | 保留局部循环分派；原输入不能直接换成返回 `[2,3]` 的两个原生循环 |
| 提前 return、清理抛错 | PC 51 的 inner 调用在 `[15,77)` 保护范围内，异常先到 79，再从重抛进入 92；清理标志 r7 仍为 undefined，PC 115 再次调用 inner。outer 抛错也会再次经过 inner/outer | 首次 inner 调用 PC 64 → handler 100；再次调用 PC 132 → handler 155 | 保留输入的清理行为；不能直接合并成只执行一次的原生 finally |

release 的 inner 抛错事件为 `body → return → inner → inner → outer`，源码为 `body → return → inner → outer`。直接执行、底层 JS、可读 JS 三方一致。正常返回、body/return/tail 抛错、无提前返回、空循环、普通嵌套循环及循环体抛错均单独核对，不能只检查一个失败路径。

SDK 的汇编输出、xpanda 独立解码的关键寄存器写入和异常范围与原始读取相符。官方运行时的 [MOV/LDA/STA、条件跳转、调用和异常解释](https://github.com/openharmony/arkcompiler_ets_runtime/blob/master/ecmascript/interpreter/interpreter-inl.cpp)以及 [FindCatchBlock](https://github.com/openharmony/arkcompiler_ets_runtime/blob/master/ecmascript/method.cpp)支持这里采用的寄存器和分发规则：按抛错指令 PC 选择原表中第一个覆盖项，进入处理器时保留寄存器。条件跳转只测试布尔值和数值零，测试解释器没有将其简化成 JS 的通用真假判断。这里是对官方实现的核对和受限模拟，**没有执行官方 Ark VM**；不能扩展成“所有 SDK 版本都有问题”的结论。

持久记录见[输入诊断基线](../../../benchmarks/baselines/2026-11-12-recovery-d4-input-diagnosis.json)，包含原 ABC/函数指令字节摘要、原异常表、关键 PC、12 组 finally 正常/异常路径和来源限制。该诊断可离线复验，不要求安装 xpanda 或重新编译语料。

**修正的是验收归因，而非发明输入中不存在的语义。** 定位阶段没有证据要求修改生产读取、SSA 或异常分发来修这两个具体反例，因此该阶段没有更改反编译核心。后续通用结构恢复与正例验收见下节。新增原指令/底层/可读三方回归，以具体预期事件替换“只要与源码不同就算通过”的宽泛断言。定位阶段核心未变，沿用既有七单元证据；最终核心修改后另外执行一轮固定七单元重放，不进行真实应用全量分析。

## 最终补齐：跨层退出与返回清理

增加独立的 `completions.js` 和官方 release/debug 固定 ABC；原先 `control.js` 与异常 ABC 没有更换或修补。

- **多个迭代器出口**：只有完整验证了内联 IteratorClose 的退出边，才能成为原生循环的跨层转移。跟随私有无副作用中继保留每条原复制边；循环记录普通完成、break 和外层目标，输出原生 for…of 后由同一工作图继续归约。迭代器关闭后继续外层或退出外层时，不会误执行内层循环后的业务代码。额外目标和复制边进入归约轨迹；生产缓存仍只保留计数。
- **提前返回的共享 finally**：保留已有返回路径清理，以明确标志绕过共享清理，不假设不同副本等价。先求值并保存返回值，再设置所有相关外层标志；求值或内联清理抛错时，标志尚未设置，继续原异常路径。原生 finally 承接正常和异常的共享清理；经归约消去的重抛仍保留向外层 catch 传递状态的私有 SSA 复制。
- **异常完成后的存储活跃性**：修正源码整理中 finally 只按正常后继计算活跃变量的问题。清理结束后传播挂起异常时，外层 catch 读到的赋值必须保留；专门验证纯赋值、条件赋值和返回求值抛错。
- **缓存与摘要**：可读构建身份更新到 `region-reduction-d4-2`，三个 profile 重算摘要；局部状态机计数包含迭代器体，避免摘要漏算。

正例中的 `crossTransfers` 使用数值外层循环和迭代器内层循环，包含跨层 continue、跨层 break 及循环后业务调用；**不据此宣称任意嵌套迭代器都能恢复**。`guardedReturn` 在真实源码中显式设置内层/外层清理标志，避免当前 SDK 的重复清理影响源码等价性。还原结果保留这些真实用户语句，不将它们冒充反编译器可任意删除的编译器标志。

两个正例共 126 组组合场景、378 次与源码预期的行为比较，要求直接原指令执行、底层 JS、可读 JS 全部一致。覆盖 normal/continue-outer/break-outer、next getter/调用/返回类型、done/value/body 抛错、return getter/调用/返回类型/null/缺失/不可调用，以及嵌套 finally 的正常/提前返回、各步骤抛错、返回对象身份与清理后的对象状态。结构断言同时要求一个原生 for…of、两层原生 finally、无整函数或局部状态机。

D4 的完成范围是统一图上的这些可组合结构与完整验证过的协议，以及未知形态的明确保留。原异常编译产物继续按原字节码行为回归，其中的嵌套双迭代器仍局部保留；内联返回清理副本也保留，后续 D5 只能在单独证明求值、保护边界和执行次数后整理。它们不被计为已经生成最简源码，也不再被混记为尚未定位的生产语义错误。未执行官方 VM 的限制继续体现在输入诊断中。

最终记录：[D4 最终验收](../../../benchmarks/baselines/2026-11-12-recovery-d4-final.json)，`semanticSignoff: complete`、`unresolved: []`，保留项位于独立的 `retainedInputs`。不能仅把记录中的状态改成 complete：验证器必须实际执行包含四方行为和原生节点断言的应用测试，并核验七单元来源与底层一致性。

## 验证与复现

最终定向核心 203 项及 application 8 项集成验证通过，共 **211 项，无跳过**。新增一组官方 release/debug 固定 ABC，覆盖迭代器关闭、提前退出、多个异常区、嵌套循环、共享/带状态快照的 finally 与两个保留反例。对 next、done、value、body、return getter/调用、返回类型和缺失 return 做具体事件轨迹对照；修改关闭方法、检查顺序和重抛值的负例必须拒绝 for…of 恢复。

初始冻结记录：[D4 主线与当时剩余问题](../../../benchmarks/baselines/2026-11-12-recovery-d4.json)保持不变，后续定位与最终完成分别有独立记录。D4 两个真实结构门槛和新增行为门槛通过；D5 的两项表达式目标仍未通过，另三项后续目标未测，按各自阶段报告。

```sh
pnpm build
node scripts/capture-recovery-d0.mjs reports/core-bindings-inputs reports/recovery-d4-final-panel.json reports/recovery-d4-final
node scripts/verify-recovery-d4.mjs reports/recovery-d4-final reports/recovery-d4-final-panel.json benchmarks/baselines/2026-11-12-recovery-d4-final.json --require-complete
node scripts/check-recovery-targets.mjs reports/recovery-d4-final reports/recovery-d4-final-target-results.json --phase=D4
```

验证脚本复验输入诊断、正例四方行为、原生节点及当前七单元证据，同时记录明确保留项；`--require-complete` 用于严格语义完成检查。真实面板未变的底层输出与函数身份、导入读取和来源覆盖分别核验。

仅重跑两个受控组及原输入诊断：

```sh
pnpm --filter @arkreverse/application build
node --test packages/application/dist/test/recovery-d4.test.js
node scripts/diagnose-recovery-d4-inputs.mjs
```

原始 D4 冻结记录保留；定位后的验证报告为 [D4 后续验收记录](../../../benchmarks/baselines/2026-11-12-recovery-d4-followup.json)，输入诊断没有被写成生产层语义修复。

最终构建、包边界、三个 profile 及差异格式检查通过。固定七单元仅重放一轮，148 个函数全部生成，底层与 D2/D3 逐字一致，归约轨迹重放与生产输出一致，没有新增整函数状态机；本轮七单元的指标与原 D4 主线相同。
