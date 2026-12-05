# `zcode zbot` 本机入口

在 CLI 总入口解析 `zbot` 后，按桌面启动指针定位用户的数据根，由原桌面扩展接纳消息。CLI 在发送前保存请求 ID 与正文。同一请求重试复用回执；自动化可用 `send <正文> --request-id <UUID>` 显式传入身份。接收器在读取 Bot 配置前取得数据使用租约，关闭长连接并释放租约后退出。命令和飞书配对步骤见[产品使用说明](../../../../../docs/specs/zbot-openzwork.md)。

扩展端口的 `sessions.sendToSession` 可显式提交 `textOnly: true`。只有可信扩展来源可以使用此字段。按原会话和请求 ID 接纳后，队列、恢复与执行保留该轮来源。工具列表为空，流式或最终响应中的工具调用均不交给执行器。旧端无法识别时拒绝该请求。Zbot 自动汇报使用这一选项。

在[工具变更链](tool/00-tool-change-chain.md)中，这项限制贯穿模型请求、流式投影、执行与历史写入。模型仍可返回汇报文字。供应商主动发回的工具参数、调用和结果在生成工具卡片前丢弃。模型结束时没有正文则报告模型错误。汇报期间的 guide 留在队列，作为下一轮本人输入使用其原有权限。

读取状态、委托、模型和资料的命令向标准输出写 JSON，`--json` 输出紧凑格式。发送和审批返回本次接纳结果；任务后续状态可用 `tasks` 和 `watch` 查看。命令失败时向标准错误输出原因，退出码为 1。带空字符串的资料字段表示清空该字段。

`start` 和显式的 `--wake` 通过已安装桌面注册的协议处理程序启动应用。完整分发包在 `server/entry-zbot.js` 提供私聊接收器，`daemon` 在前台保持运行，接受 SIGINT 与 SIGTERM。它使用用户已配置的飞书 Bot，独立 CLI 或 SEA 安装缺少该入口时提示获取完整发行包。

`chats [标题]` 支持按游标翻页，`questions <session-id>` 读取指定会话的普通提问。`answer <interaction-id> --chat <session-id> --answers JSON` 提交本人回答，JSON 以题目为键、以字符串或选项列表为值。返回的 `accepted` 表示原会话接纳了应答命令；`stale` 表示请求已经结束。`send <正文> --revision-of <委托 key>` 引用原交付向相同会话提出修改，可复用 `--request-id` 核对返工回执。

## 桌面派工授权

核心会话的 CreateSession 与 SendToSession 在普通 build 确认前向本机 Host 查询预授权。本人在桌面选择核心会话、目标与工作范围。Host 从活跃 CLI 连接核对来源，在执行前复核本次派工许可。目标会话按原模式处理接纳后的工作。显式拒绝、单次强制确认与其他会话的审批沿用原流程。

## 工作区 Hook

插件发现按项目根识别 Zbot，支持同一目录的软链和物理路径。资料 Hook 从 runtime 取得稳定的工作区根（stdin 的 `workspace_root`），`cwd` 表示本次事件的执行目录。Node 与 Electron 以 argv 启动 `dist/workspace-hook.js`，Electron 的 Node 模式由宿主设置。SEA 通过 `__zcode-plugin-host` 调用同一入口。用户交办时可以直接使用当前会话的联网工具。

Zbot 0.2.2 的随包缓存要求这个入口存在。读取 0.2.1 旧缓存的用户升级时重新准备插件文件，助理资料与委托仍按原插件 ID 读取。

已绑定助理按每条请求保存待核对输入。多个入口可以继续交办其他任务，命令行使用 `retry --request-id` 核对指定输入。待处理委托优先于完成历史，交付稍后可读时按原操作补取。

`reports pending` 列出原模型已失效且接纳仍无法核实的批次，含批次 ID、模型和委托。`reports resend <批次 ID>` 使用当前模型和新请求 ID 补发，`reports discard <批次 ID>` 放弃该批。再次对旧 ID 操作时提示刷新。
