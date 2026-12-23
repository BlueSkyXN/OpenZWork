# 企业来源与 Agent

[企业模型与技能接入](../../../../../docs/specs/enterprise-resources-openzwork.md) 定义企业资源、所有者和验收。CLI 与 Host 使用同一配置根。协议入口经 Host 凭据桥逐次解析企业鉴权，独立运行经本机凭据库解析。未启用时不调用企业网络服务。实时技能目录监听已发布快照，个人同名技能和企业限定名分别可用。

企业连接的 `credentialMode: none` 由已核验当前连接的请求来源显式返回 `anonymous: true`。执行器只在收到这一信号时允许无鉴权发送，并在最终传输前移除 SDK 补充的认证头。其余缺失凭据的请求仍按原错误中止。

手动安装企业推荐插件时，`plugins/install` 可传 `expectedVersion`。目标包必须自带清单，插件名和版本都应完全相同。预校验不承诺版本可用，最终检查在已有插件存储锁内、缓存激活前完成。插件缺失、名前后不符或版本不符时返回错误诊断，不默认安装其他版本。其他安装入口保持原行为。

运行中的会话按已发布的快照切换技能版本，撤回后再次按限定名加载也要拒绝。受管 Worker 可能早于企业接入启动，保留现有 V4 命令前刷新屏障。运行时仅用凭据条目的存在性决定启动时准入，解密留到实际发送前。测试入口为 `apps/zcode-cli/packages/adapters/tests/skill-catalog.test.ts` 和 `apps/zcode-cli/packages/bootstrap/tests/enterprise-provider.test.ts`。

实时技能目录只读取当前用户配置对应数据根的企业快照。跳过用户配置或使用独立配置文件时，不加载或监听进程默认企业目录。标准配置指向另一数据根时，读取和监听同一数据根。个人技能诊断使用 `~/.openzwork/skills`，项目继续兼容 `.zcode/skills`。
