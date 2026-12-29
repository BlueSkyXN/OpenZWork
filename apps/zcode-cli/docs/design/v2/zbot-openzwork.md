# Zbot 在 CLI 中的两处支持

Zbot 是 Host 内的原生功能（[规格](../../../../../docs/specs/zbot-openzwork.md)）。CLI 为它提供助理 Hook；仅生成文本的输入是扩展端口的通用能力，Zbot 的结果回流不使用它。

## 仅生成文本的输入

扩展端口的 `sessions.sendToSession` 可显式提交 `textOnly: true`，只有可信扩展来源可以使用此字段。按原会话和请求 ID 接纳后，队列、恢复与执行保留该轮来源。该轮工具列表为空，流式或最终响应中的工具调用均不交给执行器；供应商主动发回的工具参数、调用和结果在生成工具卡片前丢弃。模型结束时没有正文则报告模型错误。下一条本人输入重新使用项目原有权限。旧端无法识别时拒绝该请求。

在[工具变更链](tool/00-tool-change-chain.md)中，这项限制贯穿模型请求、流式投影、执行与历史写入。

## 排队中的结果回流

结果回流使用普通输入队列。本人移除或清空排队输入后，CLI 对原命令的查询和同 ID 重试都返回执行前取消（`fault.command.inputCancelled`），与恢复时读取的取消记录一致。立即发送的移出和正常消费仍由执行事实接续。Host 依据取消结果停止该批投递；重启丢失使用独立的 `fault.command.inputDiscardedOnRestart`。

`sendText` 在准入前被拒也会留下 `cancelled` 记录。命令查询和同 ID 重试应保留原有的 `modelUnavailable`、`restoreWarning`、`heldQueueDispositionRequired` 和 `activePrompt` 原因码，避免将准入失败解释为本人撤回。账本暂不可用或同号重试冲突时，Host 继续核对原命令。

## 助理 Hook

随包 Zbot 插件声明一个进程 Hook（`dist/workspace-hook.js`），挂在 `UserPromptSubmit` 和 `PreToolUse`（`Write|Edit`）两个事件上。插件发现时只在会话项目根带 Host 写入的 `.zbot/assistant.json` 时注册它，经软链打开的同一目录同样识别；在项目内单独打开的子目录不注册。`UserPromptSubmit` 从 stdin 的 `workspace_root` 读取项目根的 `SOUL.md` 并作为附加上下文返回，文件不存在或为空时不输出。`PreToolUse` 只在写入目标是本助理项目根的 `SOUL.md`（不是符号链接）时返回 `allow`，其他调用不输出，Hook 出错时按原权限流程处理。

附加资料时一并提醒助理以本人最新明确决定为准，区分讨论、被否决的方案和长期约定。更正时沿用现有[工作区记忆](memory/extraction-openzwork.md)，保留原因与适用范围，不能从记忆推定授权。提醒独立于资料正文，已有工作区无需重写模板或资料。Hook 不读写记忆，也不改变记忆开关。

Node 与 Electron 以 argv 启动脚本，Electron 的 Node 模式由宿主设置；SEA 通过 `__zcode-plugin-host` 调用同一入口。

普通 build 权限要求确认本机会话派工时，CLI 就本次工具调用向 Host 查询许可。权限来自桌面用户选定的目标，许可绑定当前连接、调用和实际输入。Host 在发出会话命令前再次复核。项目显式拒绝或询问、Hook 强制询问、逐次审批和 Plan 等规则沿用原流程。

小 bot 使用普通会话权限。助理 Hook 在每次输入时核对小 bot 的会话 ID，其他会话和子会话使用各自上下文。随包的专项助理模板为 `templates/COMPANION.md`。
