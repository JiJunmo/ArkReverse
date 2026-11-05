# ArkReverse

文档入口：[文档导航](docs/README.md) · [0.2.3 优化规划](ROADMAP-0.2.3.zh-CN.md)。历史阶段记录已归入 `docs/history/`，发布说明位于 `docs/releases/`。

当前代码与本地应用版本：**0.2.3 最终版（macOS arm64 预览版，2026-11-05）**，Git 标签 `v0.2.3`。本轮恢复有证据的回调归属、变量捕获和公开类名别名，并将单处理器普通异常区合并展示；最终版统一可读源码 AST 管线，修复文本替换的语义风险并消除优化循环中的重复解析。范围与保留项见 [0.2.3 发布说明](docs/releases/RELEASE-0.2.3.zh-CN.md)、[AST 整改记录](docs/history/0.2.3/READABLE-AST-REFACTOR.zh-CN.md)、[交付记录](docs/history/0.2.3/DELIVERY.zh-CN.md)和 [支持矩阵](SUPPORT-MATRIX.zh-CN.md)。项目管理见 [使用说明](PROJECT-MANAGEMENT.zh-CN.md)。

[0.2.0 规划](docs/history/0.2.0/ROADMAP-0.2.0.zh-CN.md)的 M1–M4 已实现，M5 按本机预览分发范围收口。验收、性能、跳过与未执行的独立设备检查见 [M5 记录](docs/history/0.2.0/M5-DELIVERY.zh-CN.md)，开发状态与遗留工作见 [DEVELOPMENT.md](DEVELOPMENT.md)。

M4 的 V02-19 已单独完成：补齐命名词法环境、父类全实参转发、共享条件结果及位运算；同一小型真实样本新增 30 个函数体，128/160 → 158/160，不外推为通用支持率。验证与边界见 [V02-19 记录](docs/history/0.2.0/V02-19-DELIVERY.zh-CN.md)。其余 V02-20 至 V02-24 的 MCP、项目和任务生命周期闭环也已完成。

正在开发的鸿蒙应用静态分析与反编译工具。当前开发与发布验证范围为 macOS arm64。

设计采用 C++ 原生分析进程、TypeScript 应用服务与 CLI、独立 stdio/HTTP MCP，以及 Electron 桌面工作台（当前渲染层为原生 JavaScript/CSS）。优先验证动态 ArkTS/JavaScript ABC；ArkUI 高级语法和静态 ArkTS 仍待扩展。

## 当前默认流程

新项目使用轻量基线与按需反编译：导入原包/ABC，建立源码文件、类、函数目录和紧凑引用索引；打开文件时生成 JS，原始指令和控制流按函数读取。默认不落盘保存全应用 Raw/CFG/SIR/AST。批量导出逐文件写出结果并释放工作集，每个线程完成 256 个单元后回收。

桌面顶部“打开 HAP / APP”默认在原包旁创建 `.arkr` 项目；按内容识别已有项目，有可用结果时直接重开。同路径更新或同名不同内容会选择新项目，旧结果不会被覆盖。新自动项目首次关闭、切换或退出时选择保留、移到废纸篓或取消。“文件 → 项目管理…”可找回旧默认目录项目、查看位置/占用及删除，不受最近菜单条数限制。详见 [项目管理说明](PROJECT-MANAGEMENT.zh-CN.md)。

“反编译源码”展示类、方法与可读函数，“底层实现”展示同一生成结果中的辅助代码。未支持函数保留具体原因；不会猜测变量名。项目选择框右侧可将整个项目移到废纸篓；“文件 → 清理项目产物…”提供历史结果/无引用对象的预览与执行。

