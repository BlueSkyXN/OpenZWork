# 企业动态工作流推荐值

OZ-F017。仅识别 features 中精确匹配的 `dynamicWorkflow`。有效的个人 dynamicWorkflowMode 优先，缺省时读取当前 Host 的已发布快照。enabled 为 false 时推荐 disabled，true 时推荐 alwaysOn。未配置、已撤回、快照无法读取或低于 minClientVersion 时沿用 OpenZWork 的 alwaysOn。比较客户端版本时忽略构建元数据，无法比较则跳过该条目。不把推荐值写进个人设置或作为个人选择推给其他 Host。

```text
本机设置变更或同步服务发布/撤回 → Host 重新读取个人选择及当前快照
                            → 按 CLI 串行更新 workspace 策略
Desktop continuous ─┐
                    ├→ 同一 Host 等待已入队策略 → create / resume / V4 使用同一优先级
手机 replayable ────┘
```

CLI 继续消费既有 workspace/updateDynamicWorkflowPolicy 及会话参数。用户重新选择默认时读取当前推荐值。功能目录和已在线的 CLI 在原有策略队列中更新，设置或快照变化不启动空闲 CLI。此项仅影响 Host 提供的运行时策略，自动化页本身的入口保持原有布局。

| 场景                             | 验收                                                       | 证据                                                     |
| -------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------- |
| 企业关闭、个人显式选择及恢复默认 | 真实 Host 在两种投递模式下发出相符的工作区策略和建会话参数 | packages/services/test/enterpriseDynamicWorkflow.test.ts |
| 高版本、撤回与无效数据           | 跳过无法适用的建议，恢复原有功能                           | 同上                                                     |
