# 本地首次引导偏好规格

- 范围：桌面 / Web 共用的 occupation onboarding 首次展示、保存与关闭行为。
- 状态：净化后本地偏好规则；供 E1 本地 Memory 默认值与 WP-E7 Bot 渠道边界复用。

## 产品规则与状态所有者

1. 首次引导只负责把职业和用户选择的本地偏好写入既有本地设置；不创建独立 onboarding 记录文件。界面模式维持既有 `zcode-interface-mode` 本地存储与跨窗口广播所有者，不由引导复制为第二个 AppSettings 字段。
2. `AppSettings` 是职业（`onboardingOccupation`）、Memory 开关（`memoryEnabled`）、主动推荐开关（`proactiveSuggestionsEnabled`）和首次引导关闭标记（`occupationOnboardingDismissed`）的唯一持久事实源。引导、设置页和推荐面板均通过 `ISettingService.update` 写该同一设置对象；界面模式仅由既有 store 的 `setInterfaceMode` 持久化。
3. `occupationOnboardingDismissed` 只是本机 UI 去重位，不含 `deviceMid`、`userId`、渠道/账户身份或 `pending/uploaded` 标记；只保存在本地 `~/.openzwork/v2/setting.json`，不添加远端 RPC、账户服务、settings sync、遥测或上传调用。
4. 已有职业设置时不自动重开引导；首次关闭把本地去重位设为 true；完成或跳过均按现有规则保存职业/偏好，并同时设为 true。用户显式从快捷键再次打开时，`requested` 仍优先显示引导，关闭仍只写本机去重位。
5. 旧 `onboarding-record.json` 是未使用的历史文件：新版不解析、不上传、不同步、不自动迁移或删除它。引导保存和关闭只增量更新 `AppSettings` 关联字段，`settingService` 必须保留无关设置键，不得覆盖整个设置对象。用户此前已保存的有效偏好仍以 AppSettings 为准；不得从旧文件恢复设备或用户身份。
6. 既有设置同步仅导入显式选定的 providers / skills / commands / plugins / MCP server 资源（`SettingsSyncCategory`）；不上传、导出或同步 AppSettings、onboarding 标志或第三方 Bot secret。
7. 每次打开引导并取得设置后，按当前职业、偏好和界面模式初始化一次草稿。只要引导仍在展示，刷新设置快照或收到模式广播都保留当前步骤、选择和保存错误。用户主动切换模式仍按原规则更新选项。退出或完成后丢弃草稿，下次打开读取最新已保存值。

## 单一数据路径与事件顺序

```text
OccupationOnboarding / SettingsPage / proactive panel
  → ISettingService.update(AppSettings patch)
  → 本机设置服务原子写 ~/.openzwork/v2/setting.json
  → renderer 刷新本地设置快照
  → onboarding visibility 读取 onboardingOccupation + occupationOnboardingDismissed

OccupationOnboarding / SettingsPage / WorkspaceSidebarFooter
  → setInterfaceMode(interfaceMode)
  → store 写入 zcode-interface-mode 并广播 UI 模式
  （不复制 interfaceMode 到 AppSettings）
```

引导展示只读取当前本地设置，不查询 TaskIndex / task 历史，也不发起 RPC 获取用户或设备身份。远端 Host、relay、conversationTelemetry 不承载该偏好对象。

```mermaid
sequenceDiagram
    participant S as 本地设置与模式 store
    participant U as 引导页
    S-->>U: 打开且设置已就绪，初始化草稿
    U->>U: 选择职业、模式和偏好
    S-->>U: 刷新设置，仍展示时保留草稿
    U->>S: 提交本次选择
    alt 保存失败
        U->>U: 保留选择，在当前步骤提示重试
    else 保存成功
        U->>U: 结束本次引导
    end
```

## 失败语义与验收

