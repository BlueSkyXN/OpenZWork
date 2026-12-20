# OpenZWork 跨端 UI 架构与维护边界

**Desktop UI 指 Electron 桌面应用中的界面。** 桌面布局指侧栏、会话和工具面板组成的工作区，宽屏浏览器也使用这种布局。判断某个入口能否使用时，先看客户端接入了哪些服务和平台能力，再看当前宽度下怎样呈现。

## 客户端与布局

| 使用场景                 | 连接目标                                      | 工作区和操作入口                                                           |
| ------------------------ | --------------------------------------------- | -------------------------------------------------------------------------- |
| Desktop                  | Electron 窗口管理的本地 Host 或远程工作区会话 | 桌面布局，按操作系统提供标题栏、原生窗口命令和目录选择                     |
| 普通 Web                 | 独立 Web Server，无需运行 Electron            | 宽屏使用桌面布局，窄屏按组件调整排列和操作入口                             |
| 宽屏远控 Web             | 配对的桌面窗口及其已有工作区                  | 侧栏与会话并排，操作范围由桌面提供的远控能力决定                           |
| 窄屏远控 Web（手机远控） | 与宽屏远控相同                                | 首页展示项目和任务，打开任务进入聊天页，返回首页保留定位，工具面板按需展开 |

例如，电脑浏览器打开配对链接后控制的是已配对的桌面窗口。手机打开普通 Web 地址时连接的是独立 Web Server，缩窄页面不会切换连接目标。

## 入口与状态归属

Desktop 和 Web 都挂载共享的 [Root](../../packages/ui/src/Root.tsx)。Web 入口先识别远控路由，再选择服务和平台适配器。下图列出进入工作区后的主要路径。

```mermaid
flowchart TD
    D[Electron Renderer] -->|desktopPlatform + isDesktop| R[共享 Root]
    W[Web 入口] -->|普通 Web| S[连接独立 Web Server]
    W -->|远控 Web| H[接入已配对桌面窗口的 Host]
    S -->|Web 平台适配器| R
    H -->|Web 平台适配器与工作区切换器| R
    R --> L{WorkspaceShellLayout}
    L -->|窄屏远控| M[首页与聊天页]
    L -->|其他场景| P[共享工作区布局]
```

- **运行平台**由 [Electron 入口](../../packages/desktop/src/renderer/src/main.tsx) 向 [RootProps](../../packages/ui/src/root/types.ts) 传入 `isDesktop`。[Web 入口](../../packages/web/src/main.tsx) 使用 `createWebPlatform`。窗口宽度、触摸支持和操作系统名称都不能代替这个标志。
- **远控模式**由 Web 接入路径决定。配对后，浏览器通过桌面已有的 Host attachment 使用工作区服务。浏览器可以独立选择任务，任务和执行状态仍由已有 Host 与 Agent runtime 管理。直连和自建中继只改变接入方式，详见 [V1 连接方式](../web-remote-control/v1-connection-modes-openzwork.md)。
- **事件交付方式**由服务端连接决定。Desktop 使用 `desktop-continuous`。独立 [Web Server 的普通 `/ws`](../../packages/server/src/http.ts) 和远控 Web 都使用 `web-remote-replayable`，因此不能用这个协议标志判断页面是否在控制桌面。
- **布局切换**由 [WorkspaceShellLayout](../../packages/ui/src/app-shell/WorkspaceShellLayout.tsx) 和 [WebRemoteControlMobileShell](../../packages/ui/src/WebRemoteControlMobileShell.tsx) 处理。提供了 `webRemoteControlWorkspaceSwitcher` 且视口宽度不超过 767px 时显示首页与聊天页。宽屏远控仍保留远控连接和恢复逻辑。

设置页等组件还有独立的 [窄屏 Web 样式](../settings-narrow-layout.md)。`compact-web` 仅在没有桌面平台标记、宽度小于 `40rem` 时生效，定义见 [styles.css](../../packages/ui/src/styles.css)。它只控制样式，不决定远控导航。例如，宽 700px 的远控页面已进入两页布局，按默认字号计算仍未触发 `compact-web`。

