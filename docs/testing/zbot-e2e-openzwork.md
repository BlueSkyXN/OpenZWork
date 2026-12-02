# Zbot 桌面和私聊验收

用例定义见 [Zbot 规格](../specs/zbot-openzwork.md)。桌面使用隔离配置和本地模型回放，飞书投递使用受控收件人。冷启动回放等待原 Electron 退出，再由 CLI 请求唤起。测试将系统打开协议的动作接到同一配置的新 Electron 进程，并在打开面板前核对原会话 ID。

| 用例      | 操作与观察                                                                                                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| ZB-01、07 | 从空配置的随包市场启用 Zbot，授权后打开面板。发送首条消息、关闭重开并重启，核对大脑 ID 和岗位说明。撤销权限后再次打开。                   |
| ZB-02、03 | 续办同一目标的两个操作；每次以各自回执验证状态，待审批、失败、离线和重启时检查原任务入口与重复发送。                                      |
| ZB-04、05 | 从已办委托查原任务。分记忆关、开验证查找范围，核对插件工作区联网 hook 的匹配。                                                            |
| ZB-06     | 本人私聊选择大脑，桌面核准收件人后再选。换绑和另一 Bot 选同一个大脑时均不得收到迟到结果。                                                 |
| ZB-08     | CLI 保存人设和交办、桌面审批、独立 Chromium 页面修改记忆。网页提交后丢弃接纳回执，刷新重试，核对原请求 ID、唯一输入与恢复可用的发送按钮。 |
| ZB-09、10 | 隔离配置下模拟平台事件，通过真实本机端口与长连接锁交接、重投、换绑及取消。在插件回归中检查大行预览、并发写盘与长委托列表。                |
| ZB-11、12 | 从 Zbot 打开目标会话的普通提问，提交并核对回执。两次续办分别展示对应回合的结果，引用其中一次交付修改。                                    |

## 本地回放

从仓库根目录运行以下命令。桌面用例会创建隔离配置，从随包商店启用 Zbot。回放模型在本机返回工具调用和回复，Host 和 CLI 执行真实的派工、审批、检索和跟进。

```sh
ZCODE_E2E_MANUAL_REVIEW=1 E2E_PROVIDER_HTTP_MODE=replay \
E2E_PROVIDER_REPLAY_FIXTURE_PATH=packages/desktop/test/e2e/fixtures/upstream/plugin-management/zbot-bundled-openzwork.json \
pnpm --filter @zcode/desktop test:e2e:serial --spec ./test/e2e/plugins/extensions/manual-review/pending/zbot-bundled-openzwork.test.ts
```

`pnpm --filter @openzwork/zbot-plugin test` 检查历史分页、未知接纳的原请求重试、同目标多次委托、岗位 hook 和飞书接收人。其中 Hook 回归覆盖项目根的软链、会话内切换目录、独立子项目、脚本故障、CLI 插件宿主和旧缓存升级。飞书场景使用 BotsService 和本地记录器，检查实际投递的收件人及换绑后的迟到回复。

核心运行时用例 `zbot-text-only-openzwork.test.ts` 覆盖流式及非流式汇报，验证工具处理函数、历史工具行和后续本人输入。`v4-extension-input-source.test.ts` 通过真实队列、SQLite 和冷恢复核对本次限制。桌面回放还要求汇报请求携带已更新的助理记忆，工具列表为空或省略。

发行包验收从解压后的程序运行 `zcode zbot --help` 和 `zcode zbot daemon "测试 Bot"`。空配置应提示如何启用和配对，已绑定的隔离配置用于长连接回放。系统协议关联和真实飞书租户需要在安装了对应桌面版本、已完成本人配对的机器上验收。
