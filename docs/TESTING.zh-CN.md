# 测试维护与使用约定

测试辅助开发，不定义架构，也不代替实现审查。沿用 Node 自带测试机制；不另建阶段验收体系。文档归档和目录整理不要求跑测试集。

## 1. 保留什么

- 维护边界：原始解码、值/控制流、异常顺序、接收者、闭包共享状态、导入读取时机。
- 产品契约：存储和锁、缓存、索引/引用、批注、项目生命周期、适配器协议。
- 受控编译语料：必要的 release/debug 形态与真实曾出现的错误。普通测试读固定 ABC，不重新编译、不导入大型真实应用。

同一性质不因多个阶段重复新增测试。新增用例前先找现有测试的责任位置；同一个功能在不同层的测试应各自验证不同责任，不重复建立整套工程和完整验收。

## 2. 如何选择

| 修改范围 | 需要时使用的现有入口 |
|---|---|
| 某个纯算法或包 | `pnpm --filter @arkreverse/source test`，替换成实际包名 |
| 单个恢复行为 | `node --test packages/application/dist/test/import-bindings.test.js`，替换成实际文件 |
| 本轮相关代码需要编译 | 构建受影响包及其依赖，不把无关原生重建当作默认步骤 |
| 跨模块产品行为或较大交付 | 按需使用 `pnpm test` / `pnpm check` |
| 只是文档、归档、名称整理 | 静态核对路径、引用和差异；不自动运行测试集或应用 |

这些都是原有入口，没有改变 `pnpm test` 的全工作区含义，也没有降低 CI 的检查范围。不要让某个验证脚本在内部再调用上一阶段的整组验证。

## 3. 当前测试归属

| 位置 | 维护内容 |
|---|---|
| `sir/test`、`recover/test` | 图、值、环境、初始化和恢复事实 |
| `printer/test` | 输出能力、底层运行语义、表达式和来源构造 |
| `source/test` | 高层代码组织、作用域、条件/调用/字面量整理 |
| `application/test/import-bindings.test.ts` | 普通/延迟导入、捕获共享、初始化和来源关联的编译语料闭环 |
| `application/test/readable-values.test.ts` | 求值顺序、属性键、模板、可选访问、字面量与快照 |
| `application/test/control-flow-completion.test.ts` | 循环、异常区域、清理和完成方式 |
| `application/test/async-protected.test.ts` | await、异常、提前返回和资源关闭组合 |
| `application/test/decompiler-composition.test.ts` | 异步捕获、访问器、迭代器关闭等组合形态 |
| `application/test/project-cache-migration.test.ts` | 旧目录、过期缓存、批注和位置保留 |
| `storage/test`、`indexer/test` | 持久化、索引、锁和查询契约 |
| `cli/test`、`mcp-server/test`、`workbench/test`、`desktop/test` | 各入口、协议与项目交互 |

其余 `application/test` 按功能命名。函数体相似不意味着可以删除：例如初始化前读取、关闭资源时抛错和间接调用接收者是不同义务。先合并独立行为，再退出重复工程。

## 4. 本次精简

- 旧阶段验收及其辅助库整体归档：退出多轮报告依赖、逐阶段重复运行测试和旧目标账本断言。
- `semantic-bindings.test.ts` 的只写捕获、独立调用状态、模块常量和来源验证合并到 `import-bindings.test.ts`；初始化前读取已有同类验证，不重复保留一套工程。
- `readable-ast.test.ts` 的属性名、模板、条件副作用和可选属性验证，以及 `v022-m4-property-order.test.ts` 的动态键读写，合并到 `readable-values.test.ts`。
- 三套重复语料、编译产物和生成脚本退出维护目录；独立行为进入保留语料，更新对应官方编译产物。
- source 中重复的模块读取/检查组合移除，由 application 的 `import-read.test.ts` 使用真实生产 helper 验证，保留读取、检查和异常的事件顺序。
- 版本/阶段命名的测试改为功能命名；已退役/改名测试的旧 dist 产物一并清除，防止旧通配符继续执行它们。

来源核对保留“生成范围属于原函数”和简单捕获函数的跨视图对应；不把复杂区域的每个位置都要求对应底层 JS 的一段文本，原始控制转移不一定打印为底层语句。此处没有修改生产来源算法。

## 5. 后续维护

实现审查先看职责、输入输出事实与通用算法，测试只验证相关行为。避免冻结临时变量编号、文件总字符数或某次优化阶段名称作为长期正确性标准。不要为了阶段完成再生成新的验收脚本、累计测试数量和全应用报告。

真实 HAP 对照和全量性能测量只在它们能回答具体问题时执行，不作为每个改动的固定动作。历史脚本和基线在 `archive/`，追查时按需读取，不重新加入默认流程。
