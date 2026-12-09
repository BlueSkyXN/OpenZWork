# Zbot 助理 Hook

随包 Zbot 插件提供启用开关、岗位模板和一个进程 Hook。CLI 只在项目根带 Host 写入的助理标记 `.zbot/assistant.json` 时注册它。

- `UserPromptSubmit`：读取项目根的 `SOUL.md`，有内容时作为附加上下文返回，超过长度上限的部分不附加并提示。
- `PreToolUse`：`Write`、`Edit` 写入本助理项目根的 `SOUL.md` 时返回 `allow`，目标是符号链接或位于其他目录时不作判断。Hook 出错时不影响原有权限流程。

Hook 不写文件，也不访问网络。规格见 `docs/specs/zbot-openzwork.md`。
