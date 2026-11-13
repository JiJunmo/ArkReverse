# ArkReverse 0.4.0 Linux x86_64 无头适配

状态为规划，基线为 macOS arm64 的 0.3.0 正式包。

## 1. 交付范围

| 环境 | 0.4.0 交付 | 验收条件 |
| --- | --- | --- |
| Linux x86_64 glibc | 独立命令行、MCP stdio、MCP Streamable HTTP，共用一份解压即用的发行包 | Ubuntu 22.04 x86_64 作为候选最低基线，Ubuntu 24.04 x86_64 做包级冒烟。最终以干净环境实测为准 |
| macOS arm64 | 继续发行桌面 App 和包内 MCP。修复本地 MCP 对固定项目根目录的依赖，同步更新菜单和使用说明 | 正式包的 MCP 在无目录参数时能打开按请求传入的项目，旧配置继续可用 |
| Linux 共享部署 | 单机单实例、可信团队共享项目和任务，提供 systemd 示例与部署说明 | 两个独立客户端可通过同一个服务完成上传、分析、查询和导出，重启后已提交项目可重新打开 |

CLI 沿用现有命令行和 JSON 输出。Linux GUI、TUI、Windows、Linux arm64、Alpine/musl、用户身份与项目隔离、用户配额均留待后续版本。反编译主流程以 0.3.0 为基线，只处理跨平台阻塞和能复现的缺陷。

## 2. 已核对的起点

- **macOS 的目录问题仍存在。** 用 0.3.0 正式包运行 `arkreverse-mcp --stdio`，MCP 握手成功，但对现有 `.arkr` 调用 `arkreverse_project_open` 返回 `PERMISSION_DENIED`，提示项目位于授权根目录之外。给同一个启动器加 `--project-root <项目父目录>` 后，同一请求成功。参数在命令行解析层是可选的，路径授权层遇到空目录列表则拒绝访问。桌面“AI / MCP 设置…”也总会生成这个参数。[启动参数](packages/mcp-server/src/main.ts) · [路径授权](packages/mcp-server/src/authorization.ts) · [桌面配置](packages/desktop/src/main/mcp-setup.ts)
- **已有 Linux 工具链准备脚本。** 源码和预构建依赖有锁定记录，现有 Linux 构建入口面向早期 AbcKit 容器实验。生产 Raw 目标的 CMake 分支和运行时 SDK 导出路径仍绑定 macOS arm64，仓库当前的 GitHub Actions 只有 macOS 作业。Linux 的重点是接通现有 Raw 读取器和发布链。[Linux 工具链脚本](scripts/run-linux-toolchain.mjs) · [原生目标](native/CMakeLists.txt) · [CI](.github/workflows/checks.yml)
- **共享 HTTP 已有实现。** 现有服务要求 `--data-dir`，支持 `/mcp`、上传、导出下载、任务和持久目录锁。CLI 导入及按需反编译的主路径只要求 Raw 后端，模块绑定可从 Raw 记录读取。macOS 诊断入口当前同时检查 Raw 和 AbcKit Graph，因此需要按发行包能力区分自检项。[HTTP 服务](packages/mcp-server/src/http-server.ts) · [轻量准备](packages/application/src/lightweight-project-preparation-service.ts) · [模块绑定](packages/application/src/lightweight-catalog-service.ts) · [macOS 自检](packages/desktop/src/headless/main.ts)

## 3. 架构与组件边界

```text
macOS App / 包内 MCP          Linux CLI / MCP stdio / MCP HTTP
         │                                  │
   Electron 启动器                  Linux 无头启动器
         └───────── 运行时定位与能力自检 ─────────┘
                            │
      现有 CLI / MCP 工具 → Application / HeadlessProjectSession
                            │
           项目目录 / SQLite 索引 / 按需 JS 伪代码与 Panda 指令
                            │
         ABC 版本配置与 Raw worker 协议 → 各平台原生 worker
```

