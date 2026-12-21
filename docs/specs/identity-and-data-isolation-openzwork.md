# Spec：产品身份与用户级数据根隔离（WP-03）

本文是 [OpenZWork 台账](../openzwork/ledger.yaml) 中 OZ-C001 的产品规范，适用于 Desktop、Web、手机远控、CLI/TUI、Agent、Server 和发行安装流程。

## 目的与范围

OpenZWork 基于 ZCode 独立发行。两者同机安装时，用户应能分清正在授权、更新或删除的是哪一方的应用、服务和数据。OpenZWork 使用独立的应用注册和用户数据根，保留项目配置、脚本和插件依赖的技术标识。

OpenZWork 不读取、写入或复用官方用户目录 `~/.zcode`，不隐式继承其账号、凭据、配置或运行状态。用户主动恢复历史会话等例外限于下文登记的范围。普通项目中的 `.zcode/` 继续按项目配置处理。

## 产品命名规则

逐处判断名称指代的对象。同一句话可以包含产品名、命令和来源名，例如「用 `openzwork` 启动 OpenZWork CLI，从 ZCode 恢复历史会话」。

先保留用于定位、调用、匹配、解析或持久化的标识（N3），再识别上游、第三方和共享组件（N4、N5）。其余按本产品和受管组件命名（N1、N2），最后判断能否省略主语（N6）。归属不清时，查实际安装路径、数据读写位置、来源绑定和调用方，不能仅凭文件名、翻译键或代码来源判断。

有冲突时，先保护来源署名、用户数据隔离和既有接口。文案先让用户认清操作对象，再考虑品牌一致和简洁。

| 编号 | 对象                   | 规则与示例                                                                                                             |
| ---- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| N1   | 产品本身               | 应用、菜单、关于窗口、启动页和发行名称用 OpenZWork。具体实例按渠道区分 OpenZWork、OpenZWork Preview 和 OpenZWork Dev。 |
| N2   | 本产品管理的组件       | 使用 OpenZWork Agent、OpenZWork Server、OpenZWork CLI、OpenZWork TUI、OpenZWork Runtime 和 OpenZWork 内置浏览器。      |
| N3   | 技术标识和用户输入值   | 命令、路径、进程名和协议标识按实际值显示，如「OpenZWork Server 的启动文件为 `zcode-server.cjs`」。                     |
| N4   | 上游、第三方与历史数据 | 使用真实来源名，如「基于 ZCode 构建」「从 ZCode 导入」。保留原有署名、许可和上游文档原文。                             |
| N5   | 共享组件               | 分开显示组件名和连接对象。例如「ZCode 浏览器连接器」可同时列出 OpenZWork 和 ZCode。                                    |
| N6   | 普通操作和状态         | 上下文能唯一确定对象时可省略产品名，如「正在导入技能」「保存工作流」。                                                 |
| N7   | 同机安装               | 同时核对公开命令和它实际加载的运行目录。不能接管原版、其他安装或归属不明的入口和运行版本。                             |
| N8   | 内置工具调用本产品     | 使用当前发行包的明确入口。独立运行时允许显式指定 CLI，不能靠 PATH 中碰巧存在的 `zcode` 选择产品。                      |

授权、删除、覆盖、迁移、安装、更新、卸载和重启的确认及指引必须明确操作对象。导入、导出和同步还须写清来源与目标。插件市场按实际来源标注，用户配置的镜像称「资源下载地址」，不推断为官方服务。

### 技术标识与产品隔离

- 同一字段兼顾展示和程序识别时，保留原值，只在展示处映射。例如设置同步可显示「OpenZWork Agent」，保留来源值 `zcode`、翻译键 `settingsSync.agent.zcode` 和既有读写路径。
- 品牌调整不改核心库、包名（`@zcode/*`）、源码目录、类型、函数、构建和测试标识。新增上游模块沿用上游约定，OpenZWork 独立功能按[维护模型](../openzwork/maintenance-model.md)命名和放置。
- 保留子进程名（`zcode-host-*`、`zcode-cli`、`zcode-mcp-*`）、运行文件、服务注册 ID、管道、锁及诊断前缀。资源管理器可补充进程用途，保留原始进程名。
- 保留 `window.zcode`、`ZCODE_*`、IPC/RPC、stdio、WebSocket、请求头、工具名、插件 ID、Provider 和 Agent ID，以及数据库、迁移编号、缓存键和序列化格式。禁止为改名引入第二套包、环境变量或协议，也不迁移已有数据。
- 保持正式版 App ID `work.openzwork.app`、`openzwork://`、各渠道的安装身份及用户根 `.openzwork`。保留项目级 `zcode.json`、`.zcode/`、`.zcodeignore` 和已有 `.openzwork/config.json` 的兼容规则。
- 独立 CLI 的公开命令只用 `openzwork`（Windows 为 `openzwork.cmd`）。`zcode` 留给原版，不创建别名、转发文件或同名启动器。既有远端服务、内部程序文件、进程和协议继续使用原标识。

### 共享扩展与 Agent 身份

