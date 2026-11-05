# 0.2.2 M4：动态属性读取正确性复核

收口审阅浏览器 `updateDrag` 时发现原始指令路径将 `object[key]` 显示成 `key[object]`。该问题在 M2/M3 已存在，属于操作数角色错误，不能作为可读性优化的必要妥协。

官方依据是项目锁定的 ets_runtime 提交 `8435c34f27dc77fdead2c7974ed6950fe9b81208` 的 [interpreter_assembly.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/interpreter/interpreter_assembly.cpp)：`HandleLdobjbyvalueImm8V8`、`HandleLdobjbyvalueImm16V8` 与 `HandleLdsuperbyvalueImm8V8` 都从寄存器取 receiver、从累加器取 propKey。

Raw CFG 输入顺序为寄存器在前、累加器在后，因此使用 receiver/key；AbcKit Graph 的原有 key/receiver 顺序保留，不能统一翻转两条入口。

`source.js` 经官方 DevEco SDK es2abc 固定为 ABC 13.0.1.0 的 release/debug 两份产物。每份 1 单元、4 函数，在真实原生读取和正常项目服务中生成两种代码视图，执行验证动态键、Symbol、数组首元素、空数组、null 异常以及 Proxy 的读取/写入次序。SIR 单测分别检查普通/父类按值读取的两个入口角色；不将此称为父类形态的原 Ark VM 执行证明。

```sh
node scripts/build-v022-m4-fixtures.mjs
node --test packages/application/dist/test/v022-m4-property-order.test.js
```

日常测试使用固定字节，无需重装编译器；`--update` 仅用于审核后的语料更新。编译器、源文件和产物摘要存于 `compiled.json`。