| 组件 | 责任和边界 | 主要落点 |
| --- | --- | --- |
| 原生构建和 SDK | 用锁定的 OpenHarmony 源码编译 Linux ELF Raw worker 和必要依赖。保留现有请求、响应和指令解释。区分构建期依赖、包内库和发行系统库 | `native/CMakeLists.txt`、`CMakePresets.json`、`scripts/build-ark-runtime.mjs`、`scripts/export-raw-runtime-sdk.mjs`、`toolchains/` |
| ABC 配置与诊断 | 将 ABC 格式兼容性和宿主后端能力分开验证。同一格式复用字节码定义，分别记录 macOS 和 Linux 后端身份、实际可用能力和缺失原因 | `profiles/`、`packages/abckit/src/profiles.ts`、`packages/abckit/src/raw-random-access.ts` |
| 无头启动与发行 | 从启动器所在位置定位 Node、程序、profiles 和 Raw worker。配置完成后再加载业务模块。Linux 启动器可共用运行时定位逻辑，保持现有 macOS App 内入口 | `packages/desktop/src/shared/runtime-paths.ts`、`packages/desktop/src/headless/main.ts`，拟增 `scripts/package-release-linux.mjs` |
| CLI 与项目服务 | 复用导入、项目索引、源码与指令读取、导出、诊断。保留 `.arkr` 契约、命令参数和错误码，验证跨宿主只读使用及已有缓存的失效重建 | `packages/cli/src/main.ts`、`packages/application/`、`packages/indexer/` |
| MCP 和部署 | 复用工具与任务服务，明确 stdio 和 HTTP 的文件访问策略。HTTP 管理服务数据目录、任务和连接。macOS 菜单分别生成本地配置和共享启动命令 | `packages/mcp-server/src/`、`packages/desktop/src/main/mcp-setup.ts`、`packages/desktop/src/main/ipc-router.ts`，拟增部署说明及 systemd 示例 |

Linux 首发以 Raw 为必选能力。CLI 的 `disasm` 读 Panda 指令页，使用 Raw worker。完整 AbcKit Graph 和依赖外部 `ark_disasm` 的调试流水线按实测标注；需要缺失后端的命令应报出具体能力缺口。Raw 与 Graph 是两个能力，Linux 自检分别报告。既有 macOS 调试能力继续按原能力验收。

## 4. 同步修复 MCP 目录参数

把路径策略落在 MCP 公共服务层，由入口显式传入。空授权列表在本地 stdio 和 HTTP 上有不同含义，不能全局改成放行。

| 运行模式 | 路径和项目发现规则 |
| --- | --- |
| 本地 stdio，未配置任何授权根目录或托管目录 | 默认只读。客户端通过 `arkreverse_project_open` 提交有效 `.arkr` 的绝对路径，校验类型、规范路径、项目结构与操作系统权限。项目列表仅含该进程已打开的项目，首次启动为空。显式开启 `analysis-write` 后可逐请求传入导入文件和新项目路径，校验目标父目录、项目后缀和已存在目标冲突。根目录未配置时，清理、删除、任意目标导出等管理操作不授予开放路径权限 |
| 本地 stdio，显式配置授权根目录 | 继续支持 `--project-root`、`--allow-project-root` 和 `ARKREVERSE_MCP_PROJECT_ROOTS`。启用后仍按规范路径检查目录边界，保留根目录内发现行为。链接指向目录外时拒绝 |
| HTTP 共享服务 | 继续要求 `--data-dir`，客户端上传材料并用 `artifactId` 发起分析，再按 `projectId` 查询。默认路径范围限于服务数据目录。部署方需要接入外部既有项目时，可显式授予指定根目录。HTTP 入口从不启用本地 stdio 的显式路径模式 |

本地无根目录模式只授予工具所需的文件操作。读取入口仅接受有效项目，写入入口仅接受支持的输入格式和新建项目目标。项目内资源仍按项目边界处理，不能通过包内路径、符号链接或伪造项目元数据读取项目外文件。macOS 的文稿等目录权限仍由系统处理。

