# Zbot 验收

用例定义见 [Zbot 规格](../specs/zbot-openzwork.md)。

| 用例                      | 回归                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ZB-01～04、07、10         | `packages/services/test/zbotNative-openzwork.test.ts`：真实 `zbot.sqlite` 与可控的 AppControl，覆盖启用判断、专属工作区与模板、第一条消息创建核心会话、只记录名册会话已接纳的命令、按命令跟进到完成并写预览、返工出处、核心会话删除后释放、已结束委托上限。                                                                                                                                                                                                              |
| ZB-06                     | 同上覆盖资料按修订号保存与冲突；`apps/zcode-cli/packages/zbot-plugin/tests/hook.test.ts` 用真实插件发现、Hook 执行器与 CLI 插件宿主验证只在带助理标记的项目根注册并注入资料，覆盖软链、子目录和 Node/Electron/SEA 的 argv。                                                                                                                                                                                                                                              |
| ZB-01、05、08             | `packages/ui/test/zbotNavEntry-openzwork.test.ts`：入口按启用状态显示、待处理数量、第一条消息创建并打开会话、打开已有会话。`packages/ui/test/zbotSettingsSection-openzwork.test.ts`：设置开关反映 Host 状态、经 Zbot 服务写入、失败时提示并保持原状态。`zbotNative-openzwork.test.ts`：没用过时读总览不建立专属项目，关闭后总览为空，重新开启沿用原核心会话。                                                                                                            |
| 仅生成文本                | `apps/zcode-cli/packages/core/tests/zbot-text-only-openzwork.test.ts`、`apps/zcode-cli/packages/bootstrap/tests/v4-extension-input-source.test.ts`。                                                                                                                                                                                                                                                                                                                     |
| ZB-11～16                 | `packages/services/test/zbotNative-openzwork.test.ts` 覆盖模型设置的保存、创建时按自定义模型、已加载即切换且同值只交一次、未加载时由运行时偏好交出一次、继承默认模型随之切换、后台模型覆盖全局；`apps/zcode-cli/packages/bootstrap/tests/assigned-session-model-openzwork.test.ts` 覆盖 CLI 冷恢复后切换；`packages/ui/test/zbotModelForm-openzwork.test.ts`、`sessionModelFollow-openzwork.test.ts` 覆盖面板与输入框跟随规则。                                          |
| ZB-01、08、09、11、12、16 | 桌面 E2E `packages/desktop/test/e2e/conversation-session/zbot/conversation-session-zbot-assistant-models.test.ts`（CI desktop e2e）：Zbot 默认开启，在「设置 → Zbot」关闭再打开，开关写入插件的用户级启用状态，侧栏出现入口；面板选自定义模型与非默认档位后发出第一条消息，请求按所选模型与档位；会话开着时改模型，输入框跟随且下一条请求使用新模型；900/480 宽、深浅主题、中英文下面板不超宽并截图；已配对的手机网页打开同一个 Zbot，显示「打开对话」与相同的模型设置。 |
| ZB-17～19                 | `packages/services/test/zbotReports-openzwork.test.ts` 使用同一 SQLite 文件的两个 Host 连接，验证合批、认领、重启、跨日、拒绝退款与超额跳过。`zbot-text-only-openzwork.test.ts` 覆盖流式和非流式汇报中的插话。桌面与网页远控共用设置的交互登记在现有 Zbot E2E。                                                                                                                                                                                                          |

ZB-20～22 由 `zbotSchedules-openzwork.test.ts` 使用真实 Zbot 与自动化数据库覆盖。桌面 E2E 修改最短间隔，已配对网页回读同一个值。

ZB-13（重启后切换）、ZB-14（继承的默认模型变化）、ZB-15（后台模型）由服务与 CLI 测试覆盖。

ZB-23～24 由真实 SQLite、Host 反向 RPC 和 CLI 工具执行器验证。桌面 E2E 通过原生控件添加和撤销项目授权，配对网页不展示管理入口。

ZB-25～27 由真实名册、临时工作区和受控会话端口覆盖，包括双窗口幂等创建、未知回执恢复、模型继承与独立设置、转交归属、暂停失败恢复和目录移除。桌面用例创建小 bot，直接发送一条消息，通过回放请求核对模型和岗位资料；配对网页读回目录并打开同一会话。

ZB-28 由 `zbotNative-openzwork.test.ts` 经 `observeZbotCommands` 覆盖：小 bot 会话的新建、分叉和对其他会话的续办、中断、改名、归档、置顶在调用会话端口前被拒绝、不记委托，操作自己的会话和核心助理照常，停用后放行。
