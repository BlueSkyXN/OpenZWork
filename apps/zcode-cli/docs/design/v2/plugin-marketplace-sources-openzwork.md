# CLI 插件市场来源

`plugins marketplace list` 列出当前 Host 已启用的来源。新配置可以为空，随包插件通过 `plugins list` 查看。

`plugins marketplace add <来源>` 返回本地市场 ID。同一个地址沿用原 ID，不同来源可以使用同一个清单名称。脚本应保存添加结果中的 `id`，使用 `plugins install <插件名>@<本地市场ID>` 安装，并以同一 ID 调用 `plugins marketplace update` 或 `remove`。移除来源后仍可使用或卸载原先安装的插件，重新添加原地址后可继续更新。

安装时按运行时发现规则校验插件技术名。市场条目和包内清单都使用同一名称，展示名可单独本地化。目录源与 ZIP 源遇到无效名称时均在激活前终止，不写入新的安装记录。回归见 `packages/bootstrap/tests/plugins-protocol.test.ts`。

[来源身份、升级与验收规则](../../../../../docs/specs/plugin-marketplace-sources-openzwork.md)