- 设置写失败：既有设置更新错误路径仍显示/记录失败；引导关闭的本轮 UI 先隐藏，若去重写入失败，下次启动可重新提示，不创建第二持久化状态。
- 在第二步刷新同值快照或更改回复语言，继续两次跳过后应保留第一步选定的职业，只提交一次。桌面自动化每次点击后确认进入下一步或关闭；回退、停滞和保存错误应指出所在步骤。
- 本地 AppSettings 有 occupation 或 dismissed=true：首次启动不自动弹引导；两者都缺失：展示引导；显式快捷键请求始终可显示。
- 保存 Memory 或主动推荐偏好后，只更新 AppSettings。Settings、Onboarding 和推荐关闭入口对同一值的写入结果一致；无独立 onboarding JSON/RPC。
- 结构扫描确认新逻辑没有 `deviceMid`、`userId`、`uploadState`、`getRecords`、`dismissOnboarding` 或上传/HTTP 客户端依赖。

## 外部 Bot 渠道端点边界（WP-E7）

- 本仓净化禁区里的“官方端点”指 ZCode 官方产品服务域及其登录、套餐、遥测、官方 MCP、商店 CDN、更新链；不含用户显式配置的第三方聊天渠道必需 API。
- Feishu/Lark 的 `accounts.feishu.cn`、`accounts.larksuite.com`、`open.feishu.cn`、`open.larksuite.com`，Telegram Bot API/BotFather 与微信 iLink 端点是 Bot 渠道业务流量目标。域名须在源码中清晰可见；不得混淆或构造隐藏 endpoint。它们不得夹带遥测、统计或应用偏好上报。
- Bot token、Feishu/Lark App Secret 与 Webhook secret 只能通过 host `ICredentialService` 写入本机加密 `credentials.json`（`packages/services/src/credential/credentialService.ts`）；key 使用 `openzwork-` 前缀，Bot JSON 仅保留 secret reference。旧 Bot 引用 `bot:<id>:credential` / `bot:<id>:webhook-secret` 在本地 Bot storage 初始化时复制到新 key，先原子保存新引用，再删除旧 key；复制或 config 保存失败时旧引用仍可用并允许重试，旧 secret 缺失会记录本地 warning 并保留旧引用，旧 key 清理失败仅告警且不回滚新配置。禁止把 secret / Bot 事件上报、settings-sync 或写入 relay；runtime 锁只保存在本机 `.openzwork/v2/bots-runtime-locks`。
- 新建 Bot 默认禁用；用户显式配置渠道凭据并启用后，provider runtime 才连接渠道 API。Bot 偏好配置加载时只调度关闭态，不发 API 请求；扫码注册必须用户显式点击，不得自动注册第三方应用。连接恢复只允许对已启用且已有凭据的 Bot。
- 渠道第三方端点是消息收发和显式注册业务流量，不承载遥测/统计。明确域名包括：Feishu/Lark accounts 注册、open API，Telegram `api.telegram.org` / `t.me/BotFather` 和微信 iLink；不得混淆或动态隐藏 endpoint。
- Feishu/Lark OAuth device-code 应用注册属于渠道厂商的 Bot 应用 onboarding，不是 ZCode 官方用户账号登录；禁止把它扩展为 ZCode 身份/Entitlement、支付或账号配置同步。
- SDK 配置依赖必须与源码动态 import 的 `@larksuiteoapi/node-sdk` version 对齐并写入 `pnpm-lock.yaml`。在依赖 manifest 和 lock specifier/版本一致前，typecheck/release 不能验收通过。
- 合并中 `packages/services/src/node.ts` 的 `hasExistingLocalTask` 不能为 UI onboarding 读 task repo；引导只读取 AppSettings。本 spec 的关闭位只由本地用户动作写入，不以 task 历史创建设备锚点决策记录。

```text
用户点击 Feishu/Lark 扫码 → Bot UI 服务调用渠道 accounts device-code API → 用户扫码授权创建渠道应用
  → polling 取回 App ID/App Secret → host 加密 credential store 存 Secret
  → Bot JSON 保存 credentialRef、disabled 状态
  → 用户显式启用 → 本地 provider runtime 连接渠道 API
  （device-code 注册结果仅在显式流程中暂存于 Bot UI 当前内存，随后由 UI 调用 host `saveBot` / `ICredentialService` 加密写入本机；Bot JSON 只存 credentialRef，secret 不进 settings-sync、遥测或 relay）
```

