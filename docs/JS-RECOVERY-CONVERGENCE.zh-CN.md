# 可读 JS 还原层收敛路线图

制定日期：2026-11-19。基线提交：`f101171`（main）。范围是 SIR 之后到可读 JS 的还原层，即 `@arkreverse/sir`（区域结构化）、`@arkreverse/recover`（绑定、创建、控制流与表达式规划）、`@arkreverse/printer`（AST 发射与映射）和 `@arkreverse/source`（可读化简）。Raw、字节码 CFG、SSA 构建与 lowering 不在本文范围内。

本文是后续重构的约束文档。每个阶段独立合入、独立验收；未满足验收门禁的阶段不得进入下一阶段。

## 结论

分层本身合理：证明层（sir/recover）、代码生成层（printer）、语言糖层（source）的划分与成熟反编译器一致，并且需要同时支持 `low-level-js` 与 `readable-js` 两种视图和源码-PC 映射。

问题出在层间接缝：

1. **跨层事实丢失**。下层已知的语义（合成块的完成方式、绑定身份、初始化状态、副作用、异常域）没有显式传给上层，上层只能根据结构形态反推。例如 `region-workgraph.ts` 把 for-of 迭代尾表示成无操作、无出边的普通块，`normal-regions.ts` 无法区分它和真实终止块；source 层在 JS AST 上重新实现了一套弱于 SSA 的数据流分析。
2. **同一规则两处实现**。方法调用融合、TDZ 守卫清理、字面量装配、try-finally 恢复、别名传播同时存在于 recover（SIR）与 source（AST），修改一处常需同时理解两处，且两处的触发条件相互影响。
3. **同一决策分散硬编码**。printer 中存在多套独立的省略集合与重复的 `op.kind` 白名单（例如 `structuredMembers` 在活跃性计算和语句发射处各写了一份），一处补齐、另一处遗漏即产生残留输出。

## 总体原则

- **事实显式传递，不靠形态反推。** 上层需要的语义由下层以结构化契约给出；缺证据时保守退化，不新增推断逻辑。
- **先保持行为的重构，再加新规则。** 统一契约的第一步必须输出完全不变；新增省略或折叠规则单独提交。
- **不把分散判断原样集中成更大的复杂函数。** 收口的是数据契约和消费方式，不是把各处 if 拼到一起。
- **下线以逐条规则的语义验收为准**，不以行数、helper 数、opcode 覆盖率或回退比例为准。
- **legacy 路径即日起停止扩展**：只修崩溃，不新增或双写还原规则；删除放在最后阶段。

## 阶段顺序

```text
1 显式出口契约
  → 2 统一发射决策（先保持行为）
    → 3 跨层语义事实通道与失效规则
      → 4 模块初始化清理
        → 5 逐条迁移重复规则，legacy 分类收口
```

### 阶段 1：显式出口契约（sir）

**问题。** 区域工作图为 for-of、try/catch 等受保护区域构造合成块（迭代尾 `boundary`、`breakBlockId`、`transferBlocks`），传给普通区域规划时只是空操作块。普通区域规划无法得知它们离开当前区域的方式和去向。`findSharedSingleEntryJoin` 目前通过检查块内是否存在 `Control.Return/Throw` 来区分，这是对空块形态的猜测。

**契约。** 二元的 `fallthrough | abrupt` 不足以表达：`breakBlockId`、`transferBlocks` 对当前区域是非直落出口，但不终止外层执行。契约至少包含完成方式、break/continue 的目标区域和离开当前区域后的去向：

```ts
type RegionExitCompletion =
  | { readonly kind: "normal"; readonly continuesTo: string | null }
  | { readonly kind: "return" }
  | { readonly kind: "throw" }
  | { readonly kind: "break"; readonly targetRegionId: string; readonly continuesTo: string | null }
  | { readonly kind: "continue"; readonly targetRegionId: string };
```

**规则。**

- `region-workgraph.ts` 构造每个合成出口块时必须附带上述契约；没有契约的零出边块按普通块处理且不得参与共享汇合点提升。
- `normal-regions.ts` 判断共享汇合点时，按当前活跃区域栈解释契约：非汇合路径只有在 return、throw，或 break/continue 的目标是当前或外层活跃区域并会发射真实跳转语句时，才视为离开当前分支；`normal` 一律不得跨越。
- 带标签跳转与 finally 路由按目标区域解释，不得因目标不在当前栈内而默认放行。

**涉及文件。** `packages/sir/src/region-workgraph.ts`、`packages/sir/src/normal-regions.ts`、`packages/printer/src/normal-control-flow.ts`。

**验收。**

- `normal-regions.test.ts` 增补：嵌套循环、for-of 内跨层 break/continue、带标签跳转、finally 内早退与共享后续的组合用例，结构化轨迹与原始 CFG 轨迹一致。
- `control-flow-completion.test.ts` 的完成方式与 IteratorClose 场景全部通过。
- 真实样本中已知受益函数（如 `WalletPushExtensionAbility.onReceiveMessage`、`dealWithPassPush`）输出不回退。