- [浏览器扩展](chrome-bridge-security-openzwork.md)保留扩展名、Manifest 的 `key`、扩展 ID、候选端口和握手协议。弹窗按已连接实例分别展示握手中的 `appName`。无连接时显示「未连接到桌面应用」，已连接但缺少名称时显示「未知桌面应用」。显示名不得参与鉴权、路由或标签页归属判断。
- 面向用户的内置 Agent 自称「OpenZWork Agent」，介绍来源时可说明基于 ZCode。设置、授权、更新等指引使用目标产品的名称，例如「前往 OpenZWork 的 MCP 设置完成授权」。示例中的命令、路径和配置键遵循 N3。
- 保留上游 CLI 身份前缀、工具协议、技能原文和专用子代理、工作流的角色。产品说明通过 OpenZWork 的运行环境上下文提供，尊重用户自定义提示词的作用范围。涉及模型输入的变更单独验证新会话、历史恢复、独立 CLI 和子代理，不改写历史消息或提示词快照。
- 旧会话恢复时，若当前上下文保留了旧环境块且尚无产品说明，符合条件的主会话只补发一次说明。可与模型或目录变更合并，使用已有环境公告记录去重。保留旧消息原文，普通对话中引用说明不影响判断。

### 翻译、上游同步与验收

按翻译键归类，在语言回退合并后、插入动态参数前，只处理已确认的静态模板。涉及多个对象、词形变化或操作范围的句子按语言单独覆盖。已裁剪功能的遗留文案单独登记，核实入口不可达。禁止全局替换或改写用户内容、动态参数、模型输出、原始日志及第三方返回值。

逐语言覆盖须与审核时的原始模板完整匹配。上游改变模板时，界面保留新原文，核心测试指出语言和键，复核来源、技术标识和占位符后再更新覆盖。

合入上游时复核新增和语义变化的键、数据路径、系统注册及共享入口。核对全部支持语言的最终文案、占位符、设置搜索和翻译表以外的原生提示。CI 应拦截含 `ZCode` 且尚未归类的新增翻译键，按分类检查最终文案，允许保留来源名和技术标识。以下场景按实际行为验收，不以全仓 `ZCode` 出现次数判定。

| 场景             | 验收要求                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 关于窗口与权限   | 打开关于窗口核对产品名和实际版本，来源说明与版权署名分开。麦克风权限指引能让用户在系统设置中找到当前应用。                |
| 删除与同步       | 确认框明确「同时删除该项目在 OpenZWork 中的数据」，能区分项目文件和应用数据。同步页能区分 OpenZWork、ZCode 与第三方来源。 |
| 远端已有官方服务 | 安装提示指向 OpenZWork Server，部署落在 `~/.openzwork/server`，原版服务及其数据保持原状。                                 |
| 同机多实例       | 扩展分别覆盖未连接、单连接、多连接和名称缺失。CLI 安装分别检查入口空闲、本安装已有入口和被其他安装占用。                  |
| 混合文案         | 「在 OpenZWork 中编辑 `.zcode/config.json`」保留真实路径。项目名或参数中包含 `ZCode` 时逐字保留。                         |

### 展示实现与回归入口