## 修改功能时怎样选择实现位置

遵循 [DESIGN.md](../../DESIGN.md) 的桌面优先原则。桌面和宽屏 Web 共用[工作区面板布局](../design/workspace-independent-panels.md)。同一操作在不同端应保持含义和结果一致，允许按平台能力、屏幕尺寸和输入方式改变入口。

| 要改的内容                       | 实现位置与边界                                                                                                                                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话、输入框、任务菜单、项目排序 | 优先修改 `packages/ui` 的共享组件和 hooks。桌面侧栏与手机首页共用 `ProjectSidebar`，项目目录和排序规则见[虚拟项目设计](../superpowers/specs/2026-09-09-virtual-project-design-openzwork.md)                                                                           |
| 面板排列、窄屏导航、返回与抽屉   | 由工作区布局和手机导航组件处理。复用项目列表与会话内容，避免另存一份任务列表或执行状态                                                                                                                                                                                |
| 窗口命令、目录选择、内嵌浏览器   | 通过 `usePlatform()` 和 [IPlatformService](../../packages/shared/src/platform.ts) 调用平台操作。按明确的能力标志控制入口，例如 `supportsEmbeddedBrowser`。适配器可能提供空实现，不能凭方法存在推断可用性，见[帮助菜单](../ui/workspace-header-help-menu-openzwork.md) |
| 远控配对和断线恢复               | 在 Web 接入层与已有桌面服务之间处理。按[远控架构](../web-remote-control/web-remote-control-architecture-openzwork.md)处理快照与事件缺口，切换布局时复用原会话                                                                                                         |

## 跟踪上游与验收

合入上游时，结合[维护台账](../openzwork/ledger.yaml)核对受影响的入口、组件调用和测试。菜单被拆分或移动后，从实际任务行打开菜单，检查上游动作与 OpenZWork 动作能否同时使用。曾出现组件仍被导入、分组视图仍可用，但项目任务行丢失「移动到项目」的情况，回归见[项目任务行](../../packages/ui/test/taskProjectMoveMenu.test.ts)和[分组菜单](../../packages/ui/test/groupedConversationMenu.test.ts)。

按改动范围选择下列场景，交互改动从用户实际入口验证。涉及布局时同时检查深浅主题和不同语言长度。

| 场景                | 验收重点                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| Desktop 宽窗与窄窗  | 缩窄后仍可使用桌面操作。原生窗口按钮和拖动区不遮挡菜单或输入框                                     |
| 普通 Web 宽屏与窄屏 | 核心操作可达，平台不支持的原生命令不显示。缩窄后仍使用原 Web 服务，不进入远控首页                  |
| 宽屏远控 Web        | 通过配对打开已有任务，核对项目目录和任务内容。使用桌面布局时仍遵守远控权限                         |
| 窄屏远控 Web        | 从首页进入聊天并返回，检查任务定位、触摸菜单和抽屉。跨 767px 与 768px 切换时核对当前任务和会话内容 |

涉及会话同步时，分别验证桌面连续接收事件和远控断线后恢复同一任务。记录实际运行的平台、连接方式和未覆盖场景，区分浏览器触摸模拟与手机实机。功能细节和验收用例以对应专题规范为准，上游与 OpenZWork 的差异见[文档索引](../openzwork/README.md)。

## 会话订阅与导航

- 列表和对话各自的 V4 投影区分在线错误和恢复帧错误。普通恢复请求也可能收到完整快照。恢复期间出现在线坏帧时先核对本次恢复结果，快照之后的新缺口单独恢复。仅当恢复内容本身被拒绝时才判定内容恢复失败。
- 从工作树设置打开任务时，先按工作区身份解析连接并确认导航成功，再选中目标分屏会话。连接不可用时保留设置页与原分屏。受管工作树任务不提供移动到项目的入口。
