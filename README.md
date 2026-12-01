# ArkReverse

鸿蒙应用静态分析与反编译工具。支持从 HAP、APP、HSP、ZIP 或 ABC 建立项目，浏览源码目录、JS 伪代码和 Panda 指令，查询引用、资源及配置。提供 macOS Apple Silicon 和 Windows x64 桌面端，以及 Linux x64、ARM64 的 CLI 和 MCP。

当前代码版本 **0.3.4**。反编译结果仍可能包含辅助调用、临时变量和状态机；已生成不等于完整还原原源码。当前支持范围见[支持矩阵](SUPPORT-MATRIX.zh-CN.md)。

## 从这里开始

- 理解当前代码：[架构与代码导览](docs/ARCHITECTURE.zh-CN.md)。这是当前实现的主干说明。
- 开发：[开发入口](DEVELOPMENT.md)、[测试约定](docs/TESTING.zh-CN.md)。
- Linux x64 / ARM64：[CLI、MCP 与服务端部署](docs/LINUX-HEADLESS.zh-CN.md)。
- 使用与管理项目：[项目管理](PROJECT-MANAGEMENT.zh-CN.md)。
- 查旧变更：[历史归档](archive/README.md)。日常开发不需要读取旧阶段记录。

## 桌面端

解压发行 ZIP 后，macOS 运行 `ArkReverse.app`，Windows 运行 `ArkReverse.exe`。选择“文件 → 导入并分析应用或 ABC…”，打开原 HAP；默认在输入文件旁建立同名 `.arkr` 项目目录。目录先开放，索引继续建立，打开文件时生成源码。

通过“文件 → 打开项目…”重新打开 `.arkr`。项目管理、保留/删除数据的边界见[项目管理](PROJECT-MANAGEMENT.zh-CN.md)。应用内置分析运行时，不要求使用者安装 Node 或开发工具链。

macOS arm64 发行包采用 ad-hoc 签名。可以把 App 放入 `/Applications`。

源码操作参考 [JADX 的默认快捷键](https://github.com/skylot/jadx/wiki/JADX-GUI-Key-bindings)：`D` 跳转定义、`X` 查找引用、`N` 重命名、`;` 添加批注、`Esc` 返回、`Alt+→` 前进、`Tab` 切换当前函数源码与字节码。支持双击或 Ctrl/Cmd+点击跳定义、鼠标侧键前进后退、中键关闭标签。单键操作仅在代码区焦点下生效；弹窗中 Esc 优先关闭弹窗。

`Ctrl/Cmd+N` 搜索文件，`Ctrl/Cmd+F` 文件内查找，`Ctrl/Cmd+Shift+F` 打开全应用文本搜索，`Ctrl/Cmd+W` 关闭源码标签。桌面端新建项目改为 `Ctrl/Cmd+Shift+N`，导入应用为 `Ctrl/Cmd+O`，打开已有项目为 `Ctrl/Cmd+Shift+O`。

## 从源码运行

开发环境：Node 24–26、pnpm 11.9.0。完整分析还需要原生后端及对应 profile；TypeScript 构建成功不代表原生后端已经准备好。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm desktop:dev
```

原生准备、按范围测试与打包命令见 [DEVELOPMENT.md](DEVELOPMENT.md)。

CLI 的常见流程：

```sh
pnpm cli import /absolute/path/entry.hap --project /absolute/path/entry.arkr
pnpm cli files --project /absolute/path/entry.arkr --format json
pnpm cli source '<source-unit-key>' --project /absolute/path/entry.arkr
pnpm cli reindex --project /absolute/path/entry.arkr
pnpm cli export --project /absolute/path/entry.arkr --out /absolute/path/export --stream
```

`source-unit-key` 从文件列表取得。`source` 支持 `--mode readable-js` 和 `--mode low-level-js`。CLI 是普通命令行，没有 TUI。

升级引用构建规则后，关闭占用项目的桌面会话，再用 `reindex` 重建已有轻量项目；原始输入从项目内容对象库读取，实体批注保留。详见[引用构建与覆盖边界](docs/XREF-PIPELINE.zh-CN.md)。

## MCP

本地 Agent 可以直接使用 App 内置启动器，无需固定分析目录：

```json
{
  "mcpServers": {
    "arkreverse": {
      "command": "/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp",
      "args": ["--stdio"]
    }
  }
}
```

默认只读。需要创建分析任务时，在 `args` 中增加 `"--access", "analysis-write"`。工具调用指定要打开的具体项目路径；`--project-root` 是可选的允许访问范围，不是必须固定的分析项目。管理权限有额外目录限制要求。

共享模式示例：

```sh
/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp \
  --http --listen 127.0.0.1:7789 \
  --data-dir /absolute/path/arkreverse-shared \
  --access analysis-write
```

客户端连接 `http://127.0.0.1:7789/mcp`。Linux 运行包与源码工作区的 `pnpm mcp` 支持相同选项。共享服务共用项目和任务，没有用户身份隔离与逐用户配额。

MCP 能力以 `packages/mcp-server/src/tools.ts`、`investigation-tools.ts` 和服务返回的 tools/list 为准，包含源码、指令、CFG、搜索、引用、资源、批注、导出和后台任务。具体内部关系见[架构文档](docs/ARCHITECTURE.zh-CN.md)。
