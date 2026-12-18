# OpenZWork

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="OpenZWork" width="128" height="128" />
</div>
<p align="center">
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=47ag983c-8fcb-4d6d-814b-5395193a712c&amp;qr_code=true">Feishu community</a> ·
  <a href="https://discord.gg/z9aBcQXZQ3">Discord</a>
</p>
<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

OpenZWork is an AI coding workspace with desktop, browser, and terminal interfaces. This repository contains the clients, backend services, shared UI, and Agent CLI and runtime source code.

## Updates

- **2026-12-08** Integrated attachment previews, worktree management, the browser extension connection, and session recovery from ZCode v4.2.0 alongside native Zbot. [Integration notes](docs/openzwork/upstream/v4.2.0-integration.md)
- 2026-11-24 The source now tracks ZCode v4.0.0, integrating workspace plugin directory trust, Hook script content binding, product Git invocation hardening, neutral preinstalled document tools support, and same-machine Server credential isolation. [Integration notes](docs/openzwork/upstream/v4.0.0-integration.md)
- **2026-11-19** The source now tracks ZCode v3.18.2. When the desktop app moves its data directory, it also transfers the key needed to read saved credentials. [Integration notes](docs/openzwork/upstream/v3.18.2-integration.md)
- **2026-11-15**: Updated to ZCode v3.18.1 (local memory diagnostics, mobile history navigation, Windows installer and streaming presentation fixes; see the [integration spec](docs/openzwork/upstream/v3.18.1-integration.md)).
- **2026-11-11**: Updated to ZCode v3.18.0.
- **2026-11-05**: Based on ZCode v3.17.2, with subagent and Plan permission fixes, draft authorization and remote session ownership fixes, and isolated local HTML previews. See the [integration spec](docs/openzwork/upstream/v3.17.2-integration.md) and [published releases](https://github.com/BlueSkyXN/OpenZWork/releases).
- 2026-10-30: upstream ZCode v3.17.1 released.
- 2026-10-19: Updated to ZCode v3.16.2.
- 2026-10-16: Updated to ZCode v3.16.1.
- 2026-10-10: Updated to ZCode v3.15.1.
- 2026-9-23: Updated to ZCode v3.14.3.

## Setup

Install Git, Node.js **24.14.0**, and pnpm **11.28.6**. [mise.toml](mise.toml) is the source of truth for tool versions. Run all development and packaging commands below from the repository root.

```bash
pnpm bootstrap
```

`pnpm bootstrap` installs workspace dependencies, prepares local desktop runtime assets, and runs `build:bootstrap`.

The Agent CLI and runtime source code lives in [apps/zcode-cli/](apps/zcode-cli/) as a regular directory included when you clone this repository. No separate checkout or Git submodule initialization is required.

Additional setup and build commands:

| Command                        | Purpose                                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                 | Install dependencies                                                                                                                |
| `pnpm prepare:desktop-runtime` | Prepare local desktop runtime assets (use `pnpm prepare:remote-assets` for remote runtime assets)                                   |
| `pnpm prepare:remote-assets`   | Prepare remote runtime assets separately                                                                                            |
| `pnpm bootstrap:with-remote`   | Set up dependencies and local and remote assets, then build the relevant packages sequentially; skip the desktop application bundle |
| `pnpm build`                   | Recursively run each workspace package's build script, including its asset preparation steps                                        |

The default `bootstrap` skips remote asset preparation and is suitable for local desktop development. Run the corresponding preparation command when working with remote workspaces or validating remote distribution assets.

## Development and Usage

### Desktop

```bash
pnpm dev:desktop

# Use the test environment
pnpm dev:desktop:test
```

`pnpm dev:desktop` defaults to `pnpm dev:desktop:prod` and uses production service configuration. The startup script prepares local runtime assets, builds the desktop Agent, then starts Electron and source watchers.

Set `ZCODE_DATA_BASE_DIR` to use a separate development data directory. For example, on macOS / Linux:

```bash
ZCODE_DATA_BASE_DIR="$HOME/.openzwork-dev-home" pnpm dev:desktop:test
```

### Remote (SSH/WSL)

Run `pnpm bootstrap:with-remote` first to prepare remote runtime assets (`mock-cdn`), then run `pnpm dev:desktop`. When connecting to a remote project, select "Download locally then upload" for runtime assets. In development mode, assets are loaded from `packages/desktop/mock-cdn` and local build outputs and uploaded over SFTP without accessing a CDN.

### Web Development

Use development mode when editing Web or backend source code:

```bash
pnpm dev:web

# Set the backend workspace (macOS / Linux)
ZCODE_SERVER_WORKSPACE=/path/to/project pnpm dev:web
```

This starts both the Web development server (default: `http://localhost:5173`) and the backend (default: `http://localhost:3030`). Open the Web development server in your browser. `/ws` and general `/api` requests are proxied to the local backend.

After changing Agent source code, run `pnpm --filter @zcode/cli... build` and restart the service. To validate the complete distribution, extract and run it as described under Packaging → OpenZWork CLI distribution below.

### OpenZWork CLI distribution

<!-- OpenZWork(OZ-F011): GitHub Releases provide standalone CLI archives. -->
For versions with an `OpenZWork-CLI-*.tar.gz` attachment on [Releases](https://github.com/BlueSkyXN/OpenZWork/releases), extract the archive for macOS arm64, Linux x64 (glibc), or Windows x64 and install Node.js 24.14.0. From your project directory, run `/path/to/extracted/zcode/openzwork` or, in PowerShell, `& "C:\path to extracted\zcode\openzwork.cmd"`. To set up a model, follow the [personal configuration example](apps/zcode-cli/docs/usage/03-config.md) or add a provider in the desktop model settings.

Add the extracted `zcode/` directory to `PATH` to run `openzwork` for the TUI or `openzwork --web` for Web mode. Other arguments go to the Agent CLI. The `zcode` command stays available for the original ZCode app. Update scripts that launch OpenZWork to use `openzwork`.

```bash
# Start the terminal UI by default
openzwork

# Start the Web interface
openzwork --web

# Set the project and port without opening a browser automatically
openzwork --web --workspace /path/to/project --port 3030 --no-open

# Show CLI or Web options
openzwork --help
openzwork --web --help
```

In Web mode, it uses the current directory as the workspace, listens on `127.0.0.1` without token authentication by default, selects an available port, and opens a browser. Use the URL printed in the terminal and press `Ctrl+C` to stop the service. For LAN access, use `--host 0.0.0.0`; listening on a non-local address generates an access token by default. Use the token-bearing URL printed in the terminal. Set a token with `--token`, or disable token authentication with `--no-token`.

The development backend and the HTTP entry point listen on `127.0.0.1` by default. Set `ZCODE_SERVER_AUTH_TOKEN` when binding the HTTP entry point to a LAN address. Programmatic callers use `authToken`. Open the address printed by the launcher or development server.

See Packaging below for build instructions. `pnpm build:zcode` only creates the distribution. Check the launcher path with `command -v openzwork` on macOS or Linux, or `where.exe openzwork` on Windows.

### CLI Source Development

See the [CLI usage guide (Chinese)](apps/zcode-cli/docs/usage/README.md) for model configuration, non-interactive runs, tools and extensions, batch evaluation, and trajectory capture. The guide uses `zcode` as a placeholder for the source build. With an OpenZWork release, replace the leading command with `openzwork` and keep the arguments and file paths unchanged.

Use the source entry when developing the TUI or Agent:

```bash
pnpm --filter @zcode/cli dev --help
pnpm --filter @zcode/cli dev

# Build the CLI and its workspace dependencies
pnpm --filter @zcode/cli... build
node apps/zcode-cli/packages/cli/dist/zcode.cjs --help
```

This entry runs the Agent CLI directly and does not handle the distribution's `--web` switch. Use `pnpm dev:web` for Web development, or the extracted `bin/zcode.mjs` shown below to test the unified command.

### UI Plugin development

See the [UI Plugin guide](UI_PLUGIN.en.md) for the Excalidraw workflow, supported APIs, plugin installation and updates, and host debugging.

**Plugin PRs in `zcode-plugins` must declare whether they affect a UI Plugin and list the plugin names in the PR template.** See the [required plugin-type declaration](UI_PLUGIN.en.md#declare-the-plugin-type-in-pull-requests).

## Configuration

The root [.env.example](.env.example) provides sample service URLs and build configuration. Copy it to `.env` as needed and place local overrides in `.env.local`. Select the Desktop development environment with `dev:desktop:test` or `dev:desktop:prod`.

| Setting                              | Purpose                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `ZCODE_DATA_BASE_DIR`                | Base directory for application data, stored under its `.openzwork/` subdirectory        |
| `ZCODE_SERVER_WORKSPACE`             | Workspace path for the Web backend                                                      |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | Path to a local provider configuration file; uses the built-in configuration when unset |
| `ZCODE_DIST_BASE_URL`                | Download base URL used by the CLI distribution installer                                |

Runtime variables can be set explicitly in the environment of the startup command. See [config/README.md](config/README.md) for the default configuration shipped with the client.

## Packaging

See [third-party/README.md](third-party/README.md) for notice generation, distribution checks, and where the notices are included in each distribution.

### Desktop

```bash
pnpm bundle:desktop

# Set the target platform and CPU architecture
pnpm bundle:desktop -- --os win --arch x64

pnpm bundle:desktop -- --help
```

The default target is macOS arm64, and the default output directory is `packages/desktop/dist/`. `--os` accepts `mac`, `win`, or `linux`; `--arch` accepts `x64` or `arm64`. Packaging and signing require the tools and configuration for the target platform.

### OpenZWork CLI distribution

Run `pnpm build:zcode` to build the CLI/TUI, backend, and Web client, collect the TUI native libraries, workers, and runtime dependencies, then assemble the distribution. Running the distribution still requires Node.js; use the version specified in `mise.toml`.

To generate the installer script and version index, set the real download base URL with `ZCODE_DIST_BASE_URL` in `.env`, `.env.local`, or the process environment, or pass it through `--base-url`. Use `--archive-only` to build the runtime archive alone.

```bash
pnpm build:zcode --base-url https://downloads.example.com/zcode/

# When ZCODE_DIST_BASE_URL is already configured
pnpm build:zcode

# Repackage existing Agent, backend, and Web build outputs
pnpm build:zcode --skip-build

# Build the extractable runtime archive and checksum in dist/zcode-archive/
pnpm build:zcode --archive-only

# Show options for the version, output directory, and more
pnpm build:zcode --help
```

The version defaults to the root `package.json` version. Output is written to `dist/zcode/`:

- `releases/<version>/zcode-<version>.tar.gz`: runtime package.
- `releases/<version>/sha256.txt`: checksum file.
- `latest.json` and `install.sh`: version index and installer.

Upload the entire directory to the configured download base URL. The installer downloads the runtime package from that URL, installs it to `~/.openzwork/runtime` by default, and creates the `openzwork` command in `~/.local/bin`. Use `OPENZWORK_DIST_HOME` and `OPENZWORK_DIST_BIN_DIR` to override these locations. The installer falls back to `ZCODE_DIST_HOME` and `ZCODE_DIST_BIN_DIR`. OpenZWork and ZCode can share a command directory, but each needs its own runtime directory.

Existing Lite users should switch to the new build command, environment variables, and installer. Installation does not remove old Lite directories or migrate/delete session data.

To test a packaged build locally, extract and run it directly without uploading or installing it:

```bash
zcode_version=$(node -p "require('./dist/zcode/latest.json').version")
mkdir -p dist/zcode/debug
tar -xzf "dist/zcode/releases/$zcode_version/zcode-$zcode_version.tar.gz" \
  -C dist/zcode/debug
# Start the TUI by default
node dist/zcode/debug/zcode/bin/zcode.mjs

# Start Web mode
node dist/zcode/debug/zcode/bin/zcode.mjs --web \
  --workspace "$PWD" --port 3030 --no-open
```

Open `http://127.0.0.1:3030` to validate the complete flow, with one backend serving the Web pages and running the Agent. The port must be available; if `pnpm dev:web` is already running, choose another `--port`.

## Repository Structure

| Directory                                            | Responsibility                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `packages/desktop`                                   | Electron Main, Host, Renderer, and desktop packaging                                    |
| `packages/web`                                       | Web client                                                                              |
| `packages/server`                                    | HTTP / WebSocket services and remote connections                                        |
| `packages/zcode-server-cli`                          | Standalone server startup and process management                                        |
| `packages/ui`                                        | Shared React components, hooks, and Zustand state                                       |
| `packages/services`                                  | Business services and persistence                                                       |
| `packages/shared`, `packages/rpc`, `packages/client` | Shared protocols and types, RPC framework, and Agent client SDK                         |
| `packages/provider`, `packages/provider-node`        | Common provider capabilities and Node implementations                                   |
| `apps/zcode-cli`                                     | Agent CLI, TUI, runtime, and tools                                                      |
| `scripts`, `config`, `third-party`                   | Build and maintenance scripts, built-in configuration, and third-party notice materials |

## Project Notice

See [NOTICE.md](NOTICE.md) for feature and promotion scope, maintenance policy, execution and data risks, licensing, and third-party copyright information.