- Host 在配置锁内基于最新版本执行 Bot 单项修改、删除和凭据清除。其他窗口的独立修改必须保留。存储恢复前的异步操作不能重新写回旧配置。显式整份保存仍覆盖完整配置，并检查恢复代次。
- 同一 Bot 的单项保存、清除凭据和删除按 Bot ID 跨 Host 串行执行。不同 Bot 可独立准备，配置合并沿用原锁。创建显式传空基线，编辑带上编辑前的 Bot。只合并用户改过的字段，同一字段发生冲突或目标已删除时拒绝旧编辑并刷新。改名、调整回复模式或授权不能带回旧凭据与绑定。
- 凭据引用由服务管理。替换凭据时先检查配置，向凭据库写入与现用键分离的新值，再在配置锁内复核并切换引用。提交失败保留原配置和原凭据，清理本次未发布的键。引用已提交后才清理不再使用的旧键。历史配置或整份导入可能让多个 Bot 引用同一键。移除凭据、删除 Bot 和迁移旧键时，保留提交后仍有引用的键。新保存或迁移的凭据使用带唯一后缀的键。另一 Bot 的清理操作即便延迟执行，也只能清理原键。已有的 `openzwork-bot:` 固定键继续按原引用读取，无需批量迁移。
- 启动时迁移旧凭据，先按 Bot ID 取得与保存、清除和删除共用的操作锁，再核对当前引用。只合并本次迁移成功的引用，保留其他窗口已提交的名称、授权和其他 Bot。已经删除或换过凭据的目标沿用当前结果。
- 配置提交触发绑定失效时，Host 在状态锁内读取当前上下文，只更新受影响的绑定，保留其他窗口的消息进度。若提交后另一窗口已重建存储，旧操作不得把原来的会话写回或删除新上下文。
- 各 Host 开始保存时读取共享的存储恢复代次。恢复方在同一配置锁内完成损坏核对和备份，更新代次后重建存储。其他 Host 的旧请求必须在写入前被拒绝，包括在恢复前开始、恢复后才完成的渠道查询。代次文件只记录随机标识。

```mermaid
sequenceDiagram
    participant A as 窗口 A
    participant R as BotsRepo
    participant B as 窗口 B
    opt 启动时检测到旧凭据
        A->>R: 取得目标 Bot 的操作锁，重新读取凭据引用
        B->>R: 修改另一 Bot 的配置
        A->>R: 在配置锁内复核原引用和恢复代次，仅切换已复制的引用
        A->>R: 提交成功后清理旧键，释放操作锁
    end
    A->>R: 取得该 Bot 的操作锁并清除配置引用
    B->>R: 等待保存同一 Bot
    A->>R: 在状态锁内复核恢复代次，保留更新的授权和消息进度
    A->>R: 清理原上下文与旧凭据，释放操作锁
    B->>R: 对照编辑基线，校验配置，准备新凭据
    R->>R: 配置锁内复核恢复代次和当前条目
    alt 提交成功
        R-->>B: 使用已提交的引用，清理旧键
    else 冲突或写入失败
        R-->>B: 旧配置继续有效，清理未发布的键
    end
```

### 停用、绑定与旧凭据

