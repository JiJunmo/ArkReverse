# 可读源码 AST 管线受控语料

`source.js` 是自有源码。`compiled.json` 固定官方 DevEco Studio SDK `es2abc` 生成的 release/debug 两份独立 ABC 13.0.1.0，包含源码、编译器和产物 SHA-256，以及编译参数。七个导出函数覆盖与隐藏参数同名的普通属性、多行字符串、模板插值、有副作用的重复条件与可选链。

重新核验：

```sh
node scripts/build-readable-ast-fixtures.mjs
```

默认编译器路径是 macOS DevEco Studio SDK，可用 `ARKREVERSE_ES2ABC` 指定。只有审阅过编译器/源码/输出差异后才使用 `--update` 更新固定数据；普通回归无需编译器。

行为测试位于 `packages/application/test/readable-ast.test.ts`，通过项目服务、原生读取和 SourceView 生成两种 JS 视图，再与原源码比较返回值、属性访问次数、顺序及异常身份。需要已构建的 `build/dev/native/arkr-raw-inspect`；缺少时明确跳过，不冒充行为通过。测试只执行自有语料。

`packages/source/test/readable-pipeline.test.ts` 补充直接 AST 边界反例：正则字面量、模板原文、声明遮蔽、捕获和写入的隐藏参数、局部辅助函数、Unicode、长复制链及区域外读取。正则字面量测试验证转换器，不代表底层正则指令已经补齐。