**风险说明。** 本阶段直接影响控制流结构化，属于高语义敏感改动，不视为低风险重构。

### 阶段 2：统一发射决策（recover → printer）

**问题。** printer 中至少有以下独立来源决定一个操作是否发射：`reducedFlow.elidedOperationIds`、`asyncProtocol.elidedOperationIds`、`bindings.removedPops`、`bindings.elidedLexicalStores`、`bindings.elidedEnvironmentOperationIds`、`structuredMembers`、`fusedCallElidedOperationIds`、`elidedMoveOperationIds`、`elidedNumericConversions`。它们被活跃性、表达式恢复、语句发射三处各自组合判断，`structuredMembers` 还各带一份 `op.kind` 白名单。

**契约。** 不能只合并为“删除集合”。调用融合中原操作不再单独发射，但行为和来源由新调用承接；类成员装配可能需要替代结果值；环境操作可能只保留声明。统一记录必须包含发射方式、原因、替代值或承接节点、来源操作，以及函数与图版本：

```ts
interface OperationEmissionPlan {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly decisions: ReadonlyMap<string, OperationEmissionDecision>;
}

type OperationEmissionDecision =
  | { readonly mode: "emit" }
  | { readonly mode: "absorbed"; readonly ownerOperationId: string;
      readonly reason: string; readonly sourceOperationIds: readonly string[] }
  | { readonly mode: "value-substituted"; readonly substituteValueId: string;
      readonly reason: string; readonly sourceOperationIds: readonly string[] }
  | { readonly mode: "declaration-only"; readonly declarations: readonly string[]; readonly reason: string }
  | { readonly mode: "omitted"; readonly reason: string };
```

具体字段在 2A 实施时按现有集合的实际语义核定，以上为最小信息要求。

**消费方。** 活跃性与值物化、表达式恢复与值引用替换、语句发射、源码-PC 映射四处都只读这份决策；`absorbed` 的来源操作必须挂到承接节点的映射上，不得丢失。

**两步纪律。**

- **2A（保持行为）**：由 recover 产出决策表，printer 用它替换现有分散判断。输出文本、诊断、函数与操作映射全部不变。
- **2B（新增规则）**：之后的新省略或吸收规则只在 recover 增加带证明的决策，不修改 printer 判断逻辑。

**涉及文件。** `packages/recover/src/source-plan.ts`、`packages/recover/src/expression-plan.ts`、`packages/recover/src/control-flow-plan.ts`、`packages/recover/src/bindings.ts`、`packages/recover/src/runtime-environments.ts`、`packages/recover/src/unit-creation-plan.ts`、`packages/printer/src/javascript-adapter.ts`。

**验收（2A）。**

- 全部包测试与语义等价测试通过。
- 受控语料与真实样本的 readable/low-level 输出逐字节一致，`operationSpans` 与 PC 映射一致，诊断集合一致。

### 阶段 3：跨层语义事实通道与失效规则（recover → printer → source）

**问题。** 代码被打印为 TS AST 后，SSA 层的事实全部丢失，source 只能在 AST 上重新推断。若在补齐事实之前就下线 AST 规则，source 会因缺少证据再长出新的推断逻辑。

**传递的事实。**

| 事实 | 内容 | 典型用途 |
| --- | --- | --- |
| 绑定身份 | 局部、闭包捕获槽、模块本地槽、外部导入；是否活绑定、只读；提升的 function 与带 TDZ 的 class/let/const 区分 | 变量清理、导入折叠、死读判定 |
| 初始化状态 | 某位置该绑定是否已证明完成初始化 | TDZ 守卫清理，不在 AST 上重推 |
| 副作用 | `mayThrow`、`mayInvokeUserCode`、是否依赖 `this` / home object | 前传、重排、死表达式删除 |
| 异常域 | 节点所属异常处理目标 | 禁止重写跨越 try 边界 |
| 来源 | `originSetIds` / 来源操作 | 映射保持 |

事实挂接在瞬态 AST 节点或函数级元数据上，随 `retainRewriteOrigins` 传播。

**失效规则。** 每类 AST 重写声明它保持或使哪些事实失效：

- 纯表达式括号调整、等价条件改写：保持全部事实。
- 语句跨块或跨分支移动：使控制流相关的初始化状态和异常域事实失效。
- 修改赋值目标或新增写入：使单写、只读事实失效。
- 节点复制：副本继承事实，但不得以副本证明原位置。

事实失效后退回保守判定，不复用过期事实。

**语法糖前置条件。** source 保留的变换也要声明依赖的事实，而不是依赖 AST 形态：

| 变换 | 前置条件 |
| --- | --- |
| `super(...)` / `super.x` | home object 一致；`this` 在 super 返回前未被闭包观察；`new.target` 来源确定 |
| `++` / `--` | 目标是局部可写绑定；ToNumeric 只执行一次；无中间观察 |
| 展开 `...` | 迭代协议调用次数与时机不变；参数无空洞 |
| 局部方法调用兜底 | 接收者与被调值来自同一求值；中间无写入；不跨异常域 |
| `?.` / `??` | 被测值可重复读取，不重复触发 getter |
| `&&` / `||` / `?:` | 分支无 else 或分支同构；短路求值次数不变 |