- OW-P076 指定项目时，最后一个勾选项保持选中且不可取消。先选入另一个项目才能移除原项目。仅显式选择全部时提交 `["*"]`，读取旧配置仍兼容空列表。
- 机器人配置未加载、文件损坏或恢复尚未结束时，设置页禁用新建和渠道入口。Host 拒绝恢复期间发起或跨恢复代次返回的单项保存。恢复成功并重新读取配置后可继续创建。
- 各窗口保存单个机器人时，仓库在配置锁内读取最新配置、检查绑定和凭据是否冲突，仅替换或新增目标条目。授权变动仍按 OW-P060 撤销标记，其他机器人的修改和授权保留。回调失败日志保留渠道和机器人标识，省略用户标识及可能含消息内容的原始异常。
- Host 迁移旧凭据时，保留损坏条目以及由另一种来源密钥加密的条目和旧引用，其余可读凭据继续迁移。系统密钥与托管密钥共存时，由凭据所有者在成功取得当前密钥后识别条目的来源。密钥库未解锁、同来源密钥指纹不符、整库读取或提交失败均向调用方报错。
- 混合来源库还含旧格式时，凭据服务先验证本端已有的 v2 密文。验证成功后保留整库的原格式，由调用方读写各自的条目。无法验证本端密钥时，整库预检失败。Desktop 私有凭据桥保留既有错误码和载荷格式。
- 设置页以已保存的 `BotConfig.enabled` 决定是否展示聊天动作。关闭时仍可配置、替换或移除凭据。已有凭据的飞书、Lark、Telegram 机器人启用后才签发并展示绑定码；停用即收起绑定码。已保存微信凭据的机器人启用后才提示发送首条激活消息。
- 停用、切换机器人或更改允许的工作区后，设置页丢弃前一次绑定码请求的回包。重新启用时立即按当前工作区范围签发新码，手动签发与自动续码使用同一条请求路径。
- Host 只为已启用的机器人签发绑定码。未指定工作区时采用该机器人当前的范围，显式指定时允许选择其中一部分。绑定码只在签发 Host 的内存中保存。
- OW-P112：桌面本机窗口均可手动申请或自动续签飞书、Lark 和 Telegram 绑定码。只有持有当前账号锁和有效租约、已确认接收就绪的 Host 可以签发。飞书和 Lark 以实际 WebSocket 就绪为准，重连期间暂停。Telegram 以首次成功收到有效长轮询响应为准，轮询失败时暂停。UI 状态、仅取得锁或开始连接都不足以签发。
- 申请窗口按账号锁定位持有进程。Main 只为当前本机窗口的两个 Host 建立一次性专用端口。签发方复核连接、授权标记和范围，结果仅返回申请窗口。不得用广播、共享明文、日志或转移连接完成交付。单窗口在持有方本地完成同样检查。独立 Web、远端工作区、手机 attachment 不增加跨窗口权限；微信仍按扫码流程处理。
- 未就绪、交接、关闭、超时或中止时不在等待窗口另发码，失效请求的迟到响应不得展示。短时未就绪提示稍后重试，设置页仍打开时允许自动重试。续签不撤销其他已签发且仍合法的码。持有方退出后不迁移内存中的码，接管方就绪后可重新申请。
- 连接与租约检查完成后，持有方在同一把配置锁内复核授权标记和范围并激活绑定码。复核过程中撤销再恢复，旧申请也必须失效。聊天确认仍独立核验。
- 桌面本机设置页停留在已配置的机器人时，停用后仍可感知其他窗口重新启用。两次刷新之间撤销再恢复时，按当前申请的有效性收起作废码并重新申请。后台刷新保留表单草稿和正在提交的工作区选择。等待接收窗口时允许手动重试和自动恢复，即使本窗口残留连接错误也不遮挡已获确认的有效码。
- 仅本机窗口的服务连接可按自己的申请编号查询展示条件，只返回是否有效，不返回授权标记、范围证明或其他窗口的签发记录。关闭连接后清除该连接的查询记录。
- 已显示的绑定码还须属于当前账号的原签发进程和同一代接收锁。持有方退出、锁失效或由新连接接管后，即使授权范围没有变化，也要收起原码。原签发方持有同一代锁时，手动续签保留同批未过期的合法码。
- 保存工作区范围期间切换到其他机器人，保存回执仍归原机器人。不得切回原页面、清除当前草稿或因回执另行签发绑定码。未切换时沿用保存后刷新流程，新建成功仍选中新机器人。
- 工作区保存进度按机器人区分。待提交范围仅用于该机器人的工作区选择卡，不写入已保存配置，也不参与其他字段的提交。离开再回来仍显示保存中，禁止按临时值或旧范围申请、复制或显示绑定码。成功后按保存回执的范围恢复；失败后核对已保存配置。若仍停留在其他机器人，不触发原机器人的申请。

