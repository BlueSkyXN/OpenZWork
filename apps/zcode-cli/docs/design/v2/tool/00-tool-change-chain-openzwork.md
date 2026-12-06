# OpenZWork 小 bot 工具审批

工具注册、权限判定和回执沿用[上游工具改动链](00-tool-change-chain.md)。小 bot 的工具范围按当前会话从 Host 读取，子任务继承这份动态范围。CLI 核对文件操作的最终路径，有只读绑定时通用执行、委派与外部 MCP 调用逐次取得本人授权。规则与验收见 [Zbot 规格](../../../../../../docs/specs/zbot-openzwork.md)。
