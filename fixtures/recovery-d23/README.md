# D2/D3 官方受控语料

- `captures.js`：异常、异步、共享读写、块级作用域、提前读取、循环逐次捕获、模块对象/正则/函数/类身份及混合运行时消费者。
- `imports.js`：普通和命名空间导入、活动绑定的读取快照、循环模块以及重命名冲突。
- `lazy.js`：官方 `import lazy` 编译产物，用于与低层执行对比每次加载/读取、分支、回调及错误顺序。
- `unused-lazy.js`：无读取指令时不能推断声明是立即加载；缺少阶段证据时保留明确的未确认状态。

`compiled.json` 固定四组 release/debug ABC（13.0.1.0），同时记录源码、编译器和产物哈希。正常测试不需要编译器。更新源码后，开发者可用官方 SDK 重新固定：

```sh
node scripts/build-recovery-d23-fixtures.mjs --update
```

可通过 `ARKREVERSE_ES2ABC` 指定编译器。不带 `--update` 会重新编译并核对清单。生产行为验证位于 `packages/application/test/recovery-d23.test.ts`；分离检查的执行反例与歧义槽隔离测试位于 `packages/printer/test/javascript-adapter.test.ts`。