桌面、CLI、MCP 和流式导出统一使用 SourceViewService，默认输出可读 JS；CLI 的 `--source-mode low-level-js`、MCP 的 `mode: "low-level-js"` 可选择底层实现。两种模式具有独立缓存身份和位置。源码统计区分未生成、生成中、已生成、未支持、失败、无函数体；全局诊断不会把尚未读取的文件算作无错误。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm cli -- --version
pnpm cli -- project create /path/to/MyApp.arkr
pnpm cli -- import /path/to/application.hap --project /path/to/MyApp.arkr
pnpm cli -- files --project /path/to/MyApp.arkr --json
pnpm cli -- source '<source-unit-key>' --project /path/to/MyApp.arkr
pnpm cli -- source '<source-unit-key>' --project /path/to/MyApp.arkr --source-mode low-level-js
pnpm mcp -- --stdio --project-root /path/to/projects --access read-only
```

M4 已提供 33 个 MCP 工具，以及可独立于 GUI 运行的本地 stdio / 可信多人共享 HTTP 服务。包内命令为 `ArkReverse.app/Contents/MacOS/arkreverse-mcp`，支持 `--self-check`；桌面菜单“AI / MCP 设置…”可复制配置和启动命令。共享服务使用 `--http --listen HOST:PORT --data-dir PATH --access manage`。完整使用、任务/清理语义和范围见 [M4 交付记录](docs/history/0.2.0/M4-DELIVERY.zh-CN.md)。当前仍只交付 macOS arm64。

支持的动态 ABC 精确纪元为 `12.0.6.0`、`13.0.1.0`、`24.0.0.0`，分别使用独立 profile/buildId；共享锁定 ISA 来源不等于全部指令语义都已支持。未知纪元拒绝自动回退。

## 历史全量分析能力与兼容说明

下面的全量产物统计与来源映射说明描述旧式物化流水线，保留供兼容和诊断使用，不代表新项目默认会预生成全部源码。

当前已完成工程基线、OpenHarmony 7.0 Release 依赖锁定和 macOS arm64 AbcKit 验证。包检查纵向功能也已可用：能够安全读取 HAP/APP/HSP/ZIP 或目录，发现嵌套包、ABC、模块配置和原生库，并输出稳定 JSON 清单。Raw 分片与全应用原始控制流快照已经接通；HwWallet 的 2 个 ABC、155,703 个函数和 7,291,096 条指令全部得到唯一代码块归属。`modules.abc` 的 155,311 个函数现已按 9,364 个原模块路径输出为源码工程，其中 144,301 个函数生成实际函数体，其余函数保留占位和具体原因，流水线失败为 0。每个函数都有正式结果记录，573 万个已表达操作保留到原始指令和 PC 的来源关系；SQLite 与工作台本地接口均支持双向查询。AbcKit 图保留为补充分析层。Linux 适配已移出当前阶段。

## macOS 图形工作台

M3 新增源码内定义/引用导航、候选选择、F2 重命名与分析批注、文件标签和浏览历史、文件内查找/快速打开/符号/行号，以及三层搜索。底层实现支持按需源码与原始指令双向定位；可读源码只承诺函数级来源。字符串、注释和未知局部变量不会通过同名猜测跳转。操作方式和范围见 [M3 交付记录](docs/history/0.2.0/M3-DELIVERY.zh-CN.md)。

M2 新增侧栏“原包文件”“应用信息与组件”“资源表与引用”：从项目保存的原包浏览配置、资源文本、常用图片和本地库；查看权限、组件/profile 页面入口并跳到已匹配源码；按名称/ID/类型/语言/深色/密度等筛选资源。原包移走后仍可使用，不用全量生成源码。支持已验证的 Restool V1/V2 标量值；复杂值、未知格式和超限内容明确说明，详见 [资源说明](docs/history/0.2.0/M2-RESOURCES.zh-CN.md)。这些能力已通过 M4 接入 MCP，见 [M4 交付记录](docs/history/0.2.0/M4-DELIVERY.zh-CN.md)。

首版 Electron 桌面工作台既可以直接读取 `artifacts/analyses` 下的旧式分析结果，也可以打开正式 `.arkr`
项目。它按源码目录、文件、类和方法组织逆向结果，并提供项目级实体/字符串搜索、函数详情、入向/出向引用、
引用可信度筛选、函数与全局诊断、流水线/代码分析历史、整文件反编译结果、底层实现、原始字节码、控制流图、中间表示、详情、复制和下载。
正式项目的实体详情还可保存用户确认的显示名称和分析批注，并支持清除与撤销。显示名称按实体身份同步到搜索、引用、目录树和可读源码，原始名称始终可见；字符串常量、底层实现和原始分析产物不会被改写。
函数详情还提供有界局部调用图，可按调用方向、1–3 层深度和可信度筛选，并保留循环、重复调用次数和未解析调用。控制流图支持循环、不可达区和顺序区的逐区折叠，完整基本块和边始终保留在文本证据中。
使用 `--project` 时还可以在“任务”面板输入 ABC/HAP/APP/HSP/ZIP 的本地绝对路径，运行轻量导入、目录建立和索引任务，并执行取消、继续或失败后重试。顶部“打开 HAP / APP”负责为新应用选择独立项目；任务面板的直接导入则作用于当前工作区。
界面支持深色与浅色模式。源码工程树按分析单元构建和缓存，函数体与图数据按需读取，不会一次送入浏览器。

默认“反编译源码”视图按恢复出的类名、方法名和函数名生成可读结构，隐藏运行时调用约定参数，并把同一文件内
按内部编号创建函数的语句还原为直接函数引用。字符串常量保持字节码中的原值。“底层实现”视图保留生成器输出的
完整运行辅助调用和实体关系，便于核对可读结果，不会丢失底层证据。

“底层实现”和“字节码”支持精确双向定位：点击生成源码可查看一个或多个 PC 区间并跳到对应指令；点击指令可
反查生成范围。多对多结果可逐项切换，并显示精确指令、代码区域、整个函数或未知四种映射精度。默认可读源码
经过结构重排，目前不会伪造逐字符位置；界面会明确引导到保持原始偏移的“底层实现”。

```bash
pnpm install
pnpm build
pnpm desktop:dev -- --project /path/to/app.arkr
```

桌面版提供 macOS 原生的新建/打开项目、应用文件选择、导出目录选择、最近项目菜单和窗口生命周期管理。
页面没有 Node 或任意文件系统权限；本地 HTTP 服务运行在独立 Utility Process，并随应用退出而关闭。开发阶段也可继续运行网页入口：

生成本机 arm64 工程包：

```bash
pnpm desktop:package:mac
open packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app
```

生成带校验和及版本清单的预览分发 ZIP：`pnpm release:mac`。输出位于 `packages/desktop/out/releases/`；分发脚本会解压重验签名和 MCP 自检。

该 `.app` 携带 Electron、应用模块、版本配置、原生解析器、脚本和动态库。打包按运行时依赖递归收集内部模块；服务先配置资源目录，再加载分析模块，并在启动时校验版本配置。
当前产物使用临时签名，已在开发机验证启动及真实 HAP 的目录/源码浏览；Developer ID 签名、公证、DMG 与干净机器安装验证仍属于发行阶段。

```bash
pnpm ui -- --project /path/to/app.arkr
```

启动后会在 macOS 默认浏览器打开 `http://127.0.0.1:4310/`。全局搜索与 Xref 需要用 `--project`
打开已经完成 `index` 阶段的 `.arkr` 项目。也可以继续只浏览旧式分析目录，或只启动服务：

