# Zbot 个人工作助理

Zbot 是你在 OpenZWork 里的个人 agent，原生功能，默认开启，可以在设置里关闭。查资料、读代码和文档、整理、写文档这类事它在自己的对话里做；改项目代码时交给那个项目里的会话并跟进结果；它也能按你的要求新建、续办、读取、中断、改名、归档、置顶或打开本机的其他对话，包括小 bot 的会话。Host 保存名册、委托与助理设置，桌面和网页远控共用这份数据。

## 使用

1. Zbot 默认开启，侧栏有 **Zbot** 入口。不需要时在 **设置 → Zbot** 关闭。
2. 点击 Zbot 打开面板。第一次使用时在面板里写下交给 Zbot 的第一件事并发送，Zbot 在自己的专属项目中建立助理会话并打开它。之后点「打开对话」回到这条会话，输入、查看回复、处理助理自己的审批与普通会话相同。
3. 查资料、整理、写文档这类事 Zbot 自己做，文件写在它的专属项目里。要改项目代码时，它交给那个项目里的会话：先找已有的相关会话续办，没有合适的才新建。面板的「委托」列出每次交出去的工作的状态和交付预览；可以引用某次交付要求修改。
4. 面板的「待处理」列出委托目标和其他本机会话中等待审批、回答或登录的事项，点「打开会话」到原会话处理。
5. 面板的「资料」可以填写助理的称呼、岗位要求和补充记忆，保存后下一条消息开始使用。
6. 面板的「模型」可以为助理分别选择对话、后台记忆和上下文压缩总结的模型与思考强度，或继承桌面默认模型和全局设置，见[助理的模型](#助理的模型)。
7. 在「自动汇报」开启进展汇报后，助理在自己的会话里汇总委托的状态变化。这里可以调整汇报和定时共用的每日轮次上限、定时最短间隔，并查看今日用量和跳过记录。

在 **设置 → Zbot** 关闭后，侧栏入口隐藏，委托跟进、自动汇报和助理定时停止；助理会话作为普通会话保留。重新开启后沿用原会话和委托记录。桌面和配对网页都可以切换这个开关。

### 从飞书或 Lark 唤起

在 Bots 设置启用私聊 Bot 并绑定本人账号，私聊中用 `/workspace` 选择 Zbot 项目、`/task` 选择助理会话。桌面运行期间，私聊消息进入同一个助理会话，助理的回复同步到私聊。绑定、收件人和模型沿用 Bots 对普通会话的规则。

## 组成与状态所有者

| 内容                                         | 所有者                                                        | 存放位置                                            |
| -------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- |
| 助理名册、核心会话、委托、助理资料与模型设置 | Host 的 Zbot 服务                                             | `~/.openzwork/v2/zbot.sqlite`，使用 Zbot 自己的迁移 |
| 会话、回合、审批、普通提问                   | 上游会话服务与 CLI                                            | 原位置                                              |
| 助理专属工作区、岗位模板、资料文件           | Zbot 服务写入，插件 Hook 只读资料文件                         | `~/.openzwork/zbot/assistants/<助理>/`              |
| 是否启用                                     | 随包插件的用户级启用状态，默认开启；只由 **设置 → Zbot** 写入 | 插件配置                                            |
| 项目记忆                                     | CLI 设备记忆                                                  | 原位置                                              |

- Host 只依据 Zbot 服务自己的数据和插件启用状态判断，不读插件私有文件。
- 随包插件不运行扩展进程，携带岗位模板（`templates/AGENTS.md`）和注入资料的 `UserPromptSubmit` Hook，它的启用状态就是 Zbot 的开关。插件市场和设置里的插件列表不显示 Zbot，开关只在 **设置 → Zbot**。
- 设置页的开关经 Zbot 服务写入插件的用户级启用状态，写入后服务重新读取状态并通知界面。
- Zbot 服务只在桌面本机 Host 运行。网页远控经已配对桌面的 attachment 使用同一服务。

下图是各部分的关系，各条线的事件顺序见后面对应章节。

```mermaid
flowchart LR
    UI["原生 Zbot 面板（桌面、网页远控）"] --> Z["Host Zbot 服务"]
    Z --> DB[("zbot.sqlite")]
    Z -- 写岗位模板与资料 --> W["助理专属工作区"]
    W -. 插件 Hook 每轮附加资料 .-> B
    subgraph CLI["CLI 会话"]
        B["核心助理会话"]
        C["小 bot 会话"]
        T["项目会话"]
    end
    B -- 会话工具派工 --> AC["Host AppControl"]
    B -. 普通审批前查询派工许可 .-> Z
    AC -- 提交 --> B
    AC -- 提交 --> C
    AC -- 提交 --> T
    AC -. 会话写回执，记录委托 .-> Z
    Z -- 客户端身份：创建核心会话、等待命令、读取答复、提交汇报与返工 --> AC
    A["自动化服务"] -. 助理计划提交前核对名册、间隔与额度 .-> Z
    Bots["BotsService 私聊"] --> B
```

## 小 bot

本人可以从桌面或配对网页的「小 bot」创建专项助理，填写名称与岗位，选择本机项目目录和对话模型。每位小 bot 拥有一个专属项目和一条普通会话，创建时不发送首条消息。本人可直接打开对话、在原会话处理审批或让核心助理向它派工。每份名册最多 10 位小 bot，每位最多 8 个附加目录，读写沿用会话权限。

只有核心助理派工和控制其他对话。Zbot 启用期间，小 bot 会话新建、分叉会话，或对其他会话续办、中断、改名、归档、置顶时，Host 在提交前拒绝该命令，不创建会话、不记录委托；它对自己的会话照常操作。小 bot 需要其他项目动手时在回复里说明，由本人或核心助理派工。读取和打开其他会话不受影响。逐次审批模式下，这次调用先出现普通审批卡，批准后才被拒绝。Zbot 停用后，小 bot 会话按普通会话处理。

小 bot 默认跟随核心助理的对话模型和思考强度，也可继承桌面默认或单独指定。后台记忆和压缩可分别继承全局、使用自己的对话模型或自定义。在同一面板编辑该助理的资料和记忆，保存时核对修订号。「查看记忆」打开原生记忆设置。

```mermaid
sequenceDiagram
    actor U as 本人
    participant Z as 本机 Zbot
    participant P as 项目与会话服务
    participant A as 自动化服务
    U->>Z: 创建小 bot、岗位和附加目录
    Z->>Z: 预留名册与创建请求
    Z->>P: 准备专属工作区并幂等建立普通会话
    P-->>Z: 持久会话 ID
    Z-->>U: 打开本人可直接对话的会话
    U->>Z: 确认移除小 bot
    Z->>Z: 停止接纳新的自动任务和派工授权
    Z->>A: 暂停该会话的绑定计划
    Z-->>U: 移出名册，原会话保留
```

设备重启或创建回执中断后，沿用同一创建身份重试。移除默认保留会话和目录；本人可另行勾选删除这个 bot 的专属目录，所选项目目录始终由原项目管理。

## 助理定时

助理可用会话内的定时工具创建、修改和暂停绑定自己会话的计划。新建或修改频率时按设置的最短间隔收窄，保留原有工作日和时段。自动化服务返回生效的规则与下次运行时间。默认最短间隔 15 分钟，可设为 1 至 200 分钟。修改设置后，已存在的计划在下一次派发时按新间隔检查。

```mermaid
sequenceDiagram
    participant A as 自动化服务与调度器
    participant H as 已解析目标的本机 Host
    participant Z as Zbot 名册和每日额度
    participant C as 目标会话
    A->>H: 计划、runId、预定时刻和目标
    H->>Z: 核对来源、工作区、助理会话和启用状态
    H->>Z: 提交前检查同一计划的预定时刻间隔与当日额度
    alt 本次跳过
        H-->>A: 原因
        A->>A: 写运行历史并推进排期
    else 放行
        H->>C: 以原 runId 提交
        H->>Z: 明确拒绝退还本次预占，接纳未知保留
        H-->>A: 派发结果
    end
```

普通项目和远程 Host 沿用原有定时派发。本人在助理计划上点「立即运行」时复核归属与启用状态，手动运行不消耗额度、不改变定时间隔。定时与自动汇报按设备当地日期共用额度，同一 runId 跨窗口或跨日重试只计一次。间隔按同一计划已提交的预定时刻比较。跳过后，一次性计划结束，周期计划保留下次排期，已暂停的计划保持暂停。迟到的回执只处理对应的运行。

## 核心会话

- Zbot 默认开启，但只有发出第一条消息、打开资料或模型时才建立专属工作区和「Zbot」项目；只开着 Zbot、读取总览不会建立。
- 专属工作区每个进程准备一次：建立目录、写入助理标记 `.zbot/assistant.json`、岗位模板只在缺少时写入（之后保留用户编辑），并按目录登记为「Zbot」项目。
- 还没有核心会话时，本人在面板发出的第一条消息由 Zbot 服务以 Zbot 客户端身份在专属项目中创建会话，会话 ID 当场记录。同一请求 ID 重试只创建一条。
- 核心会话一旦记录就固定。只有查询确认原会话已删除时才释放绑定，下一条消息重新创建；查询失败或来源不可用不释放。

## 派工授权

本人在桌面 Zbot 面板的「派工授权」选择一个本机项目，可设置截止日期。在普通 build 模式下，该助理可以向该项目创建会话或向其中的会话发送工作。授权随助理会话绑定，项目归属取提交时的本机项目目录。中断、归档和审批使用既有权限流程。明确拒绝、强制询问、逐次审批和计划模式继续按原规则执行。

授权写入独立的桌面控制通道。SQLite 行保存来源、目标和有效期，Host 以专用凭据签名。撤销需要本人确认，撤销后再次派工恢复原有审批。网页远控可使用助理会话，授权在本机桌面管理。

```mermaid
sequenceDiagram
    actor U as 本人
    participant D as 桌面原生设置
    participant H as 本机 Host
    participant C as 助理 CLI
    participant T as 目标会话
    U->>D: 选择目标和期限
    D->>H: 保存授权
    C->>H: 工具调用需要普通审批，询问本次许可
    H-->>C: 有效授权对应的调用凭证，或交回原审批
    C->>H: 提交实际工具输入
    H->>H: 复核当前授权、来源、目标、连接和本次调用
    H->>T: 通过后提交
```

## 派工与跟进

```mermaid
sequenceDiagram
    actor U as 本人
    participant B as 助理会话
    participant A as Host AppControl
    participant Z as Zbot 服务
    participant T as 目标会话
    U->>B: 交办
    B->>A: CreateSession / SendToSession
    A->>T: 按目标权限提交
    T-->>A: 接纳回执与命令 ID
    A-->>Z: 记录委托（调用方、目标、命令 ID）
    A-->>B: 工具结果
    Z->>A: 按命令 ID 等待
    A-->>Z: 完成、待处理、失败或中断
    Z-->>U: 面板更新
```

- 提交前，Zbot 启用时，名册中小 bot 会话发起的 `createSession`、`forkSession`，以及目标不是它自己会话的 `sendToSession`、`interruptSession`、`renameSession`、`setSessionArchived`、`setSessionPinned` 以 `forbidden` 拒绝，命令不执行。
- 委托在 AppControl 用例层收到回执时记录：调用方是名册中的会话，命令是 `createSession` 或 `sendToSession`，回执为已接纳或接纳未知且带有命令 ID。被拒绝的命令不记录。Zbot 不扫描对话历史。
- 委托按目标来源、目标会话和命令 ID 唯一，同一命令的重复回执只记一次。重启后，未结束的委托按命令 ID 重新等待。
- 委托的完成、失败和中断以该命令的操作快照为准；会话空闲、归档或暂时查不到都不单独结案。待处理的委托附带审批或提问的说明。
- 跟进每轮先取一次即时快照，随后只等待不在待处理状态的命令；全部待处理时按固定间隔重查。
- 完成时读取目标会话最新一条助理答复作为交付预览，长度有上限。
- 引用交付要求修改时，Zbot 服务以客户端身份向原会话提交，新委托记录原委托作为出处。
- 未结束的委托全部保留；已结束的委托保留最近 200 项。

## 自动汇报与每日额度

自动汇报默认关闭。开启后，Host 将新观察到的委托状态变化与委托记录一同写入 `zbot.sqlite`。普通进展从第一项变化起合并 60 秒，出现需要本人处理的事项时立即发送该批。每批绑定当时的助理会话；关闭汇报会取消尚未发送的批次。之前的委托历史不会补发到新会话。

```mermaid
sequenceDiagram
    participant Z as Host Zbot 服务
    participant D as zbot.sqlite
    participant A as AppControl
    participant S as 助理会话
    Z->>D: 在同一事务中保存委托变化与汇报事件
    Z->>D: 固定批次内容、认领批次、预占一次额度
    Z->>A: 带相同请求 ID 和仅生成文本标记提交
    A->>S: 进入助理会话的输入队列
    A-->>Z: 接纳、拒绝或接纳未知
    Z->>D: 接纳则完成；明确拒绝退回额度；未知保留原批次重试
```

每日额度由设备当地日期划分，默认 50，可设为正整数。本人发送、手动要求返工与刷新面板不计费。跨窗口、跨日重试复用原批次身份与原扣费日；达到上限的批次记录为跳过，面板照常更新。恢复未确定的提交使用同一批次 ID、相同内容及目标；已结束批次保留最近 50 条。每次发送前复核插件、汇报开关和绑定的助理会话。

汇报轮只可生成文字。本人在生成期间插话时，CLI 将该输入留给下一轮，按本人权限处理。已绑定的飞书私聊沿用普通会话的回复同步。

## 待本人处理

- 面板列出委托目标中等待审批或回答的事项，以及本机 Host 其他需要处理的会话（不含助理会话本身）。
- 审批、提问和登录都在原会话处理；面板只提供「打开会话」。助理不能代答或代批。

## 助理资料与记忆

- 资料包含称呼、岗位要求和本人写入的补充记忆。保存时核对读取时的修订号，其他入口已保存的新内容先载入，不覆盖。
- 保存后，Zbot 服务把资料写入专属工作区的 `.zbot/profile.md`。CLI 只在会话启动和压缩时重读 `AGENTS.md`，因此资料由插件 Hook 在每次提交输入时附加。Hook 只在会话项目根带助理标记时注册，普通项目会话不受影响。
- 记忆：岗位模板要求助理按当前会话的设备记忆记住、更正、忘记或列出约定，修改后回读文件并说明位置；设备记忆关闭时说明如何开启。

## 助理的模型

面板的「模型」为每位助理分别设置三种模型。每种可以继承，也可以自定义：选择一个模型，再选择该模型支持的思考强度，新选模型时预选最高档。

| 设置               | 继承选项                                                            |
| ------------------ | ------------------------------------------------------------------- |
| 对话模型           | 继承桌面默认模型（默认）                                            |
| 后台记忆模型       | 继承全局设置（默认，即「设置 → 记忆」中的设置）；使用助理的对话模型 |
| 上下文压缩总结模型 | 同后台记忆模型                                                      |

**对话模型**

- 桌面默认模型指模型设置中的默认模型。自定义的模型仍可用时使用它，档位不属于该模型时用该模型的最高档；模型不可用时使用桌面默认模型。
- 这个模型在三个时机交给助理会话：创建助理会话时直接按它创建；修改设置，或继承的桌面默认模型变化时，会话已加载就立即切换，未加载则在会话下次加载时切换。切换会在会话中留下模型变化标记。
- Zbot 服务在名册中记录已交给会话的模型，同一模型只交一次。在会话界面或 Bots 私聊中手动切换的模型保留到 Zbot 下一次交出不同的模型为止。
- 会话界面开着时，输入框没有另选模型就跟随会话的新模型；已另选的保留到发送。这条规则对所有会话生效，Bots 私聊或另一个客户端切换模型时相同。
- 以下情况会推迟或跳过切换：会话正在加载时保存，要等下一次保存、桌面默认模型变化或会话加载；加载时交出的模型即记为已交出，CLI 切换失败只记录日志，同一设置不再重试；没有在模型设置中指定默认模型时，桌面默认模型是自动选出的模型，增删模型服务商可能改变它，助理会话随之切换。

**后台记忆与上下文压缩**

- Host 在助理工作区的会话加载时解析，覆盖全局设置：继承全局设置时与普通会话相同；使用对话模型时等同全局设置的「继承会话模型」；自定义时使用所选模型与档位。修改后在会话下次加载时生效。
- 执行时的档位校验和模型不可用时的回退见[后台记忆与上下文压缩的模型](auxiliary-models-openzwork.md)。

```mermaid
sequenceDiagram
    participant P as Zbot 面板
    participant Z as Zbot 服务
    participant A as Host
    participant C as CLI 助理会话
    P->>Z: 保存模型设置
    Z->>Z: 计算对话模型（自定义或桌面默认）
    alt 会话已加载
        Z->>A: 切换会话模型
        A->>C: switchModelConfig
        Z->>Z: 记录已交出的模型
    else 会话未加载
        C->>A: 加载时请求运行时偏好
        A->>Z: 解析助理会话的模型
        Z-->>A: 待交出的对话模型、记忆与压缩模型
        Z->>Z: 记录已交出的模型
        A-->>C: 运行时偏好
        C->>C: 恢复后切换到该模型
    end
```

## 界面

- 桌面和网页远控使用同一组原生组件，遵守 `DESIGN.md`，随主题和界面语言切换。
- **设置 → Zbot** 是 Zbot 的设置分区，目前提供启用开关，桌面和网页远控都显示。
- 启用 Zbot 后，侧栏入口显示待处理数量。面板可打开小 bot，查看待处理事项和委托，编辑资料、模型与自动汇报设置。本机桌面另外提供派工授权。
- 打开会话复用自动化页的跨项目导航：激活或打开会话所在工作区，再选中会话。

## 上游接入点

按用途列出改动的上游位置，CLI 路径相对 `apps/zcode-cli/packages/`。逐个文件的清单见台账 OZ-F015 的 `hooks`，`pnpm openzwork:scan --entries` 给出其中改动的文件数和增删行数。

| 用途               | 上游位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 装配与服务暴露     | `packages/services/src/node.ts`：桌面本机 Host 创建 Zbot，包装 AppControl 观察会话写回执，注册服务；`packages/services/src/index.ts`、`accessor.ts`、`collection.ts`；`packages/client/src/remoteServiceAccess.ts`；`packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts`：网页远控白名单                                                                                                                                                                                    |
| 原生入口与文案     | `packages/ui/src/project-sidebar/`（`ProjectSidebarNavigation.tsx`、`module.ts`）；`packages/ui/src/i18n/locales/`；`architecture-policy.yaml` 登记模块                                                                                                                                                                                                                                                                                                                             |
| 设置开关           | 设置分区 `packages/ui/src/lib/settingsNavigation.ts`、`packages/ui/src/settings/settingsPageConfig.ts`、`packages/ui/src/SettingsPage.tsx`、`packages/ui/src/settings-search/settingsSearchIndex.ts`；默认开启 `bootstrap/src/app/official-plugin-definitions.ts`、`packages/shared/src/plugin-marketplaces.ts`；不进插件市场和插件列表 `packages/shared/src/plugin-store-visibility.ts`、`packages/ui/src/settings/pluginCapabilityProjection.ts`                                  |
| 资料 Hook          | CLI 插件发现 `adapters/src/plugins/index.ts`；Hook 执行链 `core/src/hooks/`、`core/src/runtime/helpers/runtime-tools.ts`、`contracts/src/hooks/index.ts`                                                                                                                                                                                                                                                                                                                            |
| 仅生成文字的汇报轮 | CLI `core/src/runtime/`（`types.ts`、`methods/model.ts`、`turn-loop-state.ts`、`turn-model-step.ts`、`turn-stop.ts`）；`packages/shared/src/zcode-protocol-v4/input-intent.ts`；`packages/session-control/src/contract/app.ts`、`packages/services/src/app-control/execution.ts`                                                                                                                                                                                                    |
| 派工授权           | CLI `core/src/tool/executor/`（`permission-flow.ts`、`call-runner.ts`）、`core/src/tool/types.ts`、`core/src/tool/session-control/index.ts`、`bootstrap/src/session-control/`；Host 反向 RPC `packages/services/src/app-control/`（`reverseRpc.ts`、`contract.ts`、`index.ts`）；协议 `packages/shared/src/app-control/contract.ts`、`packages/shared/src/zcode-protocol/index.ts`、`packages/session-control/src/contract/common.ts`；签名密钥 `packages/services/src/credential/` |
| 助理定时           | `packages/services/src/session/automationService.ts`：创建和修改时收窄频率；`automationRepo.ts`：跳过写入运行历史；`packages/services/src/zcode-agent/zcodeAgentService.ts` 传入收窄端口；桌面调度 `packages/desktop/src/scheduler/`、`main/desktopCronScheduler.ts`、`main/desktopHostProcess.ts`、`host/index.ts`；`packages/shared/src/validation.ts`；运行历史文案 `packages/ui/src/settings/AutomationEditView.tsx`                                                            |
| 助理的模型         | `zcodeAgentService.ts`：运行时偏好拿到请求的会话与工作区；`packages/shared/src/zcode-protocol/index.ts` 与 CLI `bootstrap/src/zcode-protocol/server-operations.ts`、`server-types.ts`：待交出的会话模型；`packages/session-control/src/contract/app.ts`、`packages/services/src/app-control/execution.ts`：新建会话指定思考档位；`packages/ui/src/v4/composer/useDraftConfigControl.ts`：输入框跟随会话模型                                                                         |
| 随包与打包         | `bootstrap/src/app/official-plugin-definitions.ts`、`cli/scripts/sea-official-plugin-assets.mjs`、`packages/desktop/scripts/prepare-agent-node-bundle.mjs`、`scripts/build-desktop-agent-cli.mjs`、`packages/server/src/remote/zcodeAgentOfficialPluginAssets.ts`                                                                                                                                                                                                                   |
| 测试接线           | `packages/desktop/wdio.conf.ts`、`packages/desktop/test/e2e/helpers/web-remote-control-auth-gate-fixture.ts`、CLI `cli/tests/build-sea.test.mjs`、`bootstrap/tests/v4-extension-input-source.test.ts`                                                                                                                                                                                                                                                                               |

自有代码在 `packages/services/src/zbot-openzwork/`、`packages/ui/src/zbot-openzwork/`、插件包和带 `-openzwork` 后缀的文件中。

## 不提供

- 命令行入口、本机独立浏览器面板和桌面关闭时从飞书唤起。
- 助理代答其他会话的提问或代批审批。
- 早期插件版 Zbot 的数据不会被接管，原助理会话作为普通会话保留。

## 验收

| 编号  | 场景                                                                   | 可观察结果                                                                                                                                                  |
| ----- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZB-01 | 新装后打开、发送第一条消息、重启、在设置里关闭再打开                   | 默认开启，插件市场和插件列表不显示 Zbot；发第一条消息前没有「Zbot」项目，第一条消息只创建一条助理会话；关闭时侧栏入口隐藏；重启和重新开启后沿用原会话与委托 |
| ZB-02 | 助理新建和续办项目会话，其中一次被拒绝                                 | 已接纳的两次分别成为委托；被拒绝的不出现；普通会话的派工不记录                                                                                              |
| ZB-03 | 目标完成、失败、需要审批、断线、重启                                   | 面板显示对应命令的事实；待处理附说明；重启后继续跟进且不重复派工                                                                                            |
| ZB-04 | 引用完成的交付要求修改                                                 | 原会话收到修改要求；新委托带原委托出处并继续跟进                                                                                                            |
| ZB-05 | 多个会话出现提问和审批                                                 | 待处理列表列出这些会话，点击打开原会话                                                                                                                      |
| ZB-06 | 修改资料，两处同时保存                                                 | 下一条消息带新资料；过期修订提示冲突并载入最新内容；普通项目会话不注入                                                                                      |
| ZB-07 | 删除助理会话后再打开 Zbot                                              | 确认删除后面板回到第一条消息输入；查询失败时保留原会话                                                                                                      |
| ZB-08 | 网页远控打开 Zbot                                                      | 与桌面显示同一会话、委托与资料                                                                                                                              |
| ZB-09 | 480 与 900 宽、浅色与深色、中英文                                      | 无横向滚动；文案、控件和颜色随主题与语言切换                                                                                                                |
| ZB-10 | 长委托历史、重复启停                                                   | 已结束委托保留 200 项；停用后跟进与订阅释放                                                                                                                 |
| ZB-11 | 首次发送前设好自定义对话模型与档位                                     | 新建的助理会话第一轮就使用所选模型与档位                                                                                                                    |
| ZB-12 | 会话已打开时修改对话模型，再在会话界面切换另一模型                     | 会话立即切到所选模型并出现切换标记；界面切换保留到下一次修改设置                                                                                            |
| ZB-13 | 会话未加载时修改对话模型，重启后打开助理会话；再重启一次               | 打开后使用新模型；第二次重启不再切换                                                                                                                        |
| ZB-14 | 对话模型继承桌面默认，修改默认模型                                     | 助理会话切到新的默认模型                                                                                                                                    |
| ZB-15 | 记忆、压缩分别选继承全局、使用对话模型、自定义，会话重新加载后各触发   | 助理会话按所选请求；普通会话仍按全局设置                                                                                                                    |
| ZB-16 | 助理会话开着且输入框未另选时修改对话模型，随即发送；另选模型后再修改   | 发送使用新模型；另选的模型保留并用于发送                                                                                                                    |
| ZB-17 | 开启汇报，多次委托进展后出现待处理事项，在汇报中途插话                 | 普通进展按 60 秒合批，待处理立即触发，插话在下一轮使用本人工具                                                                                              |
| ZB-18 | 两个 Host 看到同一次变化，或发送后回执丢失并重启                       | 持久化同一批次，恢复时复用请求 ID、正文和目标，只占一次额度                                                                                                 |
| ZB-19 | 调低限额、跨日、明确拒绝或关闭汇报                                     | 超额只更新面板，拒绝退回预占，次日恢复额度，停用期间不发送                                                                                                  |
| ZB-20 | 助理创建或修改高频定时，在桌面修改间隔、网页查看                       | 返回实际频率和下次时间，保留工作日与时段，两端显示同一设置                                                                                                  |
| ZB-21 | 定时与汇报竞争最后一轮，手动立即运行，跨日重试                         | 共享上限，手动免计，拒绝退款，未知接纳保留，按预定时刻比较间隔                                                                                              |
| ZB-22 | 同名远程会话、停用助理、跳过一次性或周期计划、旧认领迟到               | 只对名册中的本机会话放行或跳过，运行历史和下一次认领各自正确                                                                                                |
| ZB-23 | 桌面在一条助理会话为本机项目授权、撤销或设置有效期                     | 项目内新建与续办能使用授权，目标移出项目、过期或撤销后需重新确认                                                                                            |
| ZB-24 | 明确拒绝、强制询问、逐次审批、远端同名、替换授权行、派工途中撤销       | 保留更严格的权限判断，失效的许可在实际提交前被拒绝                                                                                                          |
| ZB-25 | 创建两个小 bot、从桌面与配对网页打开                                   | 各有独立会话与资料，只接收选择的附加目录，重试沿用同一会话                                                                                                  |
| ZB-26 | 小 bot 继承核心对话模型后修改核心设置，或在小 bot 选择自定义模型与档位 | 跟随的会话同步，单独指定的会话保留自己的选择，后台模型按各自设置                                                                                            |
| ZB-27 | 核心向小 bot 转交工作，对方提问；随后确认移除                          | 跟进归发起者，审批留在目标会话，绑定计划暂停，历史会话仍可访问                                                                                              |
| ZB-28 | 小 bot 会话新建、续办或中断、改名、归档其他会话；停用 Zbot 后再试      | 启用时命令在提交前被拒绝并提示交给核心助理，目标不创建、不记委托；操作自己的会话照常；停用后按普通会话执行                                                  |
