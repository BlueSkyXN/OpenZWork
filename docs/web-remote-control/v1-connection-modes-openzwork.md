# V1 远程控制连接方式

## 产品规则

设置 → 远程控制 → 手机连接只提供直接访问和自建 V1 中继。两种方式使用 V1 HMAC 配对，复用已有 Desktop transport 和窗口 Host attachment。二维码和 bootstrap 使用真实桌面版本。仅自建模式在二维码里指定 relay 地址。

仅在读取持久化设置时，跳过旧 `official` 单份设置、档案及其启动恢复记录，保留其余档案的顺序、ID、配置和独立恢复目标。若旧默认连接是官方模式，同时跳过未指明连接的旧恢复记录，避免意外启动直连或其他中继。没有可用档案时沿用首次打开的默认配置，等待用户显式开启。其他非法模式仍按原校验处理。新建、更新、启动及设置补丁均拒绝已撤销的模式。无需访问或删除原凭据。

手机接入档案保存为全局命名列表，运行态按窗口隔离。每个档案有稳定 `profileId`、名称和一种模式；同一窗口可同时运行多个档案，启动新档案不停止已运行档案，同一档案也可被不同窗口分别启动。外部 relay 凭据 scope 由端点、窗口和 `profileId` 组成；同端点的两个档案不共享配对身份。直连档案的每次运行各自监听端口并持有当次内存配对材料。局域网、VPN 和 HTTPS 隧道可通过 direct 的监听地址／访问地址复用同一 V1 合同；隧道部署本身不属于本功能。

每个运行档案独立持有 transport、二维码、bridge、buffer、恢复水位和错误状态。停止、重新配对或断线只影响对应窗口与 `profileId`；关闭窗口才释放该窗口全部手机接入。手机终端 owner 也按运行档案隔离，不能由新入口的页面会话回收另一入口的终端。所有入口继续 attach 到同一窗口 Host 和目标 workspace，不复制任务、队列或 Agent runtime。重启恢复按档案原子保存目标与连接配置，待恢复项按档案和工作区匹配到提供该工作区的窗口；单个档案恢复失败不阻止其他档案。

首次打开只读取状态和连接档案，点击某个档案的“开启远程控制”才连接。旧单份配置迁移为 `default` 档案。成功开启后保存档案列表，重新打开显示所有档案和各自状态；查看或编辑另一个档案不影响正在运行的档案。运行档案折叠配置并显示当前方式，留出二维码空间；修改配置需要先停止该档案。离开设置或切换到 Bot 子页保留全部连接，“停止”只释放所选档案。刷新配对沿用该运行档案的完整工作区目标并废弃旧配对材料。

首次没有已保存档案时，可以同时设置 `ZCODE_WEB_REMOTE_CONTROL_URL`（手机页面地址）和 `ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL`（WebSocket 中继地址），让默认档案使用自建中继。两项都不设时，默认档案为直连，但不会自动开启。`v4.2.0+openzwork.2` 只设一项也会选择自建模式，另一项为空，开启时地址校验失败；请补齐两项，或取消两项后重新打开应用。已保存的档案优先于环境默认值。

直接访问面向局域网 HTTP 和 nginx 转发。根地址跳转到 `/remote/`；打开完整配对链接直接连接，打开裸地址显示配对链接输入页。每个窗口启动独立 HTTP/WS 网关，默认监听 `0.0.0.0` 的可用端口，自动选择本机非回环 IPv4 生成链接；可填写监听地址、固定端口及浏览器访问地址。无可用 IPv4 时要求填写地址，不能生成手机不可达的 localhost 链接。反向代理需转发 `/remote/` 静态页面和 `/ws` WebSocket；公网使用 HTTPS/WSS。网关只持有当次随机配对材料，直接访问停止或重启后旧链接失效。

直连网关只对 `/remote/assets/` 下的 JS、MJS 和 CSS 按 `Accept-Encoding` 协商 gzip，返回 `Vary: Accept-Encoding`。允许原文时，至少 1 KiB 且压缩后更小才发送 gzip；未声明支持、禁用 gzip、原文优先或压缩失败时发送原文。两种表示均不可用时返回 406。GET 和 HEAD 选择相同的编码和长度，HEAD 不发送正文。每次读取当前文件，所有响应保留 `Cache-Control: no-store`。入口、配对链接、其他类型文件和 WebSocket 消息沿用原有处理。

自建模式填写 V1 relay 的 WebSocket 地址及手机页面地址；页面可与 relay 分开部署。二维码可增加 `relay` 参数，当前 Web 客户端优先使用该参数，旧二维码继续从页面 origin 推导 `/ws`。HTTPS 页面不能使用 WS；地址拒绝 URL 用户信息、片段及非 HTTP/WS 协议。