```bash
pnpm ui -- --analyses-root /path/to/analyses --no-open
```

工作台既能读取一组同名前缀的单体结果，例如 `widgets-application.js` 与
`widgets-application-report.json`，也能直接读取 `modules-source/manifest.json` 描述的全量源码工程。
全量工程启动时只加载紧凑文件清单，点开文件后再读取该文件的类、方法、报告和源码；`modules-raw`、
`modules-cfg` 与 `modules-sir` 的函数证据也按需读取。如果同时存在同名前缀的单体结果和源码工程，优先使用源码工程。
缺少路径证据的函数会明确归入 `_unassigned`。搜索结果可打开实体详情与引用，并可从已生成源码的函数跳回
源码树中的精确函数。“诊断与历史”默认只显示当前完整 Raw 快照和当前完整代码分析批次，可按级别、阶段和文字
筛选，也可以显式查看旧批次；带函数身份的诊断可直接跳回源码。项目服务和工作台已经可以导入应用，并持久执行、恢复和取消分析。顶部“导出”入口会先预估文件数和空间，再原子生成并校验 `source`、`mixed` 或 `analysis` 项目快照。网页入口使用本地绝对路径且不上传原包；Electron 桌面入口已经接入 macOS 系统文件选择器、项目创建/打开、独立分析服务和可独立运行的 `.app` 工程包。正式签名、公证和安装包发布仍属于发行阶段。

