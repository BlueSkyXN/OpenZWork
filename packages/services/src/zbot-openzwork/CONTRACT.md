# Zbot 服务

Host 内的 Zbot 状态所有者。规格见 `docs/specs/zbot-openzwork.md`。

- `zbot.sqlite` 只由本模块写入；安全判断只读本模块的数据，不读插件文件。
- 委托只由 AppControl 用例层的回执产生（`observeZbotCommands`）：调用方是名册中的会话，回执已接纳或接纳未知，且带有命令 ID。
- 委托的结束状态只来自对应命令的操作快照；空闲、归档、查询失败不结案。已结束的委托不再改变状态。
- 核心会话一旦记录就固定；只有确认原会话已删除才释放绑定。
- 本模块以 client 身份调用 session-control，写操作带 `{ kind: "extension", pluginId: ZBOT_PLUGIN_ID }` 来源。
