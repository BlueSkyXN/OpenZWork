# 企业来源与 Agent

[企业模型与技能接入](../../../../../docs/specs/enterprise-resources-openzwork.md) 定义企业资源、所有者和验收。CLI 与 Host 使用同一配置根。协议入口经 Host 凭据桥逐次解析企业鉴权，独立运行经本机凭据库解析。未启用时不调用企业网络服务。实时技能目录监听已发布快照，个人同名技能和企业限定名分别可用。

企业连接的 `credentialMode: none` 由已核验当前连接的请求来源显式返回 `anonymous: true`。执行器只在收到这一信号时允许无鉴权发送，并在最终传输前移除 SDK 补充的认证头。其余缺失凭据的请求仍按原错误中止。

手动安装企业推荐插件时，`plugins/install` 可传 `expectedVersion`。目标包必须自带清单，插件名和版本都应完全相同。预校验不承诺版本可用，最终检查在已有插件存储锁内、缓存激活前完成。插件缺失、名前后不符或版本不符时返回错误诊断，不默认安装其他版本。其他安装入口保持原行为。

运行中的会话按已发布的快照切换技能版本，撤回后再次按限定名加载也要拒绝。独立 TUI 即使启动时没有快照也监听发布点，首次接入、退出和重连自动更新模型目录，不创建企业目录。独立 TUI 打开模型选择器和执行 `/model` 时先刷新注册表，补上系统未投递的文件事件。受管 Worker 可能早于企业接入启动，保留现有 V4 命令前刷新屏障。运行时仅用凭据条目的存在性决定启动时准入，解密留到实际发送前。测试入口为 `apps/zcode-cli/packages/adapters/tests/skill-catalog.test.ts` 和 `apps/zcode-cli/packages/bootstrap/tests/enterprise-provider.test.ts`。

主会话实时目录、脚本与专家工作流子会话、`listZCodeSkills` 和 `inspectZCodeSkill` 用同一规则定位企业快照，发现和正文加载使用同一配置根。跳过用户配置或使用独立配置文件时，向技能适配器显式传入 `null`，不读取或监听默认企业目录。另一用户目录下的标准 `.openzwork/cli/config.json` 只对应该目录的企业快照。当前用户的标准配置按调用方环境中的 `ZCODE_DATA_BASE_DIR` 选择数据根，未传环境时沿用进程环境。实时目录按解析后的企业根区分共享实例。调用方注入的技能端口和显式根列表保留原有边界。覆盖见 `apps/zcode-cli/packages/bootstrap/tests/skills.test.ts` 的 OZ-F017 用例。

个人技能诊断使用 `~/.openzwork/skills`，项目继续兼容 `.zcode/skills`。

本机停用已安装版本的 `SKILL.md` 时，先在当前版本集合中排除该项，再解析直接与间接依赖。主会话、工作流子会话和查询接口的列表及正文都只使用可用集合。工作流按父会话实时目录已采纳的开关读取，不新增监听器。恢复依赖不改下游开关，旧版本路径只影响旧版本。已发送的历史保持不变。
