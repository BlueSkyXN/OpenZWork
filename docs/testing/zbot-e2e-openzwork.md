# Zbot 验收

用例定义见 [Zbot 规格](../specs/zbot-openzwork.md)。

| 用例              | 回归                                                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZB-01～04、07、10 | `packages/services/test/zbotNative-openzwork.test.ts`：真实 `zbot.sqlite` 与可控的 AppControl，覆盖启用判断、专属工作区与模板、第一条消息创建核心会话、只记录名册会话已接纳的命令、按命令跟进到完成并写预览、返工出处、核心会话删除后释放、已结束委托上限。 |
| ZB-06             | 同上覆盖资料按修订号保存与冲突；`apps/zcode-cli/packages/zbot-plugin/tests/hook.test.ts` 用真实插件发现、Hook 执行器与 CLI 插件宿主验证只在带助理标记的项目根注册并注入资料，覆盖软链、子目录和 Node/Electron/SEA 的 argv。                                 |
| ZB-01、05、08     | `packages/ui/test/zbotNavEntry-openzwork.test.ts`：入口按启用状态显示、待处理数量、第一条消息创建并打开会话、打开已有会话。                                                                                                                                 |
| 仅生成文本        | `apps/zcode-cli/packages/core/tests/zbot-text-only-openzwork.test.ts`、`apps/zcode-cli/packages/bootstrap/tests/v4-extension-input-source.test.ts`。                                                                                                        |

ZB-08 的网页远控与 ZB-09 的宽度、主题和语言需要在桌面与已配对网页上实际打开面板验收。
