# 自定义 OpenTelemetry 导出（OZ-F018）

## 接入

在「设置 → 常规 → OpenTelemetry」选择 Collector 或 Langfuse。每次只使用一个目标。已有配置继续使用 Collector，不会自动改投 Langfuse。Collector 使用 **OTLP/HTTP 基础地址**，例如 `http://127.0.0.1:4318`，按需填写 Bearer 令牌并选择信号。点击「测试连接」只发送空的 OTLP 请求，不保存配置。打开导出并保存后，下一轮 Agent 任务开始采集。在接收端按 `service.name`（默认 `openzwork-agent`）查找记录。关闭后保存即可停止；已发出的请求无法收回。

- Collector 支持 [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/) 的 `/v1/traces`、`/v1/metrics`、`/v1/logs`。保留反向代理路径前缀，基础地址不要填写具体信号路径。两种模式均不接受 gRPC 地址、查询串、片段或 URL 凭据。
- 仅选中并启用的信号出站。链路显示每轮执行、实际模型尝试和工具执行。指标包括耗时、输入与输出 Token 分布和调用结果。日志只有结构化结束事件，沿用相同链路标识。模型名称单独选择，默认隐藏。模型未返回用量时保留未知。缓存和推理 Token 是明细，不能再累加到总量中。
- 不发送提示词、响应、代码、路径、文件名、命令、工具名称或参数、工具输出、模型请求头、错误原文、模型地址、账号、设备标识或内部会话 ID。为区分同时运行的 Agent，每个导出实例生成一个随机 `service.instance.id`，进程重启或切换配置时更换，不落盘。诊断日志、用量库与统计页继续留在本地。没有预设接收地址，没有历史补传和项目配置覆盖。保留 OZ-D001 的上游遥测裁剪。
- 独立 CLI 也读取当前数据根下的 `v2/otel.json`（默认 `~/.openzwork/v2/otel.json`）。若同机 Server 启用了独立凭据库，Web 只管理该库旁的 `server/credentials/otel.json`，与桌面和独立 CLI 隔离。模型配置路径不决定导出目标。本地匿名 Collector 的最小配置如下。已有界面配置时优先在界面中修改，以保留认证关联。需要其他鉴权、gRPC 或不同的后端时，可让本地 Collector 转发。

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "serviceName": "openzwork-agent",
  "signals": ["traces", "metrics"],
  "includeModel": false
}
```

## 在客户端选择是否允许 HTTP

建议使用 HTTPS。对于 `localhost`、`127.0.0.1` 和 `[::1]`，可以直接使用 HTTP。填写其他 HTTP 地址时，Collector 和 Langfuse 都会在地址下方显示确认框。内网和公网的域名、IP 地址均可使用。HTTP 不加密传输，试连也会发送配置的凭据。仅在信任网络和接收端时勾选。

确认后可以试连，保存后才记住选择。切换接收方式、更改规范化后的地址或 Langfuse 项目 ID 时，需要重新确认。若想保留地址并撤销许可，关闭导出、取消勾选并保存。未确认时即使已关闭导出也不能试连。原有 HTTPS 和回环 HTTP 配置无需修改。

独立 CLI 读取同一份个人配置。手动配置时，非回环 HTTP 需要在 `otel.json` 中明确设置 `"allowInsecureHttp": true`。此项只适用于该文件中的目标。项目文件和环境变量不能开启此选项。

## 直连 Langfuse

1. 选择 Langfuse，填写实例地址、项目 ID 和有权向此项目写入链路的 Secret Key。直连使用 [Langfuse v4 的 Basic 认证](https://github.com/langfuse/langfuse/blob/v4.105.0/fern/apis/server/definition/api.yml#L7-L12)，用户名为项目 ID，密码为 Secret Key。请勿把 Public Key 填入项目 ID。客户端没有预设服务地址，也不会读取项目目录或环境变量中的 Langfuse 凭据。
2. 地址可包含反向代理前缀。填写实例根地址即可，粘贴带 `/api/public/otel` 或 `/api/public/otel/v1/traces` 后缀的地址也会归一到实例地址。仅上报链路，不向 Langfuse 发送指标或日志。服务名和「包含模型名称」仍然生效。
3. 点击「测试连接」，通过后启用并保存。试连检查地址和认证。遇到 401 或 403 时请核对实例、项目 ID 和密钥的写入权限。验收时还需运行一轮任务，在相应项目中核对 Agent、模型与工具事件的层级、状态和已知用量。没有任务正文可供回放。后台接收成功不保证立即完成处理。

直连配置在 `otel.json` 中使用 `langfuse: { projectId }`。缺省表示 Collector。Host 将 Secret Key 单独存放在原有凭据库，配置文件只保存引用。密钥绑定接收方式、规范化的实例地址及项目 ID。修改其中任一项后都要为新目标重新输入密钥。停用导出后可移除密钥。切回 Collector 时不沿用 Langfuse 的密钥、请求头或路径。缺少凭据、凭据与目标不符时不发送请求。直连模式不支持向任意地址添加自定义请求头。

## 通过 Collector 接入 Langfuse

1. 在 OpenZWork 里填写 Collector 的 OTLP/HTTP 基础地址。与 Agent 同机时可以使用 `http://127.0.0.1:4318`。若 Collector 需要 Bearer 令牌，此处填它的入站令牌。
2. 如果唯一的下游是 Langfuse，只勾选「链路」。[Langfuse 只存储 traces](https://langfuse.com/faq/all/opentelemetry-logs-metrics-span-links)。需要保留指标或日志时，在 Collector 为它们配置其他存储后端。
3. 在 Collector 的 traces 管道配置 OTLP/HTTP 导出器。按 [Langfuse 接入说明](https://langfuse.com/integrations/native/opentelemetry) 填写目标实例的基础路径 `/api/public/otel`，或为单独的 traces 地址填写完整路径 `/api/public/otel/v1/traces`。在 Collector 侧管理项目凭据和 `langfuse-project-id` 请求头。使用 v4 实时摄取时，另设 `x-langfuse-ingestion-version: 4`。
4. 测试连接并保存后，执行一轮允许上报的任务。在对应的 Langfuse 项目中核对时间、调用次数和模型实际返回的 Token 用量。空请求只能检查第一跳。链路中没有对话正文、工具参数或持久会话 ID。模型名默认隐藏，需要按模型估算费用时再选择包含模型名，并检查后端价格配置。

通用接收端的认证选项只有 Bearer，不能附加项目和版本请求头。部分项目级密钥可由服务端推断项目，空请求和真实批次的应答格式也可能不同。使用上述转发方式时，OpenZWork 只需处理 Collector 的标准 OTLP 应答。

## 如何检查接收结果

1. 测试通过后保存，提交一条需要调用模型的任务。测试请求本身不在后端产生业务记录。使用代理时，请把本机接收地址加入网络设置的「不使用代理的地址」。
2. 在链路中查找 `invoke_agent`，展开 `chat` 和 `execute_tool` 查看每次模型尝试和工具执行。独立后台模型请求有自己的链路。若 Collector 同时接收日志，可用相同的 trace ID 和 span ID 关联事件。
3. 若已为 Collector 启用指标，在指标后端按 `openzwork.outcome` 区分完成、失败和取消。模型耗时见 `gen_ai.client.operation.duration`，首段内容耗时见 `openzwork.model.time_to_first_content`，单位均为秒。按 `gen_ai.token.type` 分组查看 `gen_ai.client.token.usage`，用直方图的 sum 汇总输入和输出 Token，count 是上报了对应数值的请求数。

## 入口、所有者和时序

| 入口             | 默认、草稿与校验                                                 | 提交和生效范围                                                                  |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 桌面常规设置     | 使用本机基础连接，配置草稿仅在对话框内，默认关闭                 | Host 独占设置写入，选择远程工作区也只配置本机。不同窗口用读取时的版本比较后提交 |
| 普通 Web         | 同一组件和校验，回环地址指向 Web Server 所在机器                 | 通过独立 Server 的 Web 服务管理该设备。窄屏和宽屏一致                           |
| 远控 Web         | 不展示配置和搜索结果，attachment 不发布管理通道                  | 沿用桌面原有 Agent，回放和重连不产生新记录                                      |
| Agent 和独立 CLI | 只读执行机器的用户配置。缺失、损坏、未启用或凭据不可用时停止发送 | 只订阅运行时新事件，项目、远端同步、企业清单和环境中的旧遥测变量不能静默启用    |

```text
设置页草稿 → Host 校验版本与目标 → 加密凭据库 → 原子替换用户配置
                   └→ 测试所选路径 → 每种信号的结果（不写配置）
Agent 实时事件 → 轮次读取已提交配置 → 白名单摘要 → 有界内存队列
    └→ 原有持久化和前端交付                         ↓ 发送前复核版本与凭据
桌面 continuous / 手机 replayable              ├─ Collector → 所选信号的 /v1 路径
                                              └─ Langfuse  → /api/public/otel/v1/traces
```

导出以运行时发布的实时会话事件为准。传统 `/expert` 工作流的每个独立子运行时在执行前订阅同一观察器，结束时退订。普通子代理和脚本工作流已向父运行时转发事件，保持单次采集。MCP App 内部的模型采样不发布这类事件，不在导出范围内。排队期间取消且尚未准入或开始的尝试不计为模型请求。活动过载时保留在途请求的目标，丢弃无法确定归属的事件，禁止向当前接收端补发。

浏览器输入或加载已存基础地址时，与 Host 使用同一套校验和规范化规则。浏览器缺少静态方法 `URL.parse` 时也能编辑合法地址，并在地址不完整或格式错误时显示校验提示。

普通 Web 的每条直连 WebSocket 拥有独立的 RPC 生命周期，断开时只结束该连接的请求。服务端可能已经提交设置，客户端不能据此判断写入失败。保留对话框内的草稿并恢复操作，提示用户恢复连接后刷新页面核对结果。不得自动重发或用计时器推断断线。远控 Web 仍由原有桥接会话管理连接与恢复。

```text
普通 Web 打开连接 → 等待 Initialize → 发送请求 → Server 提交配置 → 返回结果
                     └── 任一步发生 close / error → 结束该连接未完成的 RPC
                                                   └→ 解锁编辑器 → 用户刷新后重读
```

凭据引用绑定到接收方式、规范化地址和项目 ID。更改目标时清除旧关联，试连和实际投递均禁止跟随重定向。并发写入在文件锁内核对版本，每次保存生成新的代次，关闭后重新开启同一地址也不恢复旧批次。新凭据写入或配置提交失败时保留旧配置，清理未发布凭据。接收器的错误正文、凭据和地址不进入错误提示。失败和过载只影响导出。详见 [Agent 事件与交付](../../apps/zcode-cli/docs/design/v2/otel-export-openzwork.md)。

## 影响和验收

修改范围为常规设置、搜索、配置校验、凭据和 Agent 实时事件订阅。直接调用链为 SettingsPage → 配置组件 → Host 服务和 createZCodeApp → subscribeEvents → OTLP。检索现有功能图后按两层源码调用核对，当前工作区没有 codegraph 索引。新增独立导出能力，与本地使用统计隔离。无会话控制、重放、历史存储或工具协议变化。测试使用隔离目录、合成凭据和本地回环接收器，不调用外部模型或正式凭据库。

| 用例  | 初始状态与动作                                                                         | 断言                                                     | 验证层和文件                                                                                                           |
| ----- | -------------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| OT-01 | 无配置、关闭、损坏、项目提供同名字段，运行一轮                                         | 无外发，正常运行，拒绝无效地址和空信号                   | Agent `apps/zcode-cli/packages/bootstrap/tests/otel-export.test.ts`、Host `packages/services/test/otel-export.test.ts` |
| OT-02 | 保存、重读、旧窗口写入、换地址、清除令牌及模拟写入失败                                 | 配置原子提交，无明文、无跨端点复用，旧窗口冲突可恢复     | 同一 Host 回归                                                                                                         |
| OT-03 | 测试连接，分别返回成功、部分拒收、鉴权错误、重定向和超时                               | 空载荷，分信号返回，不保存、不读回错误原文、不跳转       | 同一 Host 回归                                                                                                         |
| OT-04 | 一轮包含失败重试、成功用量、工具完成和结束，再投递重复事件                             | 检查 OTLP 数据、父子关联、未知值、脱敏、按信号选择与去重 | 同一 Agent 回归                                                                                                        |
| OT-05 | 导出中关闭或切换目标，接收端阻塞或失败，关闭运行时                                     | 旧批次不转投，队列有界，业务和退出不被接收器卡住         | 同一 Agent 回归                                                                                                        |
| OT-06 | 桌面和普通 Web 编辑、试连、取消、保存、重新打开、关闭，检查窄屏、主题、键盘和长翻译    | 可发现、可操作，状态与保存一致；远控管理通道被拒         | `packages/ui/test/browser/manual-review/pending/otel-export.test.mjs`、同一 Host 回归                                  |
| OT-07 | 从旧 Collector 配置切到直连，试连、保存、重开、换项目、移除密钥、切回 Collector        | 无凭据串用，直连只发链路，普通 Web 与桌面使用同一校验    | 同一 Host 回归与浏览器验收                                                                                             |
| OT-08 | 真实编码批次经本机回环接收，分别返回 OTLP 应答、Langfuse 入队确认、部分拒收或无关 JSON | 仅直连接受入队回执，路径、认证、项目、用量与开关正确     | 同一 Agent 回归                                                                                                        |
| OT-09 | 在两种模式中选择非回环 HTTP，试连、重开、换目标、停用后撤销许可                        | 未许可时无请求，许可随本机配置生效，凭据仍按目标隔离     | 同一 Host、Agent 回归与浏览器验收                                                                                      |

OT-06 的普通 Web 断线场景由 `packages/client/test/websocketDisconnect-openzwork.test.ts` 验证初始化前和请求发出后的终止行为，浏览器用例另覆盖服务端已提交但回执丢失时的提示、草稿和关闭操作。

OT-04 另由 `apps/zcode-cli/packages/bootstrap/tests/workflow-effective-selection.test.ts` 核对真实专家工作流中每个子轮次的开始与结束各观察一次。OT-05 覆盖在途活动超过容量后切换目标、排队取消与迟到终态，并由 `apps/zcode-cli/packages/bootstrap/tests/protocol-runtime-shutdown.test.ts` 验证协议共用队列在其他关闭步骤超时时仍有且仅有一次关闭机会，并受剩余退出期限限制。OT-06 的桌面通道由 `packages/desktop/test/otelExportAccess-openzwork.test.ts` 使用实际 MessagePort 和连接发布策略验证。浏览器验收保留待人工复核状态，协议和服务回归进入核心 CI。