手机页面随 Desktop 产物打包；开发时亦可单独构建。普通 HTTP 的浏览器通过已有密码库完成 HMAC/SHA-256，通过共享 UUID 工具生成草稿、Hook 和文档面板标识，文档指纹与面板状态键也使用同一 SHA-256 兼容实现，不依赖仅安全上下文提供的 API。

手机通过现有 workspace 和项目导航打开任务。移除官方旧页专用的目录同步 IPC、临时项目映射和创建时补填项目 ID 的逻辑。工作区快照、远端身份、Host 归属和任务恢复继续遵循 [远控架构](web-remote-control-architecture-openzwork.md)。

## 设置页与导航

桌面侧统一配置页为“设置 → 远程控制”。详情页并列展示“手机连接”和“Bot Channels”卡片；较窄窗口改为纵向排列。主工作区侧栏底部提供远控快捷按钮，先设置 remoteControl section intent，再调用既有打开设置动作；设置侧栏的 back 模式不重复提供入口。快捷按钮不打开独立配置弹窗、不启动连接。底部保留个人菜单和设置按钮，默认名称显示本地用户。布局与入口验收见[设置页布局规格](../specs/settings-visual-polish-openzwork.md)。

手机卡片保留接入档案列表、档案详情、显式开启、状态、停止、复制链接和重新配对。未开启的档案仅展示配置和开启动作，运行后展示二维码与连接操作；选择列表项只切换查看对象。重新配对需确认旧链接失效，并沿用当前运行档案的完整工作区目标，不能混入最近浏览的另一个工作区身份。导航返回、切换设置分区和关闭设置仅卸载 UI，不调用 stop。

连接方式下显示所选模式的网页来源与网络要求，运行后仍保留该说明。直接访问使用随桌面打包的 OpenZWork 网页，手机需通过局域网、VPN 或 HTTPS 反向代理访问电脑；自建模式使用用户填写的 V1 中继与手机网页，手机需能打开网页、两端需能连接中继。

Bot 卡片的渠道入口和“管理机器人”在当前设置分区内打开管理子页，使用设置面包屑返回卡片页。复用现有 Bot 配置与注册流程，服务始终由本机 Host 提供；打开管理页不会主动启动第三方登录。渠道入口可按既有规则选择已有 Bot 或创建关闭态草稿。

设置导航沿用 SettingsPage 的 section intent 和上次分区偏好。该分区只在 Desktop 且远控功能可用时显示。手机目标沿用最近激活工作区的 path、identity 和当前仍存活的 remoteSessionId；设置 tab 本身不作为 workspace。没有工作区时禁止开启，Bot 管理仍可使用；远端会话已失效时不透传旧 session，手机继续沿用现有离线工作区展示；已有运行连接仍允许复制、重新配对与停止。

### 手机扫码入口

未配对的扫码入口在内容较短时居中，高度不足时页面可纵向滚动。中英文入口由 `packages/ui/test/browser/manual-review/pending/short-viewport-openzwork.test.mjs` 验证。

| ID       | 设置、动作                                                    | 必须断言                                         | 验证层 |
| -------- | ------------------------------------------------------------- | ------------------------------------------------ | ------ |
| V1-UI-01 | 无参数入口以默认字号提交无效链接，视口从 390×420 缩至 390×300 | 可滚动到错误提示和连接按钮，键盘可返回修改并重试 | 浏览器 |

## 所有者与事件顺序

### 多档案并发与恢复

- 连接代次从异步准备前开始，键为 `windowId + profileId`。重新启动先取消该键的旧代；停止、暂停与关窗同时取消准备中和已经运行的实例。旧代只能释放自己创建的资源，不能覆盖新代状态。
- 全局档案列表仅由 Main 的连接适配器读改写。`updateWebRemoteControlConnectionProfile` 接收严格校验的单档案命令：`upsert` 携带 profile，`remove` 携带 profileId；在同一提交队列内读取最新列表后更新，至少保留一个档案。启动成功沿同一写入路径提交当前档案。UI 缓存用于编辑，不能作为整表替换依据。
- 恢复记录保存已运行项与尚未恢复项的并集。待恢复项只在启动成功或用户显式停止该项后移除；一次恢复由档案与工作区键认领，失败保留该项且不阻止其他项，其他窗口可以继续恢复自己的工作区。关窗取消当前尝试，但保留下次启动的恢复记录。

```mermaid
sequenceDiagram
    participant A as 设置窗口 A
    participant B as 设置窗口 B
    participant M as Main 连接适配器
    participant S as SettingService
    A->>M: upsert(profile A)
    M->>S: 队列内读取最新列表并更新 A
    B->>M: start(profile B)
    M->>M: 准备前登记 B 的取消令牌
    alt 准备期间停止或关窗
        B->>M: stop / disposeWindow
        M->>M: 取消令牌，拒收迟到启动结果
    else 启动成功
        M->>S: 同一写入路径更新 B，保留 A
        M->>S: 保存运行项与待恢复项
    end
```

