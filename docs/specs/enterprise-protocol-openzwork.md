# OpenZWork Enterprise v1 资源协议

企业资源服务默认关闭。启用后，用户指定一个清单 URL，可选用静态站点或带鉴权的服务。只读站点只需提供清单和列出的资源，客户端不得推断存在管理、上报或投稿接口。

## 快速接入

- [最简目录](../openzwork/enterprise/examples/minimal/manifest.json) 只含一个 Provider。将整个目录放到静态站点，在客户端填写 manifest.json 的 URL。
- [完整目录](../openzwork/enterprise/examples/full/manifest.json) 含全部 11 类资源和一个可校验的技能 ZIP。示例中的 example.org 模型、MCP、市场和更新地址需替换为部署方提供的实际地址。静态目录不开放写入。
- [OpenAPI 3.1](../openzwork/enterprise/openapi.json) 列出动态服务示例路由。部署时与 [JSON Schema 2020-12](../openzwork/enterprise/v1.schema.json) 放在同一目录。Schema 的根对象校验清单，类别文件按类别名引用，例如 `v1.schema.json#/$defs/skills`。上报、投稿、回执分别引用 report、contribute、receipt。URL 策略、ID 唯一性和模型引用完整性还须按本文检查。

在仓库根目录运行 `python3 -m http.server 8080 --bind 127.0.0.1 --directory docs/openzwork/enterprise/examples`，可用 `http://127.0.0.1:8080/full/manifest.json` 验证本机读取。

## 读取与发布

```text
管理员 → 发布不可变资源与附件 → 服务端切换 manifest.revision
客户端 → GET 清单 → 校验 schemaVersion 与资源引用 → GET 有变化的类别
       → 按类别校验全部条目 → 同步服务接纳有效版本 → 资源消费者按权限使用
```

服务端维护资源版本，客户端同步服务维护本地快照。相同服务和类别的 revision 是不透明字符串，相同值必须对应相同内容，不能按字符串大小比较。撤销资源时发布新的类别版本，返回剩余条目，清空用空 items。请求失败、类别内容无效时不应当作清空。共享包只校验数据，不持有同步状态，不执行命令、不安装资源、不修改用户设置。

- 清单需要 `schemaVersion: 1`、`id`、`name`、`revision` 和 `resources`。每个类别可省略，出现时必须有 `revision` 和 `url`。`syncInterval` 以秒计，为正整数，客户端决定实际调度下限。
- 类别文件为 `{schemaVersion: 1, items: [...]}`。同类 ID 唯一，区分大小写，长度 1–128，首字符为 ASCII 字母或数字，其余允许字母、数字、点、下划线、连字符。拒绝未知字段、未知类别和其他主版本。模型 ID 可含厂商命名空间。
- URL 相对**所在文档的 URL** 解析。清单中的资源及写入地址相对清单，下载地址相对类别文件。使用 HTTPS，本机联调可用回环 HTTP。禁止 URL 用户信息、内嵌凭据和协议相对路径。服务令牌通过 Authorization 请求头传递，限已授权的服务源，不得随跨源引用转发。Provider 的模型凭据由用户单独提供。
- 读取接口以 GET 返回 UTF-8 JSON，成功状态 200。支持条件请求的服务可用 ETag 和 304 复用已有响应。认证失败用 401 或 403，资源不存在用 404。服务端可按角色裁剪清单与类别，必须对实际资源和下载再次鉴权。

## 类别与权限

| 类别                      | 数据约束与生效边界                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| providers                 | 名称、api、非空模型目录。五种协议与现有 Provider 一致，默认模型须在目录中。credentialMode 为 user-provided 或 none，禁止下发密钥、请求头或凭据。    |
| skills                    | 名称、版本、downloadUrl、ZIP 的 SHA-256 十六进制摘要，可附字节数和依赖 ID。安装策略为 auto、recommended 或 optional，由客户端安装策略决定是否执行。 |
| mcp                       | http 与 sse 使用 url，stdio 使用 command 和可选 args。只提供声明，禁止从同步结果直接启动命令。                                                      |
| marketplaces、plugins     | 市场通过 source 指定来源，插件用 marketplaceId 引用市场。安装前沿用本地来源与信任检查。                                                             |
| features、settings        | 功能提供布尔开关和可选最低版本。设置只接受字符串、数字或布尔值。客户端仅消费已登记 ID 并校验具体取值，禁止按任意键批量写入配置。                    |
| updates                   | 按产品、平台、架构、版本和可选通道提供下载信息。下载链接不授予替换程序的权限。                                                                      |
| agents、commands、prompts | 名称与纯文本 content，可附说明。展示或导入前按对应产品权限处理，禁止将正文作为脚本执行。                                                            |

## 可选写入

清单可单独声明 `endpoints.report` 与 `endpoints.contribute`。只有明确启用对应操作才允许 POST。响应为 `{accepted:true,id:string}`。上报按 reportId 去重，只发送设备标识、客户端版本、清单版本、时间和资源结果，失败原因使用短代码。投稿只接受用户主动选择的技能或文本内容，由管理员审核后另行发布。禁止上传令牌、模型凭据、会话和本地路径。管理操作另行鉴权，客户端不使用管理接口。

### 管理端参考接口

动态服务示例以 `/openapi/openzwork/v1/manifest` 为入口。管理端使用独立的 `/api/enterprise/` 路由，要求平台登录并校验管理角色。本地离线工具只绑定回环地址。管理员读取 overview 后，通过 publish 创建版本或通过 activate 切换已有版本。二者都携带 expectedVersion，首次发布为 null，版本冲突时返回 409，管理端重新读取状态后由操作者确认。activate 的 version 为 null 时撤回该资源。

发布技能时提交平台文件定位信息 archive，服务端读取 ZIP，生成下载链接、长度与摘要并填入技能条目。离线工具可先把 ZIP 提交到 upload 换取定位信息。通过 review 接受或拒绝投稿，接受后单独执行发布。清单和普通客户端令牌均不授予管理权限。

## 验收

| 场景                   | 预期                                                                       | 验证层与文件                                                     |
| ---------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 静态服务与机器可读契约 | 最简和完整目录可读，附件摘要与长度匹配，发布的 schema 与运行时对象结构一致 | 共享包场景测试 `packages/shared/test/enterpriseProtocol.test.ts` |
| 非法输入与兼容边界     | 拒绝未知版本、重复 ID、不合法 URL、额外密钥、无效模型与不匹配的 MCP 参数   | 同上                                                             |
| 可选写入               | 合法报告和文本投稿可校验，拒绝额外私密字段与任意错误文本                   | 同上                                                             |