桌面设置改为默认生成本地配置，授权根目录放到可选限制项。共享配置单独输入服务数据目录，取消目前从本地项目根目录推导共享目录并将两者一起写入命令的行为。同步更新 IPC、菜单文案、配置示例及打包验收脚本。旧 Agent 配置直接保留使用，想切换为按请求打开时可以移除授权根目录参数和相应环境变量。

0.4.0 目标配置如下。Agent 打开项目时仍需在工具请求中传入该项目的绝对路径。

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

## 5. 里程碑与退出条件

| 阶段 | 实施顺序与交付 | 退出条件 | 预计 |
| --- | --- | --- | --- |
| **M0 · x64 CI 与基线** | 在私仓增加原生 x64 Linux 作业，先验证 runner 架构、TypeScript 构建和 `node:sqlite`。固定 Node 24 LTS 的补丁版本及分发包校验值。选定可再分发的小 HAP 和受控 ABC，记录同样输入在 macOS 上的导入、指令和伪代码基线。将无根目录的 MCP 失败纳入回归用例 | Linux CI 能生成可审阅的环境报告和构建日志。样本及其摘要明确。macOS 正式包的目录问题已有可重复回归步骤 | 1–2 人日 |
| **M1 · Linux 原生 Raw 和宿主配置** | 接通 Linux 的 Raw SDK 构建与 CMake 目标，复用已锁定的 OpenHarmony 源码和预构建依赖。优先构建 Raw 所需最小目标，记录 ELF loader、动态依赖和符号版本。增加 Linux 宿主能力和 profile 选择，缺后端时返回诊断 | Linux 上运行 `--api-check`、`--serve` 和正常读取。受控 ABC 的 profile 选择、函数及指令位置与 macOS 基线一致。预期不可读的输入返回结构化错误，无伪造后端能力 | 3–5 人日 |
| **M2 · MCP 路径策略与 macOS 设置** | 实现三种文件访问策略，拆分桌面本地和共享配置。更新 `authorization.test.ts`、`main.test.ts`、`http-shared.test.ts`、`mcp-setup.test.ts` 和包级验证 | 正式 App 启动器只传 `--stdio` 可打开指定项目。覆盖未打开列表、多个目录、只读限制、显式写入、旧参数和符号链接越界。HTTP 仍只能访问服务目录或显式授权根目录 | 1–2 人日 |
| **M3 · Linux 无头发行包** | 增加 Linux 启动器和打包脚本，随包交付 Node、生产依赖、profiles 和 Linux Raw worker，生成校验和与构建清单。接入 CLI 与 MCP 复用的自检。验证包内资源能从不同工作目录定位 | 在无 DevEco SDK、Node、Electron 或源码树的干净 x64 环境，解压后从任意工作目录通过自检、CLI 导入/列文件/源码/指令/导出和 stdio 查询。发行目录只读、路径含空格时也能启动 | 2–3 人日 |
| **M4 · 共享部署、跨平台回归和发布** | 完成 HTTP 边界、systemd 示例、服务重启和数据恢复验收。用 macOS 创建的旧项目在 Linux 查询，再用 Linux 项目回到 macOS 验证。发布说明同步写明支持系统、升级方式和 MCP 配置 | 两个客户端可共享项目和任务，重启后能恢复已提交项目并识别中断任务。通过干净 Linux 包测试和 macOS App 回归后统一升版，交付两平台成品和校验清单 | 2–3 人日 |

