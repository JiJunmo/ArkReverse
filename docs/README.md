# 当前文档

日常开发只需以下入口：

1. [架构与代码导览](ARCHITECTURE.zh-CN.md)：根据当前源码重新梳理的系统组成、执行链、职责、存储和维护边界。
2. [开发入口](../DEVELOPMENT.md)：构建、启动、按范围测试和打包。
3. [测试约定](TESTING.zh-CN.md)：维护哪些测试、如何选择、哪些验收已经退出。
4. [可读 JS 还原层收敛路线图](JS-RECOVERY-CONVERGENCE.zh-CN.md)：sir/recover/printer/source 接缝问题的分阶段收敛约束与验收门禁。

使用入口：[README](../README.md)、[支持范围](../SUPPORT-MATRIX.zh-CN.md)、[项目管理](../PROJECT-MANAGEMENT.zh-CN.md)。

安全分析插件设计：[HAP 多 Agent 安全分析插件](SECURITY-AGENT-DESIGN.zh-CN.md)。该文保留设计背景；实际支持范围和操作入口以[使用说明](../packages/security-agent/README.zh-CN.md)为准；面向大型商业包的收敛与性能优化方案见 [安全分析 Agent 收敛与性能优化设计](SECURITY-AGENT-CONVERGENCE-DESIGN.zh-CN.md)。

API 资产插件的使用、实现和覆盖范围见 [ArkReverse API 资产插件方案](API-ASSETS-PLUGIN.zh-CN.md)。

此前的设计、路标、阶段完成声明、验收账本和基线统一进入 [历史归档](../archive/README.md)，不作为当前状态依据，不需要默认读取。新的架构理解直接更新主干文档，避免再次形成多套互相覆盖的说明。

## 安全分析插件使用

用户操作与验证步骤见 [安全分析 Agent 使用说明](../packages/security-agent/README.zh-CN.md)。
