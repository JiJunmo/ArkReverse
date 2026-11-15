# M5：0.2.0 本机预览版收口

冻结日期：2026-11-04；测量与验收日期：2026-11-03 至 2026-11-04。V02-25 至 V02-27 按 **macOS arm64 预览分发范围**收口；不把独立设备、正式签名公证或未执行的两大型应用全量输出对照标记为验收通过。

## 1. 交付项

| 任务 | 结果 |
|---|---|
| V02-25 | 版本冻结前工作区回归；钱包/浏览器各一次新项目准备及源码/Panda/引用/配置/资源抽样；真实小 HAP 的成品桌面与跨入口流程 |
| V02-26 | 产品及 16 个包、CMake、CLI/MCP/原生版本统一为 0.2.0；成品 MCP 仓库外运行；macOS ZIP、SHA-256 与来源清单；解压后重新验证签名和 MCP 自检 |
| V02-27 | README、开发状态、规划、变更、发布说明、支持矩阵与本记录；本地源码提交与 `v0.2.0` 标签；真实输入和大型产物不入 Git |

新增版本一致性检查 `pnpm check:release-version`，并纳入 `pnpm check`。项目、协议和缓存 schema 按各自契约保留，不随产品版本机械递增。线程仍按 256 单元回收。

桌面验收发现并修正一个发布问题：导出计划使用 `BigInt(Number.MAX_SAFE_INTEGER / 5)`，会将小数转换为 BigInt 而报错。现在用整数完成乘法、元数据空间合计和安全上限裁剪；计划中的已生成/未支持/失败数量改用真实质量记录，未打开项目不再显示全部函数已经还原。HTTP 端到端检查覆盖生成前后的计划。

## 2. 回归与成品流程

- 工作区 316 项：313 通过、3 项因完整 OpenHarmony 编译器缺失跳过、0 失败。导出计划修复后补跑相关 HTTP 导入/计划/导出/校验闭环，通过；未为该界面修复重跑大应用。
- Debug 原生 CTest 4/4 通过；Release 原生构建通过。
- 工具链锁、包依赖边界、产品版本一致性、字节码语义目录、AbcKit 生成映射、Raw 与 SIR 固定语料检查通过。
- 完整受控语料重新编译明确跳过；现有固定 ABC、资源表和 V02-19 release/debug 官方编译对仍被执行。没有将 Node 对照测试扩大宣称为原始 Ark VM 全程序语义证明。
- `scripts/validate-packaged-mcp.mjs` 验证成品包在仓库外含空格目录、无系统 Node 的 PATH 下启动 stdio/HTTP，分析 7/7 函数、导出、文本一致及正常退出。证据：[MCP 成品记录](../../../benchmarks/baselines/2026-11-03-m5-packaged-mcp.json)。
- `scripts/validate-packaged-desktop.mjs` 使用成品临时副本的独立验收引导加载**未修改的产品主进程、preload、Utility Process 和网页文件**；隔离用户目录，不写用户最近项目。覆盖 UI 导入、源码目录、移走原输入、F12、Shift+F12、返回、F2 中文重命名、原生菜单撤销、原包/组件/资源、原生 MCP 设置/自检、清理预览、导出与退出；GUI/HTTP/CLI/包内 MCP/导出文本相同。证据：[桌面记录](../../../benchmarks/baselines/2026-11-04-m5-desktop.json)。

这不是独立设备或完全无测试引导的人工安装验收。macOS 原生文件选择器与系统权限确认没有伪装为自动化通过。

## 3. 两个真实应用的抽样

固定原输入，逐个创建全新项目，不复用旧索引或旧 JS。主机与 Node 版本、单项计时、RSS 采样方式和输入路径均保存在 JSON。两个进程分别完成各应用的准备；没有并行跑两应用分析，也没有全量源码导出。

| 指标 | 钱包 | 浏览器 |
|---|---:|---:|
| ABC | 2 | 2 |
| 源码文件 | 9,378 | 11,053 |
| 函数 | 155,703 | 214,219 |
| 目录 ready（包括初始化事实恢复） | 83.6 秒 | 116.3 秒 |
| 完整准备/索引 | 191.3 秒 | 269.2 秒 |
| 项目体积（含原包与少量源码缓存） | 577,561,630 字节（约 551 MiB） | 764,458,440 字节（约 729 MiB） |
| 代表文件 | `phone/src/main/ets/Ability/MainAbility.ts` | `entry/src/main/ets/abilities/LazyMainAbilityWrapper.ts` |
| 代表文件实际函数体/总数 | 21/23；未支持 2，失败 0 | 32/35；未支持 3，失败 0 |
| 热缓存源码 p95（20 次） | 4 ms | 8 ms |
| 索引搜索 p95（20 次） | 192 ms | 246 ms |
| 引用单页 p95（20 次） | 63 ms | 74 ms |

配置摘要确认的钱包主组件为 MainAbility（40 个组件），浏览器主组件为 MainAbility（12 个组件），包名分别为 `com.huawei.hmos.wallet` 与 `com.huawei.hmos.browser`。两样本都能按页读取资源表与 module.json；资源 `scopeComplete: false` 如实反映复杂值/格式限制，不宣称资源完整恢复。

