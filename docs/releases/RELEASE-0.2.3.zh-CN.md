# ArkReverse 0.2.3 最终版（macOS arm64 预览版）

日期：2026-11-05。Git 标签 `v0.2.3`。本版在现有架构内改善作用域、回调归属和普通异常处理的可读性，最终冻结包含可读源码 AST 管线整改。

- 安全回调放回创建位置，左侧按所属方法归组；保留多实例、共享变量写入和注销时的函数身份。
- 有证据的模块常量还原为实际值；公开类名别名按模块槽展示，原始编译名保留，不猜类名和业务变量名。
- 单处理器普通保护区恢复为一个 try/catch，避免逐操作复制；保护区外错误与处理器自身异常继续传播。
- 嵌套函数仍有实体身份、跨度、跳转和重命名；不确定的捕获、多处创建、局部类与已观察反射保留辅助表达式和诊断。
- 删除可读转换中的语义正则和手写扫描器，文件/函数视图共用节点规则；优化循环不再打印和重解析。修复属性名误改、模板插值漏改及有副作用条件的执行次数错误，保留 Unicode 名称、字符串和导航范围。

固定 FileManager MainAbility 保持 23/23 个函数体，八个回调回到父方法，文本在 S1–S5 从 2202 行降到 390 行，最终 AST 管线输出 376 行。单文件可读转换中位耗时对照为 85.2 → 65.2 ms，只代表该阶段，不是全应用提速或准确率。本轮没有重跑两个大型应用的全量分析。

最终整改按各包最后有效结果计 371 项通过、3 项完整编译器闭环跳过、0 失败；包括修复 Unicode 回归后的受影响包补测，最后规则/官方语料/profile 定向复测 46/46。官方 SDK release/debug 自有语料新增属性、模板、条件次数和 getter/异常验证。见 [AST 整改记录](../history/0.2.3/READABLE-AST-REFACTOR.zh-CN.md)。

此前 S1–S5 原生 4/4、收尾定向 107 项和隔离 GUI 成品验收保留为阶段证据，包括导入、导航批注、资源、14 文件导出和项目生命周期，未冒充冻结时重新全跑。最终 App/ZIP 重新构建，分发流程核验包内 MCP 自检、签名完整性及 ZIP 解压。细节见 [阶段交付](../history/0.2.3/DELIVERY.zh-CN.md)、[支持矩阵](../../SUPPORT-MATRIX.zh-CN.md)。

仍是调查用 JS 伪代码：复杂异常、循环闭包、完整函数反射标志、派生构造高级语法与任意模块数据初始化不完整；必要或暂未证明可消除的临时变量继续保留。

- App：`packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app`。
- ZIP：`packages/desktop/out/releases/ArkReverse-0.2.3-macos-arm64.zip`，附 SHA-256 与来源清单，保留旧版 ZIP。
- 包内无头入口：`ArkReverse.app/Contents/MacOS/arkreverse-mcp --self-check`。
- macOS arm64、临时签名、本机预览；未公证，独立设备与其他平台未验收。
- 最终代码按用户要求归档并同步仓库，标签 `v0.2.3`；App/ZIP 保留在本地忽略目录，不作为 Git 大文件上传，也未自动创建 GitHub Release。

## 后续正式跨设备分发

本版的临时签名不具备 Developer ID 开发者身份，也没有苹果公证票据，不能把本机验证通过当作其他 Mac 默认安全设置下可运行。苹果认可的站外直接分发流程是：

1. 加入 Apple Developer Program，在钥匙串安装 **Developer ID Application** 证书及对应私钥。
2. 为 Electron 主程序、Helper、原生分析工具和动态库配置所需权限、Hardened Runtime 与安全时间戳，按嵌套顺序签名。当前脚本的 `codesign --sign -` 只是临时签名，正式流程仍需接入。
3. 使用 `notarytool` 提交签名产物，检查苹果返回的结果；通过后用 `stapler` 将票据附到 App，再生成分发 ZIP/DMG。
4. 核验签名、票据和 Gatekeeper，并在另一台兼容 Mac 上下载、首次打开、导入与反编译验收。

无需通过 Mac App Store 分发。证书和私钥留在开发机钥匙串或 CI 密钥存储，不进仓库。签名不会把 arm64 版本变成 Intel 版本，Intel Mac 仍需单独适配构建。

官方依据：[Apple Developer ID](https://developer.apple.com/developer-id/)、[公证流程](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)、[Electron 签名与公证](https://www.electronforge.io/guides/code-signing/code-signing-macos)。