```text
本机设置 → 申请 Host 取得授权范围和租约 → Main 仅连接指定 Host
                    ↓ 一次性私有端口 ↑
持有 Host 核验并提出候选 → 申请方确认 → 持有方在配置锁内核验并激活 → 设置页显示
本机设置定期检查所选配置和当前申请的有效性 → 失效时收起 → 满足条件后重新申请
聊天渠道 → 同一持有 Host → 原配置锁内复核并确认绑定
```

- 各窗口通过机器人配置文件锁协调绑定。首次签发时为该机器人生成一个随机授权标记。停用、删除、更换渠道、App ID、凭据引用、绑定用户或更改工作区集合时，保存配置的 Host 撤销标记。改回原设置仍需新码。改名、工作区顺序调整和其他机器人的变动保留现有码。
- Host 确认绑定时，在同一把锁内检查有效期、授权标记、当前渠道和工作区范围，再提交绑定并使该机器人这批码失效。写入失败时可重新申请绑定码。
- Telegram Host 冷启动时只读取已停用的配置。运行中停用时，仅清理该 Host 已为同一凭据登记的菜单。收到 Telegram 成功回执后结束清理，失败时记录告警并退避重试，连同首次请求最多三次。每次重试复核启用状态和凭据，Host 退出时取消重试。显式移除凭据、删除机器人沿用原来的清理入口。
- OW-P106：飞书、Lark、Telegram 和微信都以 BotsRepo 已保存的开关为准。保存后，各本地 Host 独立重读配置。停用时，持有方取消长轮询或关闭长连接并释放锁，等待方退出竞争。若等待方先拿到锁，必须先核对当前启用状态和连接身份，再向渠道发起请求。重新启用后每个账号只保留一条有效接收连接。
- 已提交停用但文件通知尚未到达时，旧连接收到的新事件或轮询结果不得交给业务处理，也不据此推进游标。保留原有绑定用户、会话任务和游标，沿用现有授权撤销规则。无关机器人的连接继续运行。关闭窗口要释放监听和连接，禁止启动后台任务的 Host 不参与。已接收任务的处理、桌面连续投递和手机远控恢复沿用原有路径。
- OW-P112：绑定提交触发的配置刷新由各渠道队列管理。关闭 Host 时停止接收刷新，尚未开始的旧刷新不得再读配置。已进入配置存储的读取（包括等待文件锁）须在关闭完成前退出，不能在关闭后重新初始化目录。释放接收锁与收尾配置读取并行进行，不等待无关的任务执行。主动存储恢复结束后，仍在运行的 Host 重新按当前配置启动渠道。
- 首次配置和状态迁移、启动恢复和定期检查同样遵循关闭边界。只等待已开始的本机存储工作。已失效的恢复流程在远端任务或网络请求返回后不得再启动本机读写或订阅。
- 设置页查询状态、配置、机器人上下文、存储问题和申请绑定码时，已开始的本机存储操作即使正在等待文件锁也须收尾。断开页面连接不取消 Host 对这些读写的等待。关闭开始后不再进入下一段存储操作。主动恢复若仍在等待任务，关闭后不得再提交恢复；已进入本机恢复提交时，关闭等待该次提交结束。
- 单项保存、整份保存和绑定确认共用配置提交入口。已通过锁内核验的配置替换和相应的上下文失效必须在 Host 关闭完成前收齐。移除凭据、删除机器人和重置上下文也遵守本机状态提交边界。尚在等待渠道名称或排队的请求，关闭后不得重新进入存储。关闭不等待整条保存流程、渠道查询或远端任务。
- 同一机器人排队的设置操作在轮到它时先复核原请求是否仍可执行，已撤销的请求不得为申请文件锁重建目录。该检查只用于显式传入检查的调用，其他文件锁保持原行为。
- 飞书或 Lark 解绑时，先撤销话题中尚未提交的输入，再清理对应表情。已接收的任务继续运行。关闭 Host 时，仍须完成在途话题准备的撤销；不等待解绑流程中的渠道查询或远端服务查找。旧查询迟到后不得继续翻页、删除表情、撤销接管方的新输入或广播话题状态。已发出的请求可能在关闭后才完成。