证据：[钱包](../../../benchmarks/baselines/2026-11-03-m5-wallet.json)、[浏览器](../../../benchmarks/baselines/2026-11-03-m5-browser.json)。

### 性能结论的限制与处理决定

热缓存三类操作的本次 p95 均满足规划中 300 ms 的工程目标；这只是两个代表查询，不代表所有文件/查询。源码冷打开仍在秒级，大应用初次准备仍需数分钟，列入后续性能工作。

不能据旧 0.1.0 数据给出严格的“新增功能耗时/RSS 不超过 20%”结论：旧准备计时来自复用的已完成工程，缺少同期进程内存；部分旧报告还包含全量源码导出。本次是新项目、Release 原生程序，目录 ready 在初始化事实恢复与真实上下文发布之后，不能与旧的仅目录读出时间等同。没有补跑一套旧版本伪造同条件基线。

本次父进程峰值 RSS 钱包约 2.47 GiB、浏览器约 2.49 GiB；该进程连续执行准备和两次打开，并保留测量结果，不能将它直接当作单窗口稳定占用，也不能声称已经解决大应用内存问题。原生子进程峰值分别约 159/245 MiB。决定：保留原始计时/RSS 证据，作为预览版已知成本；单窗口工作集与准备延迟的优化放到下一阶段，不以删除证据降低占用。

## 4. 受控验收覆盖与发布门

| 特征组 | 本次使用的已有证据/检查 |
|---|---|
| 普通/非零条件、位运算、副作用顺序 | V02-19 release/debug 编译对、执行反例及 Raw/SIR 固定检查 |
| 模块导入导出/别名/外部或循环引用 | 源码、恢复、索引及导航的固定语料/契约；未知外部关系明确降级 |
| 类、构造、继承、super | V02-19 默认派生构造转发；source/printer 与真实小 HAP 结构/导航 |
| 闭包、参数、this、同名作用域 | V02-19 可变闭包及既有作用域、接收者和批注冲突检查 |
| 单/嵌套异常 | 固定 try-catch Raw/SIR 与恢复反例；复杂多 handler 的未支持结果保留 |
| async/生成器 | 既有支持形态及不支持诊断；不计作全面支持 |
| 跨文件同名方法/候选调用 | M3 导航、候选/未知边界、真实小 HAP 与 MCP 关系查询 |
| Unicode、长字符串、原始字面量 | 原包/资源/打印与导航测试；成品中文重命名、撤销不改原包 |
| 多组件/权限/profile/缺失配置 | 包内容服务测试、HTTP 调查和两个真实样本摘要 |
| 嵌套包/重复文件名 | M2 容器身份、分页、越界和原包移除后读取测试 |
| 多语言/图片/资源 ID/未知格式 | 官方 restool V1/V2 固定输出、媒体预览、引用和未知值降级 |
| 引用分页/取消/重命名/重启 | MCP 双连接与持久任务、工作台、应用服务生命周期和成品调查 |

此表表示验收特征有对应证据，不表示每项都有完整编译器重新构建后的原始 VM 闭环。三项编译器相关跳过继续公开。

G1–G7 在上述已实现范围内由 M1–M4 与本次抽样支撑；G8 的本机分发部分执行，**独立设备、公证及两大型样本全量源码输出对照未执行**。因此发布为 0.2.0 预览版，而不标记原规划的全部独立分发验收完成。后续不自动扩展恢复、资源格式、定位精度或平台声明。

## 5. 冻结、分发与复现

```sh
pnpm check:release-version
pnpm build
pnpm test
pnpm native:configure && pnpm native:build && pnpm native:test
pnpm check:locks && pnpm check:boundaries
pnpm check:bytecode-semantics && pnpm check:abckit-generated
pnpm check:raw-fixtures && pnpm check:sir-fixtures && pnpm check:corpus
pnpm release:mac
node scripts/validate-packaged-mcp.mjs --report /path/to/mcp-proof.json
node scripts/validate-packaged-desktop.mjs --input /path/to/small-controlled.hap --report /path/to/desktop-proof.json
```

`pnpm release:mac` 构建成品并生成 `packages/desktop/out/releases/ArkReverse-0.2.0-macos-arm64.zip`、同名 `.sha256` 和 `.json`。分发脚本先验证版本/签名，再创建 ZIP、检查 ZIP、解压重验签名和包内 MCP 自检，成功后才替换压缩包。复制应用使用 macOS ditto 保留框架链接和扩展属性，避免 Node 普通复制丢失 shell launcher 的签名；暂存副本也先验签。清单记录源码提交及是否存在未提交变更，不伪装为可复现签名。

本轮新建的两个真实样本测试工程在保存小型 JSON 证据后清除；用户原项目、旧缓存和原始 HAP 保留。ZIP、应用、截图和完整源码产物不提交 Git。Git 标签保存在本地，不将本轮操作自动扩大为远程发行或 GitHub Release。
