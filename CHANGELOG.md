# OpenZWork 更新记录

## 4.2.0+openzwork.7

- **升级提示**　使用企业服务时，请退出共用同一数据目录的旧进程，一起升级桌面应用和独立 CLI。旧版不能正确识别新快照中的模型授权。需要回退时，请先等 Zbot 在途报告完成，并在新版断开企业服务。详见[安装与升级](https://github.com/BlueSkyXN/OpenZWork/releases/tag/v4.2.0%2Bopenzwork.7#安装与升级)。
- **OpenTelemetry 与 Langfuse**　在「设置 → 常规 → OpenTelemetry」选择自有 Collector，或直接连接 Langfuse v4。默认关闭导出，模型名可单独开启。直连仅发送链路，Collector 可同时接收链路、指标和日志。支持按接收目标允许非回环 HTTP，试连和导出前请留意明文传输提示。详见[配置与验证](docs/specs/otel-export-openzwork.md)。
- **企业服务**　修正同地址重连、并发同步和多窗口修改模型密钥时的状态冲突。撤回后重新发布的模型需要重新授权，单项凭据读取失败不再影响其他模型。独立终端能发现企业服务的首次接入和重连。
- **企业资源**　本机停用依赖时暂停相关技能，恢复时保留每个技能的开关。独立配置和工作流子会话按各自的配置读取技能。过长的企业命令会在执行前提示缩短，插件安装会核对技术名。桌面更新与其他产品下载分开展示。
- **中文记忆和 Zbot**　已开启工作区记忆时，没有空格的中文更正也可以进入常规记忆提取。Zbot 跟进委托时保留长回复的首尾，区分完成、待处理、失败和中断等状态，按本人最新决定核对后续工作。

[查看与上一版的全部差异](https://github.com/BlueSkyXN/OpenZWork/compare/v4.2.0%2Bopenzwork.6...v4.2.0%2Bopenzwork.7) · [发行文件和第三方材料说明](https://github.com/BlueSkyXN/OpenZWork/releases/tag/v4.2.0%2Bopenzwork.7)

## 4.2.0+openzwork.6

- **可选企业服务**　同一个 OpenZWork 安装包现已支持企业资源。默认未连接。你可以在桌面版「设置 → 企业服务」自行填写清单地址，或通过 `openzwork enterprise` 连接静态 HTTPS 目录或兼容服务。个人模型与企业模型分别管理。
- **按需同步**　管理员可以只下发模型，也可以提供技能包、MCP、插件、智能体、命令和提示词等资源。客户端按分类更新，读取失败时保留上次可用的版本。成功同步后，已撤下的资源停止从企业目录提供。详见[接入说明与示例](docs/openzwork/enterprise/README.md)。
- **首次使用引导**　引导期间刷新本机设置，会保留当前步骤和未提交的选择。重新打开引导时显示已保存的偏好。
- **工程维护**　改进 CLI 进程和目录监听的集成测试时限，补充 Host 输出管道断开场景的回归测试与诊断。

[查看与上一版的全部差异](https://github.com/BlueSkyXN/OpenZWork/compare/v4.2.0%2Bopenzwork.5...v4.2.0%2Bopenzwork.6) · [历史发行版本](https://github.com/BlueSkyXN/OpenZWork/releases)
