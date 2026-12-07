# Zbot 服务

Host 内的 Zbot 状态所有者。规格见 `docs/specs/zbot-openzwork.md`。

- `zbot.sqlite` 只由本模块写入；安全判断只读本模块的数据，不读插件文件。
- 委托只由 AppControl 用例层的回执产生（`observeZbotCommands`）：调用方是名册中的会话，回执已接纳或接纳未知，且带有命令 ID。
- 委托的结束状态只来自对应命令的操作快照；空闲、归档、查询失败不结案。已结束的委托不再改变状态。
- 核心会话一旦记录就固定；只有确认原会话已删除才释放绑定。
- 本模块以 client 身份调用 session-control，写操作带 `{ kind: "extension", pluginId: ZBOT_PLUGIN_ID }` 来源。
- 助理的模型设置只由本模块保存。对话模型的生效值（可用的自定义模型，否则桌面默认模型）由本模块交给助理会话：创建时直接使用；已加载的会话经 V4 `switchModelConfig` 切换；未加载时由 `runtimePreferences` 在下次加载交给 CLI。已交出的值记在名册，同一值只交一次。
- `runtimePreferences` 只给助理工作区的会话叠加后台记忆与压缩模型；Zbot 未启用或会话不属于助理时返回空对象，Host 沿用全局设置。
- 会话未加载时 Host 的切换尝试会失败并保持待交出；发送 V4 命令可能先拉起该工作区的 CLI 进程。
- 自动汇报设置、批次和每日额度由同一个 Zbot 数据库持有。委托状态与汇报事件原子写入，批次在提交前固定内容和目标。多个 Host 共享认领与额度，回执不确定时复用同一请求 ID。
