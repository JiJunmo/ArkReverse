# ArkReverse 0.3.1 · macOS

适用于 Apple 芯片 Mac，要求 macOS 13 或更新版本。解压 ZIP 后，将 `ArkReverse.app` 拖到「应用程序」。App 内置分析运行时。此包使用临时签名，未经过 Apple 公证。

## 本地 MCP

从桌面菜单「AI / MCP 设置…」复制客户端配置，或在 Agent 中设置以下配置。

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

- 默认只读。用 `arkreverse_project_open` 的 `projectPath` 传入已有 `.arkr` 项目的绝对路径。首次启动时项目列表为空，打开后的项目会出现在列表中。
- 如需导入，加入 `--access analysis-write`，并在导入请求中分别传入输入文件和新建 `.arkr` 的绝对路径。
- 旧配置仍可用。需要限制可访问目录或启用 `manage` 时，保留 `--project-root`。macOS 的文件访问权限仍适用。
- 共享 HTTP 继续使用 `--data-dir`，供多个可信客户端共享项目和任务。
