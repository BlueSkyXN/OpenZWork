# Zbot 原生界面

侧栏入口、Zbot 面板和「设置 → Zbot」分区。「待处理」的就地处理用 `V4PaneConversationProvider` 为原会话挂分屏数据面，复用原会话的 `V4InteractionDialogs`，同一时间只挂一条。状态全部来自 Host 的 `IZbotService`（`packages/services/src/zbot-openzwork`），界面只保存输入草稿；与助理的对话在标准会话界面进行。

「模型」栏复用 `auxiliary-models-ui` 的模型选择控件，模型候选取自与 Zbot 服务同一个 Host 的 `modelSelectionService`。
