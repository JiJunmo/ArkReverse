# ArkReverse 0.2.0（macOS arm64 预览版）

日期：2026-11-04。本版集中补齐应用调查工作流、原包配置资源、无头 MCP 和项目生命周期，仍不承诺恢复全部函数或得到可直接重新编译的原始工程。

## 安装与启动

分发文件：`ArkReverse-0.2.0-macos-arm64.zip`，附同名 `.sha256` 校验文件和 `.json` 版本清单。ZIP 内包含 `ArkReverse.app`、本说明、支持矩阵、MCP 说明与 Electron 许可证文件。开发产物位于 `packages/desktop/out/releases/`。

```sh
shasum -a 256 -c ArkReverse-0.2.0-macos-arm64.sha256
```

解压后将 `ArkReverse.app` 拖到“应用程序”，启动后点击左上方“打开 HAP / APP”，选择输入。应用会建立独立 `.arkr` 项目；导入后先提供目录和索引，打开文件时才生成源码。macOS 首次询问文稿目录访问权限时需要允许读取所选输入。本版使用临时签名，未做 Developer ID 公证；首次打开若受到系统拦截，可通过 Finder 右键“打开”确认。

已分析项目可从“最近项目”或“打开项目”重新进入。项目旁的废纸篓按钮移动整个项目；侧栏“清理产物”先预览历史结果或无引用对象，再执行计划。

## 主要变化

- 统一桌面、CLI、MCP 与导出的可读源码，准确区分未生成、未支持与失败；保留原始 Panda 指令供核对。
- 增加原包目录、module.json、应用组件/权限/入口、资源限定条件和配置引用，支持已验证的 Restool V1/V2 标量值。
- 增加定义/引用跳转、F2 重命名、批注与撤销、文件标签、返回历史、文件内查找、快速打开和三层搜索。
- 补齐命名词法环境、父类全实参转发、共享比较结果和位运算恢复；没有加入钱包/浏览器特例，不猜变量名。
- MCP 扩展为 33 个工具；提供本地 stdio 和可信多人共享 HTTP，上传、后台分析、资源调查和导出下载形成闭环。
- 输入按内容隔离；增加持久任务历史、保存输入重试、全局调度、真实取消和安全清理。

## 快捷操作

| 操作 | 快捷键 |
|---|---|
| 打开 HAP / APP | ⌘I |
| 快速打开源码文件 | ⌘P |
| 文件符号 | ⌘⇧O |
| 文件内查找 | ⌘F |
| 定义 / 引用 | F12 / ⇧F12 |
| 重命名 | F2 |
| 返回 / 前进 | Ctrl+- / Ctrl+Shift+- |
| AI / MCP 设置 | ⌘, |

跳转需要可验证实体；未知局部变量、普通字符串和动态成员不会通过同名猜测定位。

## 无头 MCP

MCP 使用成品内的完整运行时，无需打开 GUI、安装系统 Node 或保留源码仓库：

```sh
"/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp" --self-check
```

本地 MCP 客户端配置：

```json
{
  "mcpServers": {
    "arkreverse": {
      "command": "/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp",
      "args": ["--stdio", "--project-root", "/absolute/path/to/projects", "--access", "read-only"]
    }
  }
}
```

同一 macOS arm64 主机上的共享服务：

```sh
"/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp" \
  --http --listen 0.0.0.0:7789 \
  --data-dir "$HOME/Documents/ArkReverse MCP" \
  --project-root "$HOME/Documents/ArkReverse Projects" \
  --access manage
```

地址为 `http://服务器地址:7789/mcp`。`read-only` 用于调查；`analysis-write` 增加导入、重试和批注；`manage` 增加导出、清理和废纸篓管理。该服务面向可信共享环境，没有用户隔离；Linux 尚未交付。桌面持有写锁时，独立 MCP 可只读调查同一项目，写入需要先释放桌面项目锁。

上传、工具列表、异步任务、资源 URI、下载和清理命令见随包 `M4-DELIVERY.zh-CN.md`。

## 本版验证与边界

钱包和浏览器各做一次新项目导入、代表源码/Panda/引用及配置资源抽样；小型真实 HAP 验证桌面交互与跨入口一致性；成品无头运行验证包含 stdio、HTTP、上传、分析和导出。未重复两个大型应用的全量源码导出。

完整支持范围见随包 `SUPPORT-MATRIX.zh-CN.md`。复杂异常、部分异步/生成器形态、动态调用与未知资源仍有限制。大型应用首次准备仍可能需要数分钟；源码冷打开和进程内存尚有优化空间。热缓存目标与实测数据见仓库 `M5-DELIVERY.zh-CN.md`，不能据此声称全应用的函数均可恢复。

本版为同开发机隔离验收后的预览版；独立设备安装、正式签名/公证和其他平台未验证。源码与版本冻结使用 Git 标签 `v0.2.0`，不包含真实应用包和大型逆向产物。
