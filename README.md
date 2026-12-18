# OpenZWork

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="OpenZWork" width="128" height="128" />
</div>
<p align="center">
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=47ag983c-8fcb-4d6d-814b-5395193a712c&amp;qr_code=true">飞书社群</a> ·
  <a href="https://discord.gg/z9aBcQXZQ3">Discord</a>
</p>
<p align="center">
  简体中文 | <a href="README.en.md">English</a>
</p>

OpenZWork 是 AI 编程工作台，提供桌面应用、浏览器界面和终端 Agent。本仓库包含客户端、后端服务、共享 UI，以及 Agent CLI 与运行时源码。

## 更新

- **2026-12-08**　整合 ZCode v4.2.0 的附件预览、工作树管理、浏览器扩展连接及会话恢复，并保留原生 Zbot。 [整合说明](docs/openzwork/upstream/v4.2.0-integration.md)
- 2026-11-24　源码同步至 ZCode v4.0.0，整合工作区插件手动信任、Hook 入口脚本内容绑定、产品 Git 调用加固、预装文档工具中立框架与同机 Server 凭据隔离。 [整合说明](docs/openzwork/upstream/v4.0.0-integration.md)
- **2026-11-19**　源码同步至 ZCode v3.18.2。桌面端切换数据目录时会一并迁移已存凭据所需的密钥。 [整合说明](docs/openzwork/upstream/v3.18.2-integration.md)
- **2026-11-15**：更新至 ZCode v3.18.1 版本（本地内存诊断、手机历史导航、Windows 安装与流式呈现修复；OpenZWork 裁剪口径见 [整合规范](docs/openzwork/upstream/v3.18.1-integration.md)）。
- **2026-11-11**：更新至 ZCode v3.18.0 版本。
- **2026-11-05**：基于 ZCode v3.17.2，包含子代理与 Plan 权限修复、草稿授权和远端会话归属修复、本地 HTML 预览隔离。范围见[整合规范](docs/openzwork/upstream/v3.17.2-integration.md)，已发布版本见 [Releases](https://github.com/BlueSkyXN/OpenZWork/releases)。
- 2026-10-30：上游 ZCode v3.17.1 发布。
- 2026-10-19：更新至 ZCode v3.16.2 版本。
- 2026-10-16：更新至 ZCode v3.16.1 版本。
- 2026-10-10：更新至 ZCode v3.15.1 版本。
- 2026-9-23：更新至 ZCode v3.14.3 版本。

## 初始化

准备 Git、Node.js **24.14.0** 和 pnpm **11.28.6**，版本以 [mise.toml](mise.toml) 为准。以下开发和打包命令均在仓库根目录执行。

```bash
pnpm bootstrap
```

`pnpm bootstrap` 安装 workspace 依赖、准备桌面本地运行资源，再执行 `build:bootstrap`。

Agent CLI 与运行时源码位于 [apps/zcode-cli/](apps/zcode-cli/)，作为普通目录随本仓库一起克隆，无需单独拉取或初始化 Git submodule。

根据需要选择其他初始化或构建入口：

| 命令                           | 用途                                                              |
| ------------------------------ | ----------------------------------------------------------------- |
| `pnpm install`                 | 安装依赖                                                          |
| `pnpm prepare:desktop-runtime` | 准备桌面本机运行资源（远程运行资源由 `pnpm prepare:remote-assets` 单独准备） |
| `pnpm prepare:remote-assets`   | 单独准备远程运行资源                                              |
| `pnpm bootstrap:with-remote`   | 初始化依赖、本地与远程资源，并串行构建相关包；跳过桌面应用 bundle |
| `pnpm build`                   | 递归执行各 workspace 包的构建脚本，包括包内的资源准备步骤         |

默认 `bootstrap` 跳过远程资源准备，适合本地桌面开发。使用远程工作区或验证远程发行资源时，再运行对应准备命令。

## 开发与运行

### 桌面版

```bash
pnpm dev:desktop

# 使用测试环境
pnpm dev:desktop:test
```

`pnpm dev:desktop` 默认等同于 `pnpm dev:desktop:prod`，使用生产服务配置。启动脚本会准备本地运行资源、构建桌面 Agent，再启动 Electron 和源码监听。

需要独立开发数据目录时，可设置 `ZCODE_DATA_BASE_DIR`。例如在 macOS / Linux 中：

```bash
ZCODE_DATA_BASE_DIR="$HOME/.openzwork-dev-home" pnpm dev:desktop:test
```

### 远程功能（SSH/WSL）

先执行 `pnpm bootstrap:with-remote` 准备远程资源（mock-cdn），再 `pnpm dev:desktop`；连接远程项目时资源选择「本地下载后上传」。开发态资源取自本地 `packages/desktop/mock-cdn` 和本地构建产物，经 SFTP 上传到远程，不访问 CDN。

### Web 开发

修改 Web 或后端源码时，使用开发模式：

```bash
pnpm dev:web

# 指定后端工作区（macOS / Linux）
ZCODE_SERVER_WORKSPACE=/path/to/project pnpm dev:web
```

该命令同时启动 Web 开发服务器（默认 `http://localhost:5173`）和后端（默认 `http://localhost:3030`）；浏览器访问前者。`/ws` 和一般 `/api` 请求代理到本地后端。

Agent 源码修改后，执行 `pnpm --filter @zcode/cli... build` 并重启服务。需要验证完整发行包时，按下方“OpenZWork 命令行版”打包章节解压运行。

### OpenZWork 命令行版

<!-- OpenZWork(OZ-F011): Release 提供可直接解压的独立 CLI。 -->
在 [Releases](https://github.com/BlueSkyXN/OpenZWork/releases) 中有 `OpenZWork-CLI-*.tar.gz` 附件的版本可直接下载。选择 macOS arm64、Linux x64（glibc）或 Windows x64 附件，安装 Node.js 24.14.0 并解压。在自己的项目目录执行 `/解压位置/zcode/openzwork`，Windows PowerShell 使用 `& "C:\解压位置\zcode\openzwork.cmd"`。首次使用先按[个人模型配置示例](apps/zcode-cli/docs/usage/03-config.md)添加供应商和模型，也可以在桌面端的「设置 → 模型设置」中添加。

将解压后的 `zcode/` 目录加入 `PATH` 后，运行 `openzwork` 进入终端界面，运行 `openzwork --web` 启动 Web，其他参数交给 Agent CLI。OpenZWork 不占用官方版的 `zcode` 命令。旧脚本如需启动 OpenZWork，请把命令名改为 `openzwork`。

```bash
# 默认进入终端交互界面
openzwork

# 启动 Web 界面
openzwork --web

# 指定项目和端口，不自动打开浏览器
openzwork --web --workspace /path/to/project --port 3030 --no-open

# 查看 CLI 或 Web 参数
openzwork --help
openzwork --web --help
```

Web 模式默认工作目录为当前目录，监听 `127.0.0.1`，默认不启用访问令牌，自动选择空闲端口并打开浏览器。访问终端输出的地址，按 `Ctrl+C` 停止服务。局域网访问可使用 `--host 0.0.0.0`；监听非本机地址时默认生成访问令牌，使用终端输出的带令牌链接。可通过 `--token` 指定令牌或 `--no-token` 关闭令牌认证。

开发后端与直接启动的 HTTP 服务默认监听 `127.0.0.1`。直接监听局域网地址时，设置 `ZCODE_SERVER_AUTH_TOKEN` 为 API 和 WebSocket 启用认证。程序接口使用 `authToken`。浏览器使用启动器或开发服务器显示的地址。

构建方式见下方打包章节。`pnpm build:zcode` 只生成发行包。macOS 和 Linux 可用 `command -v openzwork` 查看命令路径，Windows 可用 `where.exe openzwork`。

### CLI 源码开发

CLI 的模型配置、非交互调用、工具与扩展、批量评测和轨迹记录见 [CLI 使用指南](apps/zcode-cli/docs/usage/README.md)。该指南用 `zcode` 代指源码构建的 CLI。使用 OpenZWork 发行包时，将示例开头的命令换成 `openzwork`，其余参数和文件路径保持原样。

直接开发 TUI 或 Agent 时，运行源码入口：

```bash
pnpm --filter @zcode/cli dev --help
pnpm --filter @zcode/cli dev

# 构建 CLI 及其 workspace 依赖
pnpm --filter @zcode/cli... build
node apps/zcode-cli/packages/cli/dist/zcode.cjs --help
```

这个入口直接运行 Agent CLI，不经过发行包的 `--web` 分流。开发 Web 用 `pnpm dev:web`；验证统一的 `openzwork` 命令，用下方解压后的 `bin/zcode.mjs`。

### UI Plugin 开发

参见 [UI Plugin：能力、API 与调试](UI_PLUGIN.md)，从 Excalidraw 的画布协作示例开始，了解插件安装更新、页面 API 和宿主联调入口。

**向 `zcode-plugins` 提交插件 PR 时，必须在 PR 模板中声明是否为 UI Plugin，并填写插件名称。** 判断标准见[提交 PR 时声明插件类型](UI_PLUGIN.md#提交-pr-时声明插件类型)。

## 配置

根目录 [.env.example](.env.example) 提供服务地址与构建配置示例，可按需复制到 `.env`，本地覆盖放入 `.env.local`。Desktop 的开发环境通过 `dev:desktop:test` / `dev:desktop:prod` 选择。

| 配置                                 | 用途                                             |
| ------------------------------------ | ------------------------------------------------ |
| `ZCODE_DATA_BASE_DIR`                | 应用数据基目录，数据写入其下的 `.openzwork/`     |
| `ZCODE_SERVER_WORKSPACE`             | Web 后端的工作区路径                             |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | 本地 Provider 配置文件路径；未设置时使用内置配置 |
| `ZCODE_DIST_BASE_URL`                | 命令行安装脚本使用的下载根地址                   |

运行时变量可在启动命令的环境中显式设置。随客户端发布的默认配置见 [config/README.md](config/README.md)。

## 打包

第三方声明生成、发行校验流程及声明在发行物中的位置见 [third-party/README.md](third-party/README.md)。

### 桌面版

```bash
pnpm bundle:desktop

# 指定目标平台与 CPU 架构
pnpm bundle:desktop -- --os win --arch x64

pnpm bundle:desktop -- --help
```

默认目标为 macOS arm64，默认输出目录为 `packages/desktop/dist/`。`--os` 支持 `mac`、`win`、`linux`，`--arch` 支持 `x64`、`arm64`；实际打包与签名需要目标平台对应的工具和配置。

安装：双击打开产物 DMG，将 OpenZWork 拖入"应用程序"。本地构建未签名，首次打开若被 macOS 拦截，执行：

```bash
sudo xattr -rd com.apple.quarantine /Applications/OpenZWork.app
```

### OpenZWork 命令行版

构建入口为 `pnpm build:zcode`。脚本会依次构建 CLI/TUI、后端和 Web，收集 TUI 的原生库、worker 与运行时依赖，再组装发行包；运行发行包仍需要 Node.js，版本以 `mise.toml` 为准。

如需生成安装脚本和版本索引，请在 `.env`、`.env.local` 或环境变量中设置实际下载根地址 `ZCODE_DIST_BASE_URL`，也可以通过 `--base-url` 传入。只需要运行包时使用 `--archive-only`。

```bash
pnpm build:zcode --base-url https://downloads.example.com/zcode/

# 已配置 ZCODE_DIST_BASE_URL 时
pnpm build:zcode

# 仅重新组包，复用已有的 Agent、后端和 Web 构建产物
pnpm build:zcode --skip-build

# 只构建可解压运行的压缩包和校验和，输出到 dist/zcode-archive/
pnpm build:zcode --archive-only

# 查看版本、输出目录等可选参数
pnpm build:zcode --help
```

默认版本取根目录 `package.json`，输出目录为 `dist/zcode/`：

- `releases/<version>/zcode-<version>.tar.gz`：运行包。
- `releases/<version>/sha256.txt`：校验摘要。
- `latest.json`、`install.sh`：版本索引和安装脚本。

完整目录可上传到配置的下载根地址。安装脚本从该地址下载运行包，默认安装到 `~/.openzwork/runtime`，并在 `~/.local/bin` 创建 `openzwork` 命令。如与 ZCode 同机安装，用 `OPENZWORK_DIST_HOME` 和 `OPENZWORK_DIST_BIN_DIR` 分别指定运行目录和命令目录。未设置时仍读取 `ZCODE_DIST_HOME` 和 `ZCODE_DIST_BIN_DIR`。请为两款产品选择不同的运行目录，命令目录可以共用。

旧 Lite 用户需要改用上述构建命令、环境变量和新的安装脚本。新安装不会删除旧 Lite 目录，也不会迁移或删除已有会话数据。

本地调试打包产物时，可直接解压运行，无需上传或安装：

```bash
zcode_version=$(node -p "require('./dist/zcode/latest.json').version")
mkdir -p dist/zcode/debug
tar -xzf "dist/zcode/releases/$zcode_version/zcode-$zcode_version.tar.gz" \
  -C dist/zcode/debug
# 默认启动 TUI
node dist/zcode/debug/zcode/bin/zcode.mjs

# 启动 Web
node dist/zcode/debug/zcode/bin/zcode.mjs --web \
  --workspace "$PWD" --port 3030 --no-open
```

浏览器打开 `http://127.0.0.1:3030`，即可验证同一后端服务托管 Web 页面和 Agent 的完整链路。该端口需要空闲；如正在运行 `pnpm dev:web`，可改用其他 `--port`。

## 仓库结构

桌面应用、普通 Web 和远控 Web 共用 React 界面。各端连接的服务、可用功能和窄屏布局见[跨端 UI 架构与维护边界](docs/specs/ui-platform-boundaries-openzwork.md)。

| 目录                                                 | 职责                                       |
| ---------------------------------------------------- | ------------------------------------------ |
| `packages/desktop`                                   | Electron Main、Host、Renderer 与桌面打包   |
| `packages/web`                                       | Web 客户端                                 |
| `packages/server`                                    | HTTP / WebSocket 服务与远程连接            |
| `packages/zcode-server-cli`                          | 独立 Server 启动与进程管理                 |
| `packages/ui`                                        | 共享 React 组件、hooks 与 Zustand 状态     |
| `packages/services`                                  | 业务服务与持久化                           |
| `packages/shared`、`packages/rpc`、`packages/client` | 共享协议和类型、RPC 框架、Agent 客户端 SDK |
| `packages/provider`、`packages/provider-node`        | Provider 公共能力与 Node 实现              |
| `apps/zcode-cli`                                     | Agent CLI、TUI、运行时与工具               |
| `scripts`、`config`、`third-party`                   | 构建维护脚本、内置配置与第三方声明材料     |

## 项目声明

功能与优惠范围、维护规则、执行与数据风险，以及许可和第三方版权说明，详见 [NOTICE.md](NOTICE.md)。
