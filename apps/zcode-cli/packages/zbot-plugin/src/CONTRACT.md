# Zbot 助理 Hook

随包 Zbot 插件提供启用开关、岗位模板和一个进程 Hook。CLI 按 Host 的 `ZCODE_STORAGE_DIR` 核对真实目录和助理 ID，在专属工作区按 `.zbot/assistant.json` 注册。小 bot 还必须匹配绑定会话。

- `UserPromptSubmit`：读取项目根的 `SOUL.md`，有内容时连同决策和记忆的使用提醒返回。资料最多附加 8,000 字符并提示截断。链接、特殊文件和超过 1 MiB 的文件不读取。
- `PreToolUse`：`Write`、`Edit` 写入本助理项目根的 `SOUL.md` 时返回 `allow`，目标是符号链接或位于其他目录时不作判断。Hook 出错时不影响原有权限流程。

Hook 不写文件，也不访问网络。规格见 `docs/specs/zbot-openzwork.md`。
