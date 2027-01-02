# 辅助模型界面

通用的「继承或自定义模型加思考强度」控件，以及设置页里后台记忆与上下文压缩的模型设置。控件的值是继承某个来源或自定义的模型选择，可继承的来源由调用方给出；设置页只有「继承会话模型」一项，保存为 `null`。设置页的状态保存在所在设备的应用设置。规格见 `docs/specs/auxiliary-models-openzwork.md`。

[OZ-F019](../../../../apps/zcode-cli/docs/design/v2/compact/chapters-openzwork.md) 的重构开关和选项写入本设备的 compactionStrategy 与 reconstructionOptions。新建或冷恢复会话时读取，独立于记忆开关和辅助模型选择。默认使用标准压缩，额外模型请求默认关闭。

[OZ-F020](../../../../docs/specs/session-title-generation-openzwork.md) 的会话标题策略与生成模型写在同一设置页的另一张卡片。策略为 auto / first_input / off；模型未设置时继承会话模型。新建或冷恢复会话时读取。