| ID       | 设置与动作                                                         | 必须断言                                                             | 验证层                                       |
| -------- | ------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------- |
| V1-MA-01 | 延迟连接准备，分别停止单档案、停止窗口、暂停、关窗或同档案再次启动 | 旧启动取消；新启动及其他档案保持独立                                 | 可重复 runtime 回归                          |
| V1-MA-02 | 两个设置窗口持有旧列表，交错新增、启动、删除不同档案               | 只改变指定 profileId；失败保留 UI 草稿并显示错误                     | 连接适配器回归、设置页回归、Desktop E2E 候选 |
| V1-MA-03 | A、B 位于不同工作区，先恢复 A，再重启或让 B 暂时失败               | 磁盘仍包含 B；后续可恢复；显式停止不再恢复                           | 可重复 runtime 回归                          |
| V1-MA-04 | 旧档案和启动记录混有已撤销的模式，或全部为该模式                   | 保留有效档案和恢复目标，拒绝写回或启动已撤销模式，不自动改用其他连接 | shared 设置校验、Desktop 适配器回归          |

| 状态                          | 唯一所有者                                    | 其他层                                                      |
| ----------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| 设置分区 / Bot 子页           | SettingsPage / 远控页局部导航                 | 不持久化第二份连接或 Bot 事实                               |
| Bot 配置与运行状态            | 本机 Host 的 botsService                      | 设置页只复用已有管理组件                                    |
| 连接设置                      | Desktop Main 的 SettingService                | UI 只持有草稿，通过 platform 请求                           |
| 窗口连接代次、网关生命周期    | WebRemoteControlManager / AbortController     | stop、失败、窗口关闭均释放                                  |
| V1 配对凭据                   | CredentialService（外部 relay）或内存（直连） | 按规范化端点和窗口隔离；设置文件不保存秘密                  |
| Socket、心跳和重连            | 现有 device/terminal transport                | 网关只鉴权与转发                                            |
| 任务、输入、快照、owner/lease | 现有 Host / CLI runtime                       | 手机保持 web-remote-replayable；桌面保持 desktop-continuous |

```mermaid
sequenceDiagram
    participant U as 设置远程控制页
    participant M as Desktop Manager
    participant C as 连接适配器
    participant R as 本机网关或 V1 relay
    participant P as 手机页面
    participant H as 已有 Host / CLI
    U->>M: start(context, connection)
    M->>M: 仅取消同窗口同档案旧代并释放资源
    M->>C: 校验配置并准备当代连接
    C->>R: 直连监听或外部端点
    M->>R: V1 device proof
    R-->>M: waiting / matched
    M->>C: 保存成功配置和 scoped auth
    M-->>U: 当前方式与二维码
    P->>R: V1 terminal proof
    R->>M: 配对后的载荷
    M->>H: 既有 attachment 路由
    H-->>P: snapshot / stream / gap recovery
    P->>M: bootstrap-request
    M-->>P: bootstrap（真实桌面版本）
```

启动恢复记录原子保存目标与当时的连接配置，避免多窗口交错保存后用另一种连接方式恢复旧目标。异步准备、凭据写入和注册回调均检查代次。迟到结果必须释放自己的资源，不能关闭新代连接。直连网关仅接受预置设备身份，禁止远程注册；device 连接限本机回环，terminal 通过一次性 nonce 与常量时间 proof 校验，错误连接和超时握手关闭。保留帧大小及发送背压上限。多窗口不复用同一个 SID。

外部 relay 的新凭据记录将 SID 与 passHash 一起存入 CredentialService，按端点及窗口构造 key。旧记录缺少端点归属，保留原记录、不推断迁移，新入口首次生成新配对。环境变量仅作为无已存配置时的自建默认值，显式选择其他方式优先。

## 验收用例与覆盖矩阵