```text
窗口 B 保存停用 → BotsRepo 在配置锁内提交 → 各窗口按最新配置刷新
  持有方 A → 取消请求或关闭连接 → 释放账号锁
  等待方 C → 取消等待；若已拿到账号锁 → 复核配置 → 已停用则释放锁
任一窗口重新启用 → 各窗口刷新 → 仅持锁并通过复核的窗口连接
关闭 Host → 关闭监听、停止接收刷新 → 等待已进入存储的读取和接收锁释放 → 关闭完成
设置页关闭 → 取消在途申请 → Host 等待已进入存储的读写 → 拒绝迟到的后续访问
设置保存或绑定确认 → 状态队列复核 → 配置锁内核验及替换 → 关联状态写入 → 结束本机提交
关闭开始 → 撤销尚未提交的准备 → 收齐已接纳的本机提交 → 关闭完成
话题解绑 → Host 取消本轮准备 → 任务服务使旧输入失效 → 渠道清理表情 → Host 广播
关闭期间 → Host 收尾仍在准备的话题；旧解绑查询返回 → 终止后续操作
主动恢复 → 暂停刷新并收尾 → 恢复存储 → 仅仍在运行的 Host 重启刷新
```

| 验收场景                                                               | 核心回归                                                    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------- |
| 四个渠道开关控制绑定或激活提示，飞书在停用后收到旧绑定码时保持停用状态 | `packages/ui/test/botLocalBoundaries.test.ts`               |
| 两个 Host 共用配置时撤销旧授权，正常签发、限定范围和一次性绑定生效     | `packages/services/test/botBindCode.test.ts`                |
| 冷启动、重复读取停用配置、同引用更换 token 和菜单登记失败时都不清菜单  | `packages/services/test/telegramDisabledRuntime.test.ts`    |
| 四渠道跨窗口停用、等待方接管复核、重新启用、独立账号和重启（服务层）   | `packages/services/test/botRuntimeConfig-openzwork.test.ts` |
| 解绑时话题准备失效，表情和远端查询迟到不影响接管后的输入               | `packages/services/test/botRuntimeConfig-openzwork.test.ts` |
| 单条旧凭据无法解密时保留旧引用并迁移健康凭据，整库读取错误仍然上抛     | `packages/services/test/botCredentialKey.test.ts`           |

```mermaid
sequenceDiagram
    participant UI as 设置页
    participant Host as Bot 服务
    participant IM as 渠道
    UI->>Host: 保存凭据或启用状态
    Host->>Host: 校验状态文件，锁内读取最新配置并更新目标机器人
    Host->>Host: 在状态锁内检查恢复代次和绑定身份，按配置差异撤销原有授权
    Host-->>UI: 已保存的 BotConfig
    alt 已启用且凭据就绪
        Host->>IM: 启动接收
        UI->>Host: 飞书、Lark、Telegram 申请绑定码
        Host->>Host: 锁内读取当前范围与该机器人的授权标记
        IM->>Host: 确认私聊绑定
        Host->>Host: 锁内核对授权，提交绑定并撤销标记
    else 已停用
        UI->>UI: 收起绑定码，使在途签发失效
        Note over Host: 各窗口保存授权变更时，在同一配置锁内撤销旧标记
        opt 本 Host 已登记该 Telegram 菜单
            Host->>IM: 用已核对的凭据删除菜单
            IM-->>Host: 删除结果
            Host->>Host: 成功结束，失败则限次重试
        end
    end
```
