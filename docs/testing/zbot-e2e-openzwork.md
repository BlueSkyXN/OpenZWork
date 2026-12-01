# Zbot 桌面和私聊验收

用例定义见 [Zbot 规格](../specs/zbot-openzwork.md)。桌面使用隔离配置和本地模型回放，飞书投递使用受控收件人。真实飞书同一人交办和接收独立记录。

| 用例      | 操作与观察                                                                                                              |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| ZB-01、07 | 从空配置的随包市场启用 Zbot，授权后打开面板。发送首条消息、关闭重开并重启，核对大脑 ID 和岗位说明。撤销权限后再次打开。 |
| ZB-02、03 | 续办同一目标的两个操作；每次以各自回执验证状态，待审批、失败、离线和重启时检查原任务入口与重复发送。                    |
| ZB-04、05 | 从已办委托查原任务。分记忆关、开验证查找范围，核对插件工作区联网 hook 的匹配。                                          |
| ZB-06     | 本人私聊选择大脑，桌面核准收件人后再选。换绑和另一 Bot 选同一个大脑时均不得收到迟到结果。                               |

## 本地回放

从仓库根目录运行以下命令。桌面用例会创建隔离配置，从随包商店启用 Zbot。回放模型在本机返回工具调用和回复，Host 和 CLI 执行真实的派工、审批、检索和跟进。

```sh
ZCODE_E2E_MANUAL_REVIEW=1 E2E_PROVIDER_HTTP_MODE=replay \
E2E_PROVIDER_REPLAY_FIXTURE_PATH=packages/desktop/test/e2e/fixtures/upstream/plugin-management/zbot-bundled-openzwork.json \
pnpm --filter @zcode/desktop test:e2e:serial --spec ./test/e2e/plugins/extensions/manual-review/pending/zbot-bundled-openzwork.test.ts
```

`pnpm --filter @openzwork/zbot-plugin test` 检查历史分页、未知接纳的原请求重试、同目标多次委托、岗位 hook 和飞书接收人。飞书场景使用 BotsService 和本地记录器，检查实际投递的收件人及换绑后的迟到回复。