本地开发：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm cli -- hello
pnpm cli -- project create /path/to/MyApp.arkr --name MyApp
pnpm cli -- import /path/to/application.hap --project /path/to/MyApp.arkr
pnpm cli -- analyze-debug /path/to/application.hap --project /path/to/DebugApp.arkr --storage-mode debug
pnpm cli -- analyze --project /path/to/MyApp.arkr --all
pnpm cli -- status --project /path/to/MyApp.arkr --format json
pnpm cli -- resume --project /path/to/MyApp.arkr
pnpm cli -- storage --project /path/to/MyApp.arkr
pnpm cli -- clean --project /path/to/MyApp.arkr --storage-mode standard
pnpm cli -- clean --project /path/to/MyApp.arkr --storage-mode standard --execute
pnpm cli -- export --project /path/to/MyApp.arkr --out /path/to/export --format mixed
pnpm cli -- verify /path/to/export
pnpm cli -- inspect /path/to/application.hap
pnpm cli -- profiles --format json
pnpm cli -- doctor /path/to/modules.abc --format json
pnpm cli -- inspect /path/to/application.app --format json
pnpm cli -- inspect /path/to/application.hap --abc
pnpm cli -- abc list /path/to/modules.abc
pnpm cli -- abc /path/to/modules.abc --format json
pnpm cli -- abc raw /path/to/modules.abc
pnpm cli -- abc raw /path/to/modules.abc --format json
pnpm cli -- abc snapshot /path/to/modules.abc --format json
pnpm cli -- abc graph-snapshot /path/to/modules.abc --format json
pnpm cli -- abc sir /path/to/modules.abc --format json
pnpm cli -- abc analysis /path/to/modules.abc --format json
pnpm cli -- abc schedule /path/to/modules.abc --format json
pnpm cli -- abc structure /path/to/modules.abc --format json
pnpm cli -- abc ast /path/to/modules.abc --format json
pnpm cli -- abc source /path/to/modules.abc
pnpm cli -- abc source /path/to/modules.abc --format json
pnpm cli -- abc javascript /path/to/modules.abc
pnpm cli -- abc javascript /path/to/modules.abc --format json
pnpm native:hello
```

旧式调试流水线使用 `standard` 保留模式并预留 5 GiB 空闲空间。研发复现问题时使用
`--storage-mode debug` 完整保留 Raw/CFG/SIR 和诊断产物；只看源码和索引时可使用 `source`。
还可通过 `--min-free-gib` 和 `--max-project-gib` 设置磁盘保护。`clean` 默认只预览，必须显式传入
`--execute` 才会删除；正式中间层只有在源码与索引全部成功后才允许清理。

完成 `index` 阶段后，可以直接查询项目索引；这些命令不会重新扫描全量 Raw/CFG/SIR JSON：

```bash
pnpm cli -- search MainAbility --project /path/to/app.arkr --mode fulltext --format json
pnpm cli -- function onCreate --project /path/to/app.arkr --format json
pnpm cli -- xref <entity-key> --project /path/to/app.arkr --direction incoming --format json
```

同名函数不会自动猜选，命令会返回候选实体键。`search`/`xref` 的 `nextCursor` 绑定查询参数和索引快照；索引变化后旧游标会明确返回 `STALE_CURSOR`。

大型 ABC 使用 manifest 和函数分桶，避免构造数 GiB 的单体 JSON。正式项目主流程只生成后续恢复实际使用的 Raw；
AbcKit Graph 保留为单独的后端诊断工具，不再阻塞源码恢复：

```bash
pnpm abc:analyze:shards -- /path/to/modules.abc \
  --raw-output artifacts/analyses/example/raw \
  --graph-output artifacts/analyses/example/graph
```

上述命令用于同时复验 Raw 与诊断 Graph，不是桌面项目的默认路径。每个函数记录都由正式 manifest
记录分桶路径、偏移、字节数和 SHA-256，Node 层完成结构校验后才提交 manifest。

已有 Raw 与 CFG 分片时，可逐函数生成并复验自有 SIR：

```bash
pnpm abc:sir:shards -- /path/to/raw-shards /path/to/cfg-shards /path/to/sir-output --resume --concurrency 16
pnpm abc:sir:opaque -- /path/to/sir-output /path/to/opaque-report.json
```

SIR 函数记录独立压缩后写入少量 `.pack` 分桶；调用方按 manifest 中的偏移随机读取，不需要展开为逐函数
JSON。`--resume` 会把已完成函数记入 `progress.ndjson`，进程中断后从下一函数继续；全部完成并提交正式
manifest 后进度文件自动删除。生成恢复上下文后，可以把大型 ABC 按原模块目录输出成独立源码文件，避免
构造一个无法打开的单体 `application.js`：

```bash
pnpm abc:recover:context -- /path/to/raw-shards/manifest.json \
  --sir-manifest /path/to/sir-output/manifest.json \
  --module-bindings /path/to/module-bindings.json \
  --output /path/to/recovery-context.json

pnpm abc:javascript:project -- /path/to/sir-output/manifest.json \
  --raw-manifest /path/to/raw-shards/manifest.json \
  --context /path/to/recovery-context.json \
  --output /path/to/source-project --resume --concurrency 2
```

源码工程包含 `manifest.json`、`source/` 原目录树和 `reports/` 逐文件报告。每个已枚举函数都会出现在
对应文件报告中；当前不能可靠还原的函数会生成明确的占位体并记录原因。新版报告内含按文件裁剪的导航元数据。
已有旧工程可以一次性生成按文件读取的导航分片，无需重新反编译：

```bash
pnpm abc:javascript:navigation -- /path/to/source-project \
  --context /path/to/recovery-context.json --resume
```

复现 macOS arm64 AbcKit 基线：

```bash
pnpm toolchain:sync
pnpm toolchain:prepare
pnpm toolchain:build:abckit
pnpm toolchain:export:abckit
pnpm toolchain:test:abckit
```

工具链准备完成后，可复现本项目的真实 ABC 纵向样本：

```bash
pnpm fixture:build:p1
pnpm native:configure
pnpm native:build
pnpm cli -- abc list artifacts/fixtures/p1/basic-control-flow.abc
pnpm cli -- abc raw artifacts/fixtures/p1/basic-control-flow.abc
pnpm cli -- abc raw artifacts/fixtures/p1/try-catch.abc
```

包检查负责路径穿越、符号链接逃逸、ZIP 炸弹和体积上限的拦截；ABC 清单给出 ABC 版本与模块描述；原始字节读取由 `native` 侧独立进程完成，AbcKit 作为补充图分析层。