| ID    | 设置、动作                                                                  | 必须断言                                                              | 验证层                  |
| ----- | --------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------- |
| V1-01 | 未配置打开设置远程控制页，切换两种方式                                      | 不自动联网；字段随选择变化；开启动作显式                              | UI E2E                  |
| V1-02 | 直连 loopback 测试端口，以解析到 loopback 的非 localhost 域名访问，手机配对 | 静态资源可读；正常 proof 成功；双向消息；未鉴权数据拒绝               | 网关集成、Desktop E2E   |
| V1-03 | 错 proof、重复 nonce、远程 device 注册、超限输入                            | 不转发，连接关闭                                                      | 网关集成                |
| V1-04 | 停止、刷新、取消启动、多窗口                                                | 监听释放；旧链接失效；另一窗口及新代不受影响                          | manager / provider 集成 |
| V1-05 | relay A/B、窗口 A/B、直连切换                                               | 凭据隔离；配置保存失败释放当代资源；旧存储未改写                      | adapter / manager       |
| V1-06 | 页面与 relay 异源、旧 QR、错误协议                                          | 新 relay 参数生效；旧 origin fallback；拒绝 HTTPS→WS                  | shared / Web            |
| V1-07 | HTTP 无 subtle/randomUUID                                                   | HMAC 与标准向量一致；新建草稿及附件摘要可用                           | Web / UI 单测及浏览器   |
| V1-08 | 自建 V1 fixture 与独立手机页                                                | 无账号正常配对和双向消息；失败显示连接错误                            | 集成 / 独立协议探测     |
| V1-09 | 桌面会话在手机恢复                                                          | 既有 owner、workspaceIdentity、bridge generation、replayable 测试通过 | 既有定向回归            |
| V1-10 | Desktop 构建与反向代理路径                                                  | out/web-remote 存在；/remote/ 引用有效；停止后资源不可访问            | build / HTTP            |
| V1-11 | 设置入口、首页快捷按钮、手机与 Bot 卡片、Bot 子页返回                       | 首页直达设置且不连接；页内导航不出现配置弹窗；Bot 使用本机服务        | UI 单测、Desktop E2E    |
| V1-12 | 进入 / 离开设置、同路径远端、失效 session、无工作区                         | 不自动连接或停止；identity 不丢失；失效 session 不透传；Bot 仍可管理  | UI 单测、Desktop E2E    |
| V1-13 | 直连脚本与样式请求、替换同名文件、打开配对页                                | 协商与回退正确；解压字节和 HEAD 长度一致；无缓存或旧内容复用          | 直连网关 HTTP 集成      |

V1-13 由 `packages/desktop/test/webRemoteControlDirectGateway.test.ts` 使用本机回环和合成网页资源验证。

V1-01 验证仅有两种模式，说明随选择切换，在中英文、Zai Light / Zai Dark、1400px / 390px 下检查说明和表单无水平溢出。V1-MA-04 由 `packages/shared/test/webRemoteControlConnection.test.ts` 和 `packages/desktop/test/webRemoteControlDirectGateway.test.ts` 覆盖。设置页回归见 `packages/ui/test/remoteControlSettingsSection.test.ts`。

V2/OAuth 用例不进入此功能矩阵；真实公网部署、手机硬件与不同网络运营商的可达性另行验收。候选 E2E 放入 manual-review/pending，不自动提升为正式套件。

候选交互用例：`packages/desktop/test/e2e/conversation-session/remote/installation/manual-review/pending/web-remote-v1-connections.test.ts`。隔离 HOME、合成 relay、真实桌面与浏览器；不依赖真实模型请求。

从仓库根目录运行直连与自建中继候选验收：

```bash
E2E_PROVIDER_HTTP_MODE=replay E2E_PROVIDER_REPLAY_FIXTURE_PATH=packages/desktop/test/e2e/fixtures/upstream/common.json pnpm --filter @zcode/desktop test:e2e:serial --spec ./test/e2e/conversation-session/remote/installation/manual-review/pending/web-remote-v1-connections.test.ts
```

该候选套件同时通过直连手机页验证历史任务的项目移动和刷新恢复，无需连接公网中继。

## 使用方式

打开桌面设置 → 远程控制，选择连接方式并点击开启。直接访问可使用生成的完整链接，或先打开 `http://电脑地址:端口/` 再粘贴配对链接。手机与电脑需处于可互访的网络。默认端口自动分配，nginx 转发时填写固定端口。

同机 nginx 转发示例：桌面监听 `127.0.0.1:8080`，访问地址填写 nginx 的 HTTP/HTTPS 地址。保持 `/remote/` 与 `/ws` 两个路径：

```nginx
location = / {
    return 302 /remote/;
}
location /remote {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    # 配对参数在 URL 中；此路径不记录请求查询串。
    access_log off;
}
location = /ws {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
}
```

自建模式使用兼容本项目 V1 合同的 relay：支持 `device_register_init`、HMAC challenge/proof、`waiting/matched`、心跳查询和双向 `data` 转发。手机页面可单独部署，构建命令为 `pnpm --filter @zcode/web exec vite build --base=/remote/`，输出在 `packages/web/dist/`。在手机连接卡片中分别填写 relay WS 地址和页面 HTTP 地址；HTTPS 页面需配套 WSS。本文提供客户端接入和静态页构建，不自动安装或部署 relay 服务。

合并 3.16.2 后，CF-01 Bot 连接错误候选经设置卡片进入内嵌管理页，在页面保持打开时验证错误与绑定状态。该用例不启动手机 relay，也不调用真实第三方渠道。
