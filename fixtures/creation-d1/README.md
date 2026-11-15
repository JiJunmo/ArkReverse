# D1 创建与访问器受控样本

`source.js` 验证实例/静态访问器、静态普通方法、不同类的同名方法、递归和共享函数引用；`dynamic.js` 验证属性及类成员覆盖的执行顺序。只执行本目录自有代码，不执行真实应用代码。

`compiled.json` 固定官方 SDK `es2abc` 的 release/debug ABC，包含源码、编译器和产物哈希。普通测试直接读取固定产物，无需编译器。需要主动更新源码后重新固定时执行：

```sh
node scripts/build-creation-d1-fixtures.mjs --update
```

可用 `ARKREVERSE_ES2ABC` 指定编译器位置。不带 `--update` 时重新编译并核对清单。

生产行为测试：`packages/application/test/creation-plan.test.ts`；成员事实反例：`packages/recover/test/member-evidence.test.ts`；目录证据优先及无证据不猜测：`packages/workbench/test/source-project.test.ts`。
