# ArkReverse D6–D7 大型应用导入修复包

2026-11-13。应用版本 **0.3.1**，构建标签 **recovery-d67-fix1**。用于替换此前 `recovery-d67` 验收包。

修复大型应用在建立索引时错误报出“读取函数超时”的问题：旧目录兼容刷新曾在每个模块里重复建立全应用函数查找表。现在整份目录只建立一次，并由各模块共用。此处修复不改变指令含义、控制流或 JS 伪代码整理规则。

解压后直接运行 `ArkReverse.app`，通过“文件 → 导入并分析应用或 ABC…”打开原 HAP；分析项目仍位于 HAP 旁的 `.arkr` 目录。可保留已经分析好的项目与用户批注，无需安装 Node 或从源码启动服务。

本包保留 macOS arm64 支持、内置分析运行时，以及自用 stdio/共享 HTTP MCP。自用启动器为 `ArkReverse.app/Contents/MacOS/arkreverse-mcp --stdio`，无需固定 `--project-root`；默认只读，新建分析可加 `--access analysis-write`。

这是本地验收快照，ad-hoc 签名、未作 Apple 公证，未建立新 Git 标签。完整问题记录见代码仓 `docs/history/readable/CATALOG-REFRESH-TIMEOUT-FIX.zh-CN.md`。
