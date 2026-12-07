# Zbot 资料 Hook

随包 Zbot 插件只提供启用开关、岗位模板和这个 `UserPromptSubmit` Hook。CLI 只在项目根带 Host 写入的助理标记 `.zbot/assistant.json` 时注册它。Hook 读取项目根的 `.zbot/profile.md`（由 Host 的 Zbot 服务写入），有内容时作为附加上下文返回，没有资料时不输出。Hook 不写文件，也不访问网络。规格见 `docs/specs/zbot-openzwork.md`。
