# Agent OpenTelemetry 导出（OZ-F018）

配置样例与验收见[用户接入规格](../../../../../docs/specs/otel-export-openzwork.md)。本功能不修改工具、模型协议或本地 usage 统计。只接受执行设备用户在个人数据目录中启用的 OTLP/HTTP JSON，保留现有 OTEL 环境清洗规则。

## 目标与交付

未指定 `langfuse` 的历史配置沿用 Collector 的基础地址、可选 Bearer 与所选信号。指定 `langfuse.projectId` 时，整个进程仍复用同一条队列。只编码 traces，发送到实例地址下的 `/api/public/otel/v1/traces`。Host 试连与 Agent 投递使用同一个传输入口。只有直连可接受 [Langfuse 的 OTLP 入队任务应答](https://github.com/langfuse/langfuse/blob/v4.105.0/web/src/server/otel/processOtelIngestion.ts#L272-L281)，普通 Collector 仍严格检查标准应答。任何模式都不记录服务端返回的正文。

Langfuse 直连采用项目 ID 和 Secret Key 的 Basic 认证，并发送同一项目的 `langfuse-project-id` 和 `x-langfuse-ingestion-version: 4`。[Langfuse 的项目校验](https://github.com/langfuse/langfuse/blob/v4.105.0/web/src/__tests__/server/unit/public-api/enforceAuth.servertest.ts#L292-L338)会比对 Basic 用户名与密钥绑定的项目，仅通过 Bearer 和项目头指定目标时，单项目密钥可能忽略不一致的项目头。认证失败不改用其他方式重发。

凭据引用与规范化的接收地址、接收方式、项目 ID 绑定。凭据缺失或不符时不发请求。更换项目与更换接收端使用同一配置版本屏障，不能在重试时把旧任务转投新项目。验收见 OT-07、OT-08。

非回环 HTTP 由执行机器的用户选择。仅当个人配置 `allowInsecureHttp` 为布尔值 `true` 时可向此类地址投递，Collector 与 Langfuse 一致。默认只接受 HTTPS 和原有的回环 HTTP。试连不写入此选择，关闭并撤销后旧批次按配置版本失效。配置根、认证方式和禁止重定向的规则不变。验收见 OT-09。

## 实时事件

```text
AgentRuntime.appendEvent → notifyEventSinks → 当前 App 的只读观察器
子工具原始事件 → 按子会话和子轮次处理；同次调用的父会话展示镜像 → 观察器忽略
TurnStarted → 绑定该轮配置与随机 trace/span ID
模型 queued → failed(cancelled) 且未准入、未开始 → 仅结束排队，不导出模型尝试
模型 queued → admitted → started → completed / failed → 按实际尝试计量
ModelNetworkStatus 终态 / ToolCallResult、ToolCallError → 子 span
TurnComplete、TurnError → 根 span，释放轮次状态
App.close → 解除本会话订阅
协议进程 / 独立 CLI 根实例退出 → 关闭共用队列，按剩余时间排空，超时则放弃
```

- 每个 App 在 bootstrap 装配一次订阅，不挂在 Renderer、传输或回放层。传统 `/expert` 单独创建的子运行时在执行前订阅同一进程级观察器，结束时退订。脚本工作流和普通子代理沿用父运行时转发。MCP App sampling 不发布实时会话事件，不纳入导出范围。按会话和轮次隔离父子关系，进程内仅用原始标识做匹配，出站使用新生成的随机 ID。无对应轮次的后台请求用独立链路。相同模型请求的不同尝试分别记录；只消费真实请求终态，不再叠加 ModelComplete、ModelMetricsSettled、turn 用量或数据库快照。工具只在结束时记录。按有界近期事件键去重。
- OT-04、OT-05：父运行时先转发子工具原始事件，再向父会话发送带 `payload.source = "subagent"` 的镜像。观察器在记录开始、选择接收端和处理终态前忽略工具镜像，单次执行只产生一个 span、一条日志和一次耗时测量。父轮结束后启动的子工具仍沿用子轮配置，切换接收端后旧轮数据失效。没有镜像的调用和独立后台调用照常处理。
- OT-04、OT-05：按会话、轮次、请求 ID 和尝试序号关联模型准入事件。流式和非流式请求仅在排队时取消，即使携带耗时也不产生模型 span、日志或指标。已准入或已开始的取消、普通失败、重试和没有排队记录的直接终态仍按原规则处理。排队和执行共用最多 1024 条活动记录，独立后台请求从首次排队或开始时绑定接收端，实际开始时间用于补算耗时。迟到的排队事件不能重置已开始的尝试，重复终态沿用近期去重规则。
- OT-04、OT-05：轮次和活动各保留最多 1024 条在途绑定。新事件不能挤掉旧绑定；即使近期去重记录已滚动，重复开始也不能覆盖活跃轮次。表满时拒绝新绑定，最多另记 1024 个拒绝标识，直到对应终态。即使中途有空位，也丢弃这些请求后续的准入、开始和终态。释放空位后可接受新请求。若拒绝标识也满，观察器继续处理已有绑定和新轮次，丢弃无法辨别归属的独立事件以及受影响轮次中未绑定的活动；该轮次结束后新轮次正常计量，独立事件在新建观察器后恢复。
- OT-04：执行器通过 `ToolCallError` 上报工具取消。仅当结构化错误类型为 `tool_cancelled` 时，将工具结果记为 `cancelled`，保留耗时，span 状态为 Unset，日志为 INFO，三类信号均省略 `error.type`。普通工具失败仍记为 `error` 和 `tool_error`，不解析错误正文。
- 采用 [GenAI 属性](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/) 和 [OTLP 传输规则](https://opentelemetry.io/docs/specs/otlp/)。对话和错误正文、网络明细和身份字段不进入导出队列。仅白名单状态、计数、耗时和显式允许的模型名可出站。取消单独标识。未报告的用量不补零。
- 按轮次异步取个人配置，独立后台调用在开始时绑定目标。投递和重试前复核版本。配置与当前用户凭据库同目录，采用原进程的装配环境，不能跟随项目 .env 或个人模型文件重定向。新配置从下一轮使用，变更前的批次失效。无配置、关闭和校验失败时不联网。仅为已绑定的令牌读取凭据，Host Agent 用现有解密桥，独立 CLI 用本机凭据库。
- 遵循指标的[单写入者原则](https://opentelemetry.io/docs/specs/otel/metrics/data-model/#single-writer)。进程内按导出配置代次生成随机 `service.instance.id`，同一代次的三类信号共用，不使用持久设备或用户标识。直方图采用 delta 口径。
- 同一协议进程的会话共用一条队列，独立 CLI 的后台任务也借用根实例的队列。最多暂存 256 条摘要，每批最多 64 条，首次入队 150 毫秒后投递，轮次结束时提前发送。单次请求 3 秒超时，临时错误至多重试一次，接收端要求等待超过 3 秒则放弃该批，部分拒收不重发。独立退出最多等待 900 毫秒，受管进程遵循既有全局退出期限和单步 400 毫秒上限。网络、读盘和重试均不进入模型和工具的执行路径。不持久化重试和历史记录。
