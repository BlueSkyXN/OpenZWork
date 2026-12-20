# 可选企业服务 v1（OZ-F017）

用户可以在 OpenZWork 本机桌面端的「设置 → 企业服务」中连接一个企业清单地址。未连接时不发企业请求、不启动企业同步计时器、不创建企业配置。服务既可以是静态站点，也可以是实现[同一协议](enterprise-protocol-openzwork.md)的管理应用。客户端不内置任何组织地址或凭据。管理员发布模型、技能、功能推荐或安装包链接无需重新构建应用。

## 权威状态与边界

```mermaid
sequenceDiagram
  participant U as 本机设置
  participant H as 本机 Host
  participant S as 企业资源源
  participant A as 资源适配器
  U->>H: 连接或立即同步
  H->>S: 查询清单和变化的分类
  H->>A: 校验来源、资源和依赖
  A-->>H: 可用条目与失败原因
  H->>H: 按连接代次原子发布当前快照
  H-->>U: 返回版本、状态与可执行操作
  opt 已开启回报且服务支持
    H->>S: 逐项结果
  end
```

- [同步服务](enterprise-sync-openzwork.md)独占连接、令牌、定时、缓存和结果。界面只持有草稿和最近一次读到的状态。切回窗口和打开页面重新读本机状态，旧请求不覆盖新操作。显示当前清单修订和上次成功时间。同步失败时展示错误原因。每个已接入的数据根只有一个有效来源，切换前需确认退出。
- 本机设置页固定使用本机 Host。手机远控和远程工作区不能通过该入口控制桌面凭据。远程模型、命令或技能不复制本机凭据或资源。现有个人导入、预设和用户配置保持独立。
- [模型和技能](enterprise-resources-openzwork.md)从独立来源加载。企业模型的连接字段由企业管理，成员可在企业服务页补充或清除当前端点的本地 API Key。同一设置页中的多个企业模型服务共用一份本机模型设置订阅，按各自端点维护密钥草稿。个人模型表单、重排和删除排除企业条目。技能目录分别显示可安装、已安装、停用、分类错误，保留原技能开关，不提供个人目录的删除或复制。
- 用户可对照地址启用 HTTP/SSE MCP。stdio 仅展示启动定义，不执行。阅读子智能体或命令正文后可决定启停。提示词可手动复制。企业插件市场和插件由员工确认后加入本机，沿用现有安装、信任和来源机制；关闭企业服务保留已由用户安装的插件。只使用确切的来源标识。
- 功能和设置只应用有对应消费者的字段。动态工作流尊重员工已有选择。更新入口按平台、架构和 updates.channel（默认 stable）选择 Desktop 包，沿用 OpenZWork 的四段数字顺序，只有更高版本提示可更新。点击打开下载链接，不自动安装，也不把下载计为完成升级。
- 回报默认关闭。仅在明确选择后回报资源处理状态，操作失败不视为资源安装失败。投稿只发送用户主动输入、预览的名称及文本，支持 SKILL.md、子智能体、命令与提示词。完整投稿超出协议字节限制时提示缩短内容，保留草稿且不发送。断开前用紧凑的确认框显示企业名称和受影响的数据，移除当前企业来源，不删除个人配置。回报开关、退出确认、投稿和未提交的模型密钥绑定当前连接。同一地址退出再连接也要重置旧草稿。技能安装和提交还需核对当前目录代次。

## 验收场景

| 场景 | 设置、操作、预期 | 证据入口 |
| --- | --- | --- |
| 桌面接入 | 干净目录打开设置，连接回环清单，确认企业名和版本，刷新后退出 | packages/desktop/test/e2e/settings/enterprise/manual-review/pending/enterprise-source.test.ts |
| 连接与退出 | 未连接、手动连接、确认与取消退出、重试失败均只修改当前来源 | packages/ui/test/enterpriseSettings-openzwork.test.ts |
| 资源操作 | 仅操作确认过的来源和版本，技能安装、MCP、插件、投稿和密钥有单独的成功与失败反馈 | packages/ui/test/enterpriseSettings-openzwork.test.ts |
| 来源与更新 | 相同基准修订 10 与 9、不同系统、错误渠道与无升级时选择准确 | packages/ui/test/enterpriseSettings-openzwork.test.ts |
| 资源生命周期 | 企业独立模型凭据、技能版本、失败保旧与撤回、重放隔离 | packages/services/test/enterprise-resources.test.ts、packages/services/test/enterprise-sync.test.ts |
| 兼容服务 | 同一实现分别连接最小静态目录、完整目录和企业全栈应用 | packages/shared/test/enterpriseProtocol.test.ts、开发环境联调 |