- UI 的十种语言共用 `packages/ui/src/i18n/productBrand-openzwork.json` 分类。只映射已登记的产品名和组件名，特例逐语言提供正文。已裁剪文案保留在源表，不能假设仍有旧登录入口。未归类的新增名称由 `packages/ui/test/productBrand-openzwork.test.ts` 在核心套件中报告。搜索读取与界面一致的英文值。
- 远端安装提示明确 OpenZWork Server。升级提示按已有 controller/server 判定，目标未明确时只描述版本不兼容。开发直连、用户自建镜像和原版插件来源按真实归属描述。
- 关于弹窗、桌面系统面板和渠道名称见下方 DPN-05。升级、卸载、机器人帮助、权限和错误提示只修改可读说明。协议值、CLI 参数、JSON、诊断匹配值、用户命名、历史恢复来源和系统注册标记保持原样。
- Server CLI 普通卸载确认显示 OpenZWork Server。`uninstall --json` 的两段英文确认提示由 R3 卸载流程按原文匹配，首问保留 `ZCode Server`，答复均为 `DELETE`。测试在临时目录取消第二次确认，不实际卸载。
- 按[独立包启动说明](../openzwork/release/automatic-github-release.md#独立包内容与启动)核实公开命令。双向安装、旧版升级和系统注册按实际平台分别验收。真实交付的产品显示与模拟数据检查分开记录。

## 唯一事实源与核心不变量

- 产品数据根目录名常量唯一来源：`packages/shared/src/productIdentity.ts` 的
  `OPENZWORK_DATA_DIR_NAME = ".openzwork"`。TypeScript 业务路径派生自该常量（直接或经
  既有 env/布局链）；发行 shell 模板和远端部署根不能直接导入运行时常量，其落点须由 CI
  路径行为测试及结构断言与 `.openzwork` 契约保持一致，不得另开可配置的用户级真相。
- **核心不变量**（各进程必须最终同源）：Main、Host、Agent、CLI、Server 五类进程对
  「用户级数据根」的解析都落到 `{base}/.openzwork`（`base` 沿用上游既有的 HOME 链或
  `ZCODE_DATA_BASE_DIR` 链）。例外：`setting.json` 固定
  `{resolveUserHomeDir()}/.openzwork/v2/setting.json`。
- 远端链（SSH/WSL/Docker workspace）同源约束：
  - 数据同步页在尚未连接设备时，所有界面语言均显示远端用户目录 `~/.openzwork`。
  - 部署目标与启动命令必须共用 `packages/server/src/remote/deployShared.ts` 的
    `REMOTE_BASE = "~/.openzwork/server"`；
  - shell 双引号串内 `~` 不展开，env 赋值用 `REMOTE_BASE_HOME_EXPR`（`$HOME/.openzwork/server`）；
    命令路径位置的 `~` 在词首未加引号可直接用 `REMOTE_BASE` 拼接；
  - `connect.ts` 启动远端 server 时注入 `ZCODE_SERVER_RUNTIME_ROOT`；
    `zcodeAgentBundleWrapper.ts` 的兜底值必须与 `REMOTE_BASE` 同源；
  - 远端 agent 复用该根下的 node 与 `zcode-server.cjs`，并经 `ZCODE_SERVER_RUNTIME_ROOT`
    解析 runtime tools。
- Server 在连接控制端点、创建或校验安装标记前，解析用户主目录及配置基目录下的
  原版目录与服务根。显式路径、默认路径或目录链接落在原版目录内，或双方通过链接
  共用服务根或运行目录时，拒绝操作。POSIX 还需检查实际控制套接字，单独链接该文件
  也不能连接原版服务。Windows 保留按物理根派生的命名管道。独立自定义根和指向它的正常别名仍然可用。
  保留安装标记、服务注册名与控制协议。启动器的错误提示和 Linux 服务说明使用 OpenZWork Server。
- `running-tasks` 等所有控制请求在连接前执行相同的隔离检查。原版资源或控制端点即使链接到尚未创建的目标，创建前也要排除共用。按路径段区分上级目录与名称以两个点开头的子目录，大小写别名按所在卷处理。安装器遇到无法判断归属的路径时中止并提示检查目录链接。
- 发行安装脚本（`scripts/zcode-distribution/installer.mjs`）：`INSTALL_DIR` 默认
  `$HOME/.openzwork/runtime`，`OPENZWORK_DIST_HOME` 可显式覆盖，旧选项 `ZCODE_DIST_HOME` 仍可用。
- 全局 saved workflows：`{home}/.openzwork/workflows`（contracts 的
  `SAVED_WORKFLOW_GLOBAL_DIR` 派生自 `OPENZWORK_DATA_DIR_NAME`）。

## 登记豁免（B/D 类，允许出现 `.zcode` 字样）

1. **项目级目录**：`<cwd>/.zcode/**`（saved workflows 项目档、workflow-drafts、项目级
   AGENTS.md 候选等）位于用户仓库工作区内，属上游既有项目级约定，不在用户级隔离范围
   （D-03）。技能与命令的自动项目扫描必须排除用户主目录本身（含 realpath 等价路径）；
   即使 HOME 是 Git worktree 根，也不能把其中的官方用户目录当作项目配置。HOME 下的
   普通项目仍保留 `.zcode` 与 `.agents` 兼容扫描，用户级 `.agents` 仍可用。CLI 与设置页
   使用同一个 Node-only HOME 判定工具。设置同步发现技能、命令、插件和 MCP 时，HOME
   及其别名只能提供用户级来源。若导入请求指定了这样的项目来源或目标，在第一项写入前
   拒绝整批请求，不改投用户目录。普通子项目仍可导入，显式用户级导入仍使用 OpenZWork 用户根。
   比对重复项和写入前还要解析目标的实际路径，不能跟随项目目录、资源目录或配置文件链接进入原版用户根。
   原版根内的技能、命令、插件目录或配置文件反向指向目标时也必须拒绝导入，独立项目不受影响。
2. **旧记忆隔离验收**：测试可以在隔离目录播种旧 ZCode 数据，验证启动不导入且源文件不变。
   WP-E1a 自动迁移豁免于 2026-11-06 取消；生产启动链不再读取旧记忆树，见
   [旧 ZCode 记忆隔离](memory-migration-openzwork.md)。已有 OpenZWork 记忆与历史迁移标记保留原样。
3. **政策与修复依据文本**：本 spec 与 `docs/specs/memory-migration-openzwork.md` 以旧根路径定义
   隔离边界本身；`scripts/zcode-distribution/installer.mjs` 的注释引用被替换的旧默认
   目录（`$HOME/.zcode/runtime`）作为默认值变更的修复依据。开发态诊断/重放工具描述的
   是本产品自身的数据位置，不豁免——必须随数据根一并迁移（2026-09-27 已修
   README/NOTICE/shadow-replay/prompt-trajectory 六处过时引用；2026-11-07 补修 dev-docs
   vite 流量日志目录与 prompt-trajectory 沙箱存储的 join 形态残留）。
4. **restore-legacy-sessions 插件**：默认关闭。用户可显式选择原版快照作为只读输入，
   扫描状态、备份和恢复均以 OpenZWork 目标库为准。
5. 其余如需豁免，必须在本节登记并由用户批准，不得以"注释/文案"为由绕过。

## 旧会话恢复与随包插件

默认扫描 OpenZWork 数据根下的 `v2/sessions`。默认目录不能通过链接跳出业务根或进入
原版快照目录。扫描前解析所选目录，工作区子目录和快照文件不得越出该目录，文件不能
与外部快照共用硬链接。要读取其他目录，用 `--legacy-dir` 明确选择，单份恢复用
`--snapshot`。选择来源不改变目标。源码、独立包、桌面包和缓存共用脚本入口，依次采用
`ZCODE_STORAGE_DIR`、`ZCODE_DATA_BASE_DIR` 下的 `.openzwork`、用户主目录下的 `.openzwork`。
扫描和恢复使用同一对默认库 `v2/tasks-index.sqlite` 和 `cli/db/db.sqlite`。
保留 `--task-index` 和 `--cli-db` 以支持显式指定的离线副本。

```text
用户选择快照 → 扫描器只读查询目标 → 恢复脚本解析两库并检查归属
                                    ├─ 预演 → 显示实际目标，退出
                                    └─ 执行 → 重新检查 → 在目标旁备份 → 写入目标
```

预演和执行都先核对两个库存在、类型正确、目标互异。指向原版用户根的参数、环境变量、
目录链接和文件别名须在备份前拒绝。同时解析主目录与配置基目录下原版的两个默认库。
即使是原版的子目录或数据库文件反向链接到所选目标，也须拒绝扫描该库、预演和写入。
独立的离线副本仍可使用。缺库时提示先初始化 OpenZWork，不能回退到原版。预演和写入
都以只读方式核对任务索引与 CLI 库的必要表，角色互换或缺表时在备份前停止。预演不创建
SQLite 日志或共享内存文件，不执行恢复事务。仅在未合入主库的日志中存在必要表时，
先关闭正在使用该库的应用并确认数据已写回主库。
保持原有备份、数据库结构和历史消息语义。仓库隔离检查覆盖两个脚本，不整文件豁免。

独立包、桌面包及插件缓存共用一套适配。首次升级刷新同版本的旧缓存，准备失败时不加载
未隔离的恢复插件。会话启动和打开会话中的技能刷新共用同一检查，官方市场安装记录
不能绕过检查。随包帮助和操作说明将写入目标标为 OpenZWork，旧快照和插件来源保留 ZCode。
Android、iOS 和历史恢复插件的随包 README 使用实际支持的
`openzwork plugins enable <名称>@zcode-plugins-official`，验证具体命令会启用该插件。
三个插件的市场及已安装说明指向 OpenZWork，保留原始作者和协议标识。
保留原版来源、插件 ID、项目配置与内部启动文件。Server CLI 仅在人工提示中映射本服务的
已知错误，保留 JSON、原始诊断、自动确认串、动态路径和退出码。

回归覆盖双根、单根、重定向、显式原版输入、缺库、路径别名、预演和真实 SQLite 写入。
另检查发行副本、缓存刷新和 Server 人工及机器输出。见
`scripts/test/restore-legacy-sessions-openzwork.test.mjs`、`scripts/test/openzwork-cli-distribution.test.mjs`、
`bundled-plugins-resilience.test.ts` 和 `serverIdentity-openzwork.test.ts`。

## 用户级路径第二轮清零（2026-11-07）

第一轮只按 `~/.zcode` 文本形态清零，`join(home, ".zcode")` 代码形态漏网。本轮全仓枚举
HOME 路径构造点后修复以下用户级落盘位置；项目级 `.zcode/**` 豁免与内部标识符命名不变：

| 落点                                                                                      | 修复前                                                          | 修复后                                                                                                 |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 个性化指令文件（设置页读写）                                                              | `{home}/.zcode/AGENTS.md`                                       | `{home}/.openzwork/AGENTS.md`（与 Agent 读取同根）                                                     |
| data-sync hooks/skills/commands 读写与写权限预检                                          | `~/.zcode/cli/config.json`、`~/.zcode/commands`、`~/.zcode/cli` | `~/.openzwork/cli/config.json`、`~/.openzwork/commands`、`~/.openzwork/cli`                            |
| dev-docs stdio 流量日志                                                                   | `~/.zcode/v2/dev/stdio-traffic`                                 | `~/.openzwork/v2/dev/stdio-traffic`                                                                    |
| prompt-trajectory 录制沙箱存储                                                            | `join(home, ".zcode")`                                          | `join(home, ".openzwork")`                                                                             |
| 远端 docker 验证脚本 server root                                                          | `/root/.zcode/server`                                           | `/root/.openzwork/server`（与 `REMOTE_BASE` 同源）                                                     |
| Windows 安装器所有权清单                                                                  | `.zcode-install-manifest`                                       | `.openzwork-install-manifest`；读旧安装目录双名兼容，嵌套数据目录保护同时识别 `.zcode` 与 `.openzwork` |
| scratch 工作区根                                                                          | `~/ZCodeProject`                                                | `~/OpenZWorkProject`；旧目录是用户既有工作区数据，保留不迁移                                           |
| E2E 夹具用户级路径（worker-selection、bot-worker、session-creation-resend、VP28 种子 DB） | `.zcode/cli`、`.zcode/v2`                                       | `.openzwork/cli`、`.openzwork/v2`。VP28 行内旧后端历史路径按数据语义保留                               |

不迁移原则：旧 `~/ZCodeProject` 数据、旧清单名（仅读取兼容）、旧后端数据中的历史
workspace 路径一律保留原样，不做自动迁移；与 [旧 ZCode 记忆隔离](memory-migration-openzwork.md)
的显式导入规则一致。WP-03 结构扫描同步补强：新增 HOME join 形态与用户级子目录
（cli/v2/runtime/server）字面量两类模式，nsh/nsi 入列扫描。

第二轮复查（同日）：CI 门禁按 git 追踪清单抓到新增回归测试注释中的旧根字面量
（本地 untracked 状态不入门禁，提交后才被扫描），按"注释/文案不得绕过"重写。
全仓复查补充修复：`verify-remote-ssh.mjs` server root、安装器日志文件名与
DetailPrint 前缀（`OpenZWork-installer.log` 等，日志逐次新建无双读需求）、约 34 个
测试/夹具文件中 home 作用域的 `.zcode/cli|v2` 陈旧路径（App 与 CLI 实际读写
`.openzwork`，原夹具在断言永不存在的路径）。保留：负向断言、项目级 `.zcode/**`、
进程命令行样本数据、历史行内路径。adapters 测试套件存在与路径无关的既有失败
（26 项，净化前 CUA 迁移断言等，未接入 CI），另列维护任务不在本 PR 处理。

Windows extended 分片上 `dataDirectoryTrueMigration` 与 relocation contract 两个
真实 CLI 迁移测试因 runner 冷启动超过全局 30s 测试超时而抖动失败（超时非断言），
两个用例补显式 180s 上限；macOS/Linux 与本地套件不受影响。

评审修正（同日）：安装器嵌套数据目录检测的 `.openzwork` 检查插在 `.zcode` 未命中即
跳子目录遍历之后，属不可达死代码——无 ownership manifest 且安装目录仅含 `.openzwork`
数据的升级会漏过全目录清理保护，已重构为双名并列检测并以结构测试锁定可达顺序。
卸载器日志跨版本归并（旧卸载器写编译期旧名，新安装器清理旧名、回放时归并到新名）。
E2E 运行时根与 `desktop-app` 的 DEFAULT_WORKSPACE 统一派生自同一工作区名常量，
helper 写入目录与 Agent cwd 分叉以单测锁定。NSIS 分支可达性无法被编译测试覆盖，
新增 `windowsInstallerNshStructure.test.ts` 结构断言守住上述三处控制流。

复审二轮修正：E2E 路径回归首版在同盘时经 `relative()` 反算绕回原文件（假绿）、
Windows 跨盘（C:/D:）拼出非法路径——已改为同一临时 HOME + replay 固定相对路径读取；
卸载器日志归并首版被 Reset 的 `w` 模式空文件挡住（"文件存在"≠"已写入"），改为按
内容长度判定；wdio 固定 cwd 夹具与 mcp 失败夹具的工作区名并入同一常量来源，VP28
历史夹具保留旧名并以 `legacySeedWorkspaceRoot` 匹配等待路径。

消费端复查：默认工作区改名后仍有 7 个 E2E 文件共 12 处执行引用（项目选择器、
分组名/详情断言、按钮文案等待、本地项目切换路径）沿用旧名——全部改为派生自
`E2E_AGENT_WORKSPACE_NAME`；`ZCodeProjectB`/`ZCodeProjectClosed` 等独立命名测试目录
与 VP28 历史播种不在其列。教训：常量改名必须按消费端文本（选择器/文案/testid）
补扫，路径构造扫描抓不到字符串形态的名称引用。

## 受管 worktree 根目录（2026-11-14，v3.18.0 合并移植）

上游 v3.18.0 新增受管 worktree 功能（`docs/git/worktree.md`，上游文档），其受管根
原始定义为 `<数据根目录>/.zcode/worktrees`（`packages/shared/src/managed-worktree/layout.ts`
的 `MANAGED_WORKTREE_HOME_SEGMENTS`）。该落点在用户主目录下创建 `.zcode` 一级目录，
违反上述核心不变量（用户级数据必须落 `{base}/.openzwork`），属上游代码在 OpenZWork
的合并移植缺陷，非上游原生 bug。处置：

- `MANAGED_WORKTREE_HOME_SEGMENTS` 派生自 `OPENZWORK_DATA_DIR_NAME`：
  `<dataBaseDir>/.openzwork/worktrees`；生产调用方（Host gitWorktreeRepo、trust-identity
  resolver、CLI config-factory）与测试断言同源更新。
- 受管 worktree 是 v3.18.0 新能力，OpenZWork 此前无既有 worktree 数据落点，故无迁移
  负担；上游文档 §6.3 保持原作者原文，OpenZWork 差异以本节为准。
- 归属判定（trust identity、removed-worktree 分类）随常量同源，不引入第二份路径真相。

## 失败语义与验收

- 违反核心不变量 = 隔离破洞（设计稿 A 类），按"必须清零"处理，不算可兜底缺陷。
- 结构断言：`tests/private-cleanup/cleanup.test.cjs` 的 WP-03 块——按 **git 追踪清单**做
  全仓文本扫描（`ts/tsx/js/jsx/mjs/cjs/json/md/sh/yaml`，新增目录自动入列），用户级
  `.zcode` 引用（`~/.zcode`、`$HOME/.zcode`；`.zcode` 后不得再跟字母或连字符，排除
  `.zcode-dev-home` 等恰好同前缀的其他目录名）在豁免清单之外必须为 0；并正查关键落点
  （REMOTE_BASE 同源、installer 默认目录、全局 workflows 常量派生、内置技能全局目录说明
  必须与 `SAVED_WORKFLOW_GLOBAL_DIR` 一致）。
- CI 行为测试（`tests/private-cleanup/identity-paths.test.ts`）：在临时 HOME 下执行由
  `connect.ts` 生成的 shell 命令，核对实际可执行路径与注入的运行根；执行 wrapper 的兜底
  分支；以临时目录保存、列出并读回全局 saved workflow——HOME 内**预置旧根工作流**
  （旧根独有 + 与新根同名各一份），验证它们不被列出、不被解析、逐字节不变，同时证明
  不读且不写旧用户根。测试必须在内层 Agent workspace 构建之后运行，以使用实际
  contracts/core 导出。
- 本地 UAT（`tests/private-cleanup/remote-chain-local.test.ts`，CI 同跑）：真实 esbuild
  产物 zcode-server.cjs 从部署落位启动、完成 zcode-hello/ack 握手并物化配置到
  `.openzwork/v2`；真实 `LocalUploadAssetInstaller.installFile` 走完 staging→chmod→mv
  链；真实 install.sh 默认装到 `.openzwork/runtime` 并接好 bin 命令。三者都断言旧根
  `.zcode` 从未创建。传输层用本地 /bin/sh 后端替换 SSH/WSL/Docker；随包 agent 运行时
  与发行包内真实 CLI 负载（UAT 用 stub）不在其列。子进程一律用最小净化 env，防宿主
  （官方 App 终端）注入的 `ZCODE_DATA_BASE_DIR` 等变量把数据根吸回官方目录。
- 行为断言：`packages/services/test/paths-isolation.test.ts` 断言数据根解析为
  `.openzwork` 且非 `.zcode`。上述临时 HOME 测试不等于 SSH/WSL/Docker 实机连接或安装包 UAT。

## Desktop 子进程数据根对齐（2026-09-30）

- **唯一所有者**：Desktop Main 已选定的 `getDataBaseDir()`；Host、调度器、存储预备 Worker
  和本地 Agent 只继承 Main 构造的环境，不另行选择桌面持久化目录。
- `buildHostProcessEnv` 无条件下发 `ZCODE_DATA_BASE_DIR = dataBaseDir`、
  `ZCODE_STORAGE_DIR = join(dataBaseDir, OPENZWORK_DATA_DIR_NAME)` 和
  `ZCODE_SESSION_DB_PATH = join(storageRoot, "cli", "db", "db.sqlite")`，清除继承的旧
  `ZCODE_SESSION_DB` 别名。不能仅注入 storage.dir，留下独立默认的 sessionDbPath。
- Desktop 环境中这三个值覆盖 shell、dotenv 与 CLI 配置文件中的存储字段，避免界面与
  Agent 双根；直接启动 CLI 的 env > config > default 优先级不变。用户配置文件和
  `setting.json` 的既有固定 HOME 位置不变，远端机器不接收本机数据路径。
- **迁移边界**：本修复不自动搬迁旧默认根的新记忆或数据库、不合并两份会话库；已有
  数据保留原位。切换目录沿用既有 Desktop 数据目录复制与重启流程。

```text
Desktop setting.json → Main getDataBaseDir（唯一所有者）
  └─ buildHostProcessEnv → Local Host / scheduler
       ├─ services memory catalog → 同一根（只读投影）
       ├─ prepare-storage Worker → 同一 sessionDbPath
       └─ Agent config env → storage.dir / sessionDbPath → 记忆读写与会话持久化
```

## 新增回归验收

- `packages/services/test/home-resource-isolation.test.ts`：临时 HOME 中预置合法旧技能、旧命令
  与新根资源，CLI 发现/加载与设置页列表不读旧根；HOME 含 `.git`、子目录、等价路径均
  不放行 HOME；普通项目兼容资源仍可用，旧文件逐字节不变，HOME 项目命令创建被拒绝。
- `packages/services/test/desktop-agent-storage.test.ts`：执行真实 `buildHostProcessEnv`
  （Electron app API 替换为 Node 测试宿主，services/node 边界转导出真实 paths 模块，
  未使用的 SSH 列表入口禁止调用），经真实 CLI 配置解析，验证默认与自定义根、冲突
  shell/dotenv/config 值和 DB 别名；两个真实 Node 子进程继承此环境并解析到同一根，
  但不替代真正的 prepare-storage Worker 或 Agent runtime 启动。真实文件系统记忆文件
  由 CLI 根定位并经 services catalog 与 recall 读取，重载后仍是同一文件；远端 env
  过滤器不转发本机路径。
- 子进程脚本的 ESM 模块说明符必须由 `pathToFileURL(configModule).href` 生成，Windows 盘符、空格与特殊字符不能被误当作 URL 协议或片段；配置与 cwd 仍使用普通文件系统路径。该用例在 Windows CI 执行，不新增平台 skip。
- 定向自动化不等同于真实 Electron 重启、安装包、SSH/WSL/Docker 或模型请求验收。

### 2026-09-30 本地验证记录

- 两个新增测试文件共 9 项通过；修复前的 HOME 隔离与 Desktop 目录对齐场景先确认失败。
- `pnpm test`：services 53 项、UI 16 项通过；`identity-paths.test.ts` 3 项通过；
  `cleanup.test.cjs` 39 项通过。
- `pnpm typecheck`、根 `pnpm lint`、`pnpm architecture:check --changed` 通过；
  CLI adapters 类型检查与本次两个 roots 文件的定向 Lint 通过。
- 扩展检查未全绿：CLI adapters 全包 Lint 有 23 个既有错误；Desktop Main 单独类型
  检查有 73 个错误。用 TypeScript Compiler API 在内存中替换回 HEAD 的 desktopRuntimeEnv
  后，前后错误集合相同（73 项、零新增），未恢复或修改工作树以进行基线对照。

### 2026-10-03 子进程导入路径修复

- Desktop 存储测试生成的 ESM import 改为 file URL，消除 Windows 盘符被识别成协议的问题，不修改普通配置路径与 cwd，不跳过 Windows。
- Node 24.14.0 的 macOS 定向 Desktop 存储测试 4/4，完整包测试 services 79/79、UI 16/16；真实 Windows runner 验证尚未执行。
- 全部未跟踪文件用临时索引纳入私有化结构扫描后 39/39。Computer Use 文档已独立撤回旧方案并区分工程归属，本轮保留现有内容，未增加隔离豁免、未恢复 CUA 或引入官方二进制。

## 迁移边界

产品已经发布，必须保护现有 OpenZWork 用户的配置、数据与升级连续性。官方旧数据不自动迁移，
包括旧记忆。远端机上的旧官方 `~/.zcode/server` 不被读取、不被复用、不被覆盖。

## Desktop 显示名称

桌面壳的通用品牌名为 `OpenZWork`，由 `packages/shared/src/productIdentity.ts` 的
`OPENZWORK_APP_NAME` 提供。托盘悬停提示、打开菜单、关于菜单及主窗口默认标题使用该名称。
中文动作显示为“打开 OpenZWork”“关于 OpenZWork”，英文为“Open OpenZWork”“About OpenZWork”。
Windows 与支持托盘的 Linux 共用文案，语言切换后重新构建菜单时仍使用该品牌名。
桌面工作区帮助按钮中的关于菜单复用同一份中英文文案，避免 Renderer 与原生菜单分别维护品牌。

Main 的 `createBrowserWindow` 负责页面加载前的默认原生窗口标题，并保留调用方显式传入
`title` 的接口。桌面入口 HTML 的 `<title>` 同样为 `OpenZWork`：Electron 在加载和重载
页面时会采用页面标题，单独修改安装包的 `productName` 或 Main 的初始标题无法覆盖此阶段。
静态 HTML 不能直接读取 TypeScript 常量，由真实 Electron 用例校验两者一致。

```mermaid
flowchart LR
    Brand[OPENZWORK_APP_NAME] --> Menu[托盘与关于菜单]
    Brand --> Initial[Main 创建窗口时的默认标题]
    Initial --> Native[原生窗口标题 / Windows 任务栏预览]
    HTML[桌面 HTML title: OpenZWork] -->|加载 / 重载| Native
```

验收场景：

| 编号   | 场景                               | 预期                                                                        |
| ------ | ---------------------------------- | --------------------------------------------------------------------------- |
| DPN-01 | Windows / Linux 托盘从中文切到英文 | tooltip 为 OpenZWork；打开与关于菜单采用对应语言，原有命令仍可执行          |
| DPN-02 | 创建桌面主窗口                     | 页面加载前默认标题为 OpenZWork；显式指定的标题仍被透传                      |
| DPN-03 | 启动、重载桌面页面                 | document.title 与原生窗口标题均为 OpenZWork                                 |
| DPN-04 | 打开桌面工作区帮助菜单             | 关于菜单使用对应语言的 OpenZWork 文案                                       |
| DPN-05 | 点击关于菜单，读取实际窗口内容     | 对话框标题及正文指向 OpenZWork，显示真实版本和 ZCode 来源，关闭后回到工作区 |

[桌面产品名称候选用例](../../packages/desktop/test/e2e/desktop-shell/manual-review/pending/desktop-product-name.test.ts)覆盖 DPN-03～DPN-05。DPN-01、DPN-02 需单独验证。Windows 通知区域、任务栏缩略图与已有固定快捷方式的实际显示仍需 Windows 安装包验收。

该候选用例不发送模型请求，使用共享 replay fixture 定向运行：

```bash
ZCODE_E2E_MANUAL_REVIEW=1 \
E2E_PROVIDER_REPLAY_FIXTURE_PATH=packages/desktop/test/e2e/fixtures/upstream/common.json \
  pnpm --filter @zcode/desktop test:e2e -- --spec ./test/e2e/desktop-shell/manual-review/pending/desktop-product-name.test.ts
```

## 2026-10-24 兼容性收口

- 用户配置、全局 AGENTS.md、特调和运行数据继续使用 OpenZWork 自有目录。不增加以官方用户
  配置为基础的 fallback、跨产品 override 或双向同步。内部 `zcode` 命令、`ZCODE_*`、协议与
  migration ID 保留；本产品显示名称使用 OpenZWork。
- 项目配置按已有目录链从外到内读取，同一目录按 `zcode.json`、`.zcode/config.json`、
  `.openzwork/config.json` 顺序叠加；后者保留已发布 fork 的项目配置。同名 MCP 使用最后一份
  完整 server 定义，不拼接来自不同文件的 command/env/headers。同一项目内指向同一实际文件的兼容路径去重，避免重复 Hook 候选。用户 HOME 本身不作为隐式项目来源。
- Desktop 与服务端 MCP 使用相同优先级，保留来源 location。编辑、启停、删除只写回选定来源，
  新建项目条目默认使用 `.zcode/config.json`；已有旧 fork 同名项继续写原文件。删除覆盖项后可见
  其下层原条目，不将删除扩散到其他文件。未知 JSON 字段和 `enabled:false` 必须保留。
- Windows Shell 使用 OpenZWork 正式、Preview、Dev 各自的注册键与名称；不修改或删除旧
  `ZCode.OpenInZCode` 键，避免误伤原版。独立 CLI 使用 `openzwork`。若该名称已由其他安装或符号链接占用，保留原条目并在下载前报错，可用 `OPENZWORK_DIST_BIN_DIR` 选择其他目录。
- 数据根迁移由设置服务保存计划，完整重启后、Host/Agent/调度器启动前执行。复制范围、失败恢复
  和验收见 [数据目录说明](../desktop/configurable-data-directory-openzwork.md)。Main 只编排启动，不修改会话事实。

## 独立 CLI、终端与 Web

独立包的产品名使用 `OPENZWORK_APP_NAME`。发布启动器提供包内发行号，帮助和宽屏侧栏展示产品身份。独立包的 `--version` 输出发行号，`version` 和诊断中的 Agent 版本使用 CLI 构建号。中英文帮助均说明 TUI、单次 prompt、Web 和 stdio 服务的入口。命令示例使用 `openzwork`。`openzwork --web --help` 显示包内产品名、Web 入口与发行号，`openzwork --web --version` 仅输出发行号。

- 安装脚本只在选定命令目录创建 `openzwork`。压缩包保留内部目录 `zcode/`、`bin/zcode.mjs` 及原有下载布局，根启动器为 `openzwork` 和 `openzwork.cmd`。用户在 Shell 脚本中调用本产品时须更新旧命令名。`doctor --json` 的 CLI 标识、`zcode-cli` 进程名和远端 `server/bin/zcode` 不变。
- 原版目录本身是链接时，内部的相对链接以实际所在目录为准。链接目标中途再经过目录链接时，先进入真实目录，再处理后面的 `..`。即使目标末段还未创建，安装器、Server 和设置导入也要按同一个真实位置判定归属。无法确定回退位置时停止操作。冲突时不创建安装目录、控制端点或导入文件，独立项目仍可导入。
- 自托管安装器优先读取 `OPENZWORK_DIST_HOME` 和 `OPENZWORK_DIST_BIN_DIR`，未设置时兼容 `ZCODE_DIST_HOME` 和 `ZCODE_DIST_BIN_DIR`。这两个专用选项仅隔离并存产品的安装位置。相对目录按安装时的工作目录解析。拒绝指入 `~/.zcode` 的目录（包括符号链接）、越界的版本目录和归属不明的 `current`。在下载前检查入口与安装根，切换前再次核对。
- 发行包须包含匹配产品与版本的清单、启动文件、Agent、Web 和服务端入口。先在隔离环境验证 CLI 和 Web 帮助，执行 `--json skills list` 确认插件缓存能初始化且内置技能可用，再切换 `current` 并从命令目录实测入口。重复安装同一版本也须保留可用版本直到验证通过。激活失败恢复原指向，只清理本次创建的文件。
- 升级先校验新命令的归属，再安装运行时并建立新入口。新入口可用后，只移除同目录中指向本安装根、内容完整匹配旧版的 OpenZWork 启动脚本。无标记旧脚本仅认默认的 `~/.openzwork/runtime`，自定义目录中的无标记文件保持原样。外部文件、目录、符号链接以及用户改写的脚本均不得移除。安装失败不得提前移除旧入口。
- 逐项验证干净安装、两种安装顺序、旧版升级、重复安装、新命令冲突、参数转发与失败保留。对照中英文帮助、Web 入口、子命令、TUI 提示及发行说明，确认不会引导用户执行另一款产品。
- 内置 plugin-creator 保留显式 `--cli` 优先。包内验证使用同一包的 Agent 绝对路径；共用缓存里的脚本由当前 CLI 进程通过 `OPENZWORK_CLI_ENTRY` 提供本次入口，不能把上次安装的绝对路径写进缓存。脱离客户端手动运行时只查找 `openzwork`，Windows 使用 `--cli` 指定 JavaScript 入口。打包和更新缓存时只适配指定文件，保留上游技能源文件。用不同的产品入口和带有 `zcode` 的 PATH 验证选路。验证脚本作为入口运行时必须执行校验，Windows 短路径、目录链接与保留链接的启动方式都要覆盖。作为模块导入时不得触发命令。

TUI 启动画面和空会话使用单行产品名。无可选模型时显示当前进程实际采用的个人模型配置路径与配置方法，`/model` 的空列表按当前界面语言提示。终端分栏或使用中文时，路径可折行，提示保持在输入框上方。发行验收分开断言输入就绪和产品身份。Web 启动消息、初始页面和连接后的标签页使用同一品牌。
