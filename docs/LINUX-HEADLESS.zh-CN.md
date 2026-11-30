# Linux 无头运行与部署

运行包提供 Linux x86_64（`x64`）和 AArch64（`arm64`）两个构建。运行环境为 glibc 系统，构建基线为 Debian 12。包内包含 Node、原生 Raw 读取器和分析依赖。CLI 支持导入、索引、Panda 指令查询、按需生成 JS 伪代码及导出。当前 Linux 构建范围为 CLI 与 MCP。AbcKit Graph 和依赖外部鸿蒙工具链的调试流程需单独准备。

运行依赖系统的 glibc、`libstdc++.so.6`、`libgcc_s.so.1` 和 `libatomic.so.1`。精简 Debian 系统可安装 `libstdc++6` 和 `libatomic1`，后者由 Raw 读取器使用。

## 导入与查询

按 `uname -m` 选择归档，解压后可以从其他工作目录调用启动器。

```sh
./arkreverse import /absolute/path/entry.hap --project /absolute/path/entry.arkr
./arkreverse files --project /absolute/path/entry.arkr --format json
./arkreverse source '<source-unit-key>' --project /absolute/path/entry.arkr
./arkreverse doctor /absolute/path/modules.abc --format json
```

`doctor` 检查当前宿主提供的 Raw 后端和指定 ABC 的版本匹配。

## 本机 Agent

在 MCP 客户端中添加以下配置，路径换成实际解压位置。

```json
{
  "mcpServers": {
    "arkreverse": {
      "command": "/opt/arkreverse/arkreverse-mcp",
      "args": ["--stdio"]
    }
  }
}
```

本机模式默认只读，打开项目时传入项目的绝对路径。需要发起分析时，增加 `--access analysis-write`。`--project-root` 用于可选的目录范围限制。

## 共享服务

```sh
/opt/arkreverse/arkreverse-mcp --http --listen 127.0.0.1:7789 \
  --data-dir /var/lib/arkreverse --access analysis-write
```

MCP 地址为 `http://127.0.0.1:7789/mcp`。服务账户应能写入数据目录，同一数据目录供一个实例使用。需要跨机器连接时可使用 SSH 转发，或由带访问控制的反向代理统一暴露 MCP、上传和下载端点。共享模式面向可信团队，所有客户端共用项目和任务权限。

## 从源码构建

在对应架构的 Linux 上安装 Clang、C/C++ 系统工具链、CMake 3.24 或更新版本、Ruby、curl 和 tar。安装官方 Node 24 LTS 发行版及仓库锁定的 pnpm。打包会复制当前 Node 可执行文件和发行版根目录的 `LICENSE`，可用 `ARKR_LINUX_NODE_LICENSE` 指定许可证路径。

```sh
pnpm install --frozen-lockfile
pnpm -r --filter '@arkreverse/cli...' --filter '@arkreverse/mcp-server...' build
node scripts/prepare-linux-raw.mjs
CC=clang CXX=clang++ cmake --preset release
cmake --build --preset release
node scripts/package-linux.mjs
```

归档输出到 `artifacts/releases/`。两种架构通过同一个构建入口生成，CMake 选择对应的原生目标。

## GitHub 预览发布

推送 `v<当前代码版本>-linux-preview.<序号>` 标签后，GitHub Actions 在两个原生架构分别构建并验证解压包。两个作业通过后，发布作业将归档和 `SHA256SUMS-linux.txt` 上传到同一个 GitHub 预发布版本。
