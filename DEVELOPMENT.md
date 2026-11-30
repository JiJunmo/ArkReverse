# 开发入口

当前代码版本为 0.3.2。理解实现先读 [当前架构](docs/ARCHITECTURE.zh-CN.md)；本文只提供开发入口，不延续任何历史阶段的完成声明或推进顺序。

## 环境与构建

```sh
pnpm install --frozen-lockfile
pnpm build
```

Node 支持范围由根 `package.json` 定义（24–26），pnpm 固定为 11.9.0。每包通过 TypeScript 严格模式编译。包依赖改变后按依赖顺序构建；仅修改某包且依赖产物已有时可以 `pnpm --filter @arkreverse/source build`。

原生后端需要已准备好的官方 SDK/运行时。常规分析主要使用 `build/dev/native/arkr-raw-inspect`，图调试可使用 `arkr-abckit-inspect`。构建条件以 `native/CMakeLists.txt` 为准，当前主力为 macOS arm64。

```sh
pnpm native:configure
pnpm native:build
pnpm native:test
pnpm profiles:validate
```

没有本地工具链时，不用反复执行下载和全量构建来验证普通界面或 TypeScript 修改。`artifacts/`、`build/`、`reports/` 和桌面 `out/` 不进入版本管理。

## 开发与验证命令

| 命令 | 作用 |
|---|---|
| `pnpm desktop:dev` | 启动 Electron 开发端；脚本包含工作区构建 |
| `pnpm cli ...` | 调用 CLI |
| `pnpm mcp --stdio` | 无 GUI 的自用 MCP |
| `pnpm --filter @arkreverse/source test` | 仅运行相关包的测试 |
| `node --test packages/application/dist/test/import-bindings.test.js` | 仅运行指定测试文件 |
| `pnpm test` | 原有全工作区测试入口；不是每次修改都必须运行 |
| `pnpm check:boundaries` | 仅检查包依赖边界 |
| `pnpm check` | 原有完整工程检查，包含构建、全部测试、原生和 corpus；CI/较大交付按需使用 |

保留原有 Node 测试机制，不另建测试运行器或阶段门槛。改变了源码后先构建相关包；确有行为改动时按影响范围选择验证，见[测试约定](docs/TESTING.zh-CN.md)。文档归档、目录整理不因此触发测试集、原生重建或真实应用分析。

## 固定语料

`fixtures/` 中的小型源码和固定 ABC 用于重现特定语义；普通测试不重新调用编译器。fixture 生成脚本只在修改对应语料时手动执行，例如：

```sh
node scripts/build-readable-values-fixtures.mjs --update
node scripts/build-import-bindings-fixtures.mjs --update
node scripts/build-control-flow-fixtures.mjs --async-protected --update
```

脚本使用本机 DevEco SDK，或 `ARKREVERSE_ES2ABC` 指定的编译器。保留 release/debug 两种编译形态；修改源码后同时更新固定产物和摘要，不手工修改 ABC。

## 修改恢复核心

当前执行链与维护问题以架构文档为准。实现前明确语义责任归属、输入事实和实际消费者；不要以新增组件、回退后能生成文本或局部测试通过代替机制完成。遇到未实现的通用分析，明确记录边界，不把它自动解释成语义必须保留。

生成规则变化需要更新相关缓存身份/profile 摘要。profile 的源文件清单和摘要位于 `profiles/*/profile.json`；用 `pnpm profiles:validate` 检查。旧项目、用户批注和原始对象应保留；本次文档/测试整理不改变恢复算法和缓存身份。

## 打包

```sh
pnpm desktop:package:mac
node scripts/package-release-macos.mjs --distribution
```

`ARKREVERSE_MAC_OUT` 可以指定输出目录。打包包含 Electron、Node 运行入口、原生工具、profile 和生产依赖；发行文档只收集当前说明，不附带历史设计与验收报告。当前使用 ad-hoc 签名，没有公证。

GitHub Actions 的 **Package all platforms** 在推送 `main` 或手动触发时，同一轮构建 macOS arm64、Windows x64 和 Linux 无头版（x64、ARM64）。仓库内发往 `main` 的合并请求也会触发。构建通过后在同一个运行详情的 Artifacts 下载各平台产物。需要将 Windows 包上传到已有 Release 时，手动触发并填写 `windows_publish_release_tag`。Linux 预览标签继续使用 [Linux 预览发布](docs/LINUX-HEADLESS.zh-CN.md#github-预览发布)流程。

macOS CI 从私有 Release 下载固定的原生 SDK，按 SHA-256 校验后，从当前提交编译 Raw 后端。SDK 中的 AbcKit 检查器和 `ark_disasm` 使用预编译版本。更新 SDK 时同步修改 `package-macos.yml` 中的资产名称、校验值和对应源码树。Windows 默认从 `v0.3.3` 下载已验证的原生后端，可在手动运行时指定其他资产。

## 文档维护

当前实现主干为 `docs/ARCHITECTURE.zh-CN.md`。代码职责或执行链改变时直接更新对应章节，不为每个小改动再建立一份路标/验收文档。验证结果写在提交说明或必要的简短变更说明中；本机日志进入 `reports/`。

`archive/` 保存历史原文，默认搜索忽略；需要追查时使用 `rg --no-ignore archive/2026-11-13-development`。这些冻结脚本不再是当前开发门槛。