合计约 **9–15 人日**，以 M1 能在 x64 CI 上得到可复现的原生构建为估算前提。M2 可在 M0 后与 M1 并行。M1 若被上游构建工具或运行库兼容性卡住，应先缩小到 Raw 依赖闭环，并更新实际支持基线与工期。标准 GitHub 托管 runner 提供原生 x64 Ubuntu 标签，开发者本机可继续用 macOS 完成共用代码和 App 回归。CI 不依赖开发者添置 x64 主机。[GitHub 托管 runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

## 6. 发行与部署约定

Linux 拟交付 `ArkReverse-0.4.0-linux-x86_64.tar.gz`、`SHA256SUMS` 和构建清单。包内至少包括以下内容。

```text
ArkReverse-0.4.0-linux-x86_64/
  bin/arkreverse
  bin/arkreverse-mcp
  runtime/              Node、编译后的应用模块及生产依赖
  native/bin/           Linux Raw worker
  native/lib/           确认需要随包分发的动态库
  profiles/             注册表和版本配置
  deploy/               systemd 示例
  BUILD-MANIFEST.json
```

运行期依赖以实际包为准。发行清单记录 Node、锁定的 OpenHarmony 版本、编译器、原生后端摘要、外部库依赖和已测发行版。M3 在最低基线核对 `readelf` 所示依赖及 glibc/libstdc++ 符号要求，并用该系统实际启动。Node 自身的平台要求仅供依赖选型参考。[Node.js 24 平台要求](https://github.com/nodejs/node/blob/v24.x/BUILDING.md#platform-list)

计划中的本地启动方式如下，CLI 命令沿用现有参数。

```sh
./bin/arkreverse --self-check
./bin/arkreverse import ./example.hap --project ./example.arkr --format json
./bin/arkreverse files --project ./example.arkr
./bin/arkreverse source '<logical-path>' --project ./example.arkr
./bin/arkreverse disasm '<function-entity-key>' --project ./example.arkr
./bin/arkreverse-mcp --stdio
```

共享服务使用专用系统用户，安装目录只读，服务数据目录独立可写。该目录保存服务项目、上传、导出和任务记录，同一目录仅供一个服务实例写入。systemd 示例默认绑定环回地址，远端 Agent 可经 SSH 隧道接入，或经统一鉴权的 HTTPS 反向代理接入。代理的访问控制需同时覆盖 MCP、上传和下载端点。

```sh
/opt/arkreverse/bin/arkreverse-mcp --http --listen 127.0.0.1:7789 \
  --data-dir /var/lib/arkreverse --access manage
```

M4 验证 HTTP 的 Host 和 Origin 策略，先于上传或工具处理执行。配置明确允许的入口地址，带有非法 Origin 的请求返回 403。验收还覆盖上传大小、队列并发、同项目写锁，以及受控停止和进程异常退出。已提交项目可重开，中断任务按现有恢复语义标记并可重试。Linux 服务端管理操作使用服务数据目录内的安全清理或隔离区，涉及宿主废纸篓的能力单独核对并标明。首版部署不要求 Docker。[MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## 7. 回归与发布门槛

| 验证时机 | 用例 |
| --- | --- |
| 日常改动 | 跑改动模块的单测和受控小样本。平台相关改动走 x64 CI，权限策略改动覆盖两种传输和旧配置 |
| M1 / M3 阶段验收 | 用同一批受控 ABC 对比实体标识、指令及位置区间，确认模块绑定和两种 JS 输出能按既有契约读取。小 HAP 走一次成品包导入、查询与导出。检查 SQLite 建库、索引查询与进程重开 |
| M4 发布验收 | 两端各用成品包完成一次小样本端到端测试，验证 Mac → Linux → Mac 项目读取。验证项目迁移后对项目内输入的定位，不依赖原机器的绝对路径。若平台构建身份不同，只重建受影响的派生缓存并保持项目及实体身份。共享服务额外验证双客户端、进程重启、越界拒绝和可部署性 |
| 发布前补充 | 选择一个有授权的真实应用做代表性验证即可，按需抽查 JS、Panda 指令与引用查询。私有样本不作为默认 CI 资产，常规提交无需全量分析钱包和浏览器 |

Linux 包级端到端验证、macOS 无根目录 MCP 回归、旧配置兼容和 HTTP 路径隔离均为发布条件。Ubuntu 22.04 若未通过，应明确收紧支持矩阵并用新的最低基线重跑包级验收。实现完成后再更新 `SUPPORT-MATRIX.zh-CN.md`、使用说明、变更日志和版本号。