**涉及文件。** `packages/application/src/readable-unit-generation.ts`、`packages/printer/src/javascript-adapter.ts`、`packages/source/src/readable-origins.ts`、`packages/source/src/readable-analysis.ts`、`packages/source/src/readable-effects.ts`。

**验收。** 引入事实通道本身不改变输出；之后每个改用事实的 source 规则单独验收，并补充“事实失效后退化”的反例测试。

### 阶段 4：模块初始化清理（recover → source）

**问题。** `__ark_storeLocalModule` 的剥离目前在 `readable-source.ts` 的 AST 阶段进行，并需要再次运行 `simplifyReadableBlock`；`func_main_0` 中仍可能残留无用的裸标识符引用。

**删除条件。** “指向已提升的 function/class”不能作为统一依据。class 有 TDZ，声明位置承担 `extends`、计算键和静态块的求值；模块槽还涉及活绑定、循环导入、重复写入和初始化期间的重入读取。只有同时满足以下条件，才可把模块写槽标为“已由等价绑定承接”并清理其专属死读：

1. 该槽的所有访问均已被等价的原生绑定承接（单写，或所有读写都映射到同一活绑定）。
2. 不存在初始化期间的重入读取，也不存在通过循环导入观察到未初始化状态的路径。
3. 被清理的读取只服务于该写槽，且已证明不会抛错、不触发 getter、不触发 TDZ。
4. `extends` 表达式求值，以及任何可能抛错或触发用户代码的读取，即使结果未使用也不得删除。

清理决策通过阶段 2 的发射决策表表达，source 中的二次化简补丁随之移除。

**涉及文件。** `packages/recover/src/unit-creation-plan.ts`、`packages/recover/src/bindings.ts`、`packages/source/src/readable-source.ts`。

**验收。** 循环导入、class TDZ、重复写入、`extends` 抛错、初始化期间重入读取各有正反例；真实样本 `func_main_0` 不再残留无用引用且无语义退化。

### 阶段 5：逐条迁移重复规则与 legacy 收口

**迁移顺序。** 每条规则独立提交：

1. try-finally：`sir/finally-regions.ts` 与 `source/readable-finally.ts`
2. TDZ 守卫清理：`recover/bindings.ts` 与 `source/readable-transforms.ts`
3. 对象/数组字面量装配：`recover/expression-plan.ts` 与 `source/readable-values.ts`（`literalPlan`）
4. 方法调用融合：`recover/expression-plan.ts` 与 `source/readable-transforms.ts`（兜底范围收窄而非直接删除）

**分工目标。** 依赖 CFG、SSA、异常表、词法环境、模块槽的证明归 sir/recover；source 只保留声明了前置条件的语言表面变换。

**每条规则的验收门禁。**

1. **行为**：执行结果与原始字节码一致。
2. **异常顺序**：抛错时机、异常值和捕获优先级不变。
3. **完成方式**：return、throw、break、continue、finally 路由与完成值不变。
4. **映射精度**：函数与操作映射不丢失、不降级。
5. **诊断变化**：逐项解释诊断增减，确认没有掩盖真实风险。

SIR 支持某个 opcode 不等于覆盖了它的所有安全装配场景；迁移前须用真实样本确认 AST 侧规则实际命中的场景已被 SIR 侧覆盖。行数和 helper 数只作为可读性参考。

**legacy 收口。** 分三类统计，不混为一个回退比例：

| 类别 | 含义 | 处理 |
| --- | --- | --- |
| 显式 legacy | 调用方指定 `bindingEngine: "legacy"` | 即日起停止扩展，最后评估移除 |
| 自动回退 | semantic 路径失败，`fallbackReason` 非空 | 逐个原因归类，每类须有语义层覆盖或局部保留方案后才能关闭回退 |
| 局部保留 | 局部调度器、保留运行时创建、保留 `__ark_env` 等 | 属于正常保守退化，不计入 legacy |

回退比例低不代表剩余场景可以放弃；删除 legacy 放在所有迁移完成之后。

## 通用验收基线

每个阶段合入前至少执行：

- `pnpm build`；修改 recovery 规则文件后同步 profile 摘要与 `buildId`，`node scripts/validate-profiles.mjs` 通过。
- `pnpm check:boundaries`。
- 全部包测试，包括 `control-flow-completion`、`closure-scopes`、`import-bindings`、`readable-values`、`readable-scopes` 等语义等价测试；HTTP 回环测试在可绑定本地端口的环境中执行。
- 真实样本对照：固定一组 HAP 模块，记录可读输出、诊断、`__ark_call` / `__ark_definedLexical` / `__ark_hole` 计数与映射，与上一阶段对比并解释所有差异。
