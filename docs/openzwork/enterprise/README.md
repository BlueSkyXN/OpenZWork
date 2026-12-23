# OpenZWork 企业服务 v1 接入

企业服务默认未连接。你可以在桌面版「设置 → 企业服务」自行填写清单地址，也可以通过命令行接入。管理员可以在妙搭全栈应用中维护资源，也可以使用静态 HTTPS 目录或其他兼容服务。换模型、更新技能、调整推荐值或撤回资源时，只发布对应资源版本即可。客户端按目录修订同步，个人模型和项目配置仍由原来的设置管理。

## 先试一次

在仓库根目录运行以下命令，向本机提供完整的静态示例。示例包附带一个技能，示例中的模型、MCP、市场和更新地址需要替换为实际可用的地址。

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory docs/openzwork/enterprise/examples/full
```

在桌面版「设置 → 企业服务」填写 `http://127.0.0.1:8765/manifest.json`，点击连接。展开技能，安装 `example-skill`，再打开技能设置看企业来源。也可以在装有本版本独立命令的设备上依次执行以下命令。桌面和命令行使用相同的数据目录时共享连接。

```sh
openzwork enterprise status
openzwork enterprise connect http://127.0.0.1:8765/manifest.json
openzwork enterprise list
openzwork enterprise install example-skill
openzwork enterprise sync
openzwork enterprise disconnect
```

切换组织或试用渠道时，先确认退出，再连接新地址。连接需要令牌时在桌面密码框中填写，或在命令行使用 `--token-stdin` 从标准输入读取一行令牌。请勿把令牌放在 URL、命令参数或清单中。模型 API Key 由成员在本机另行填写。

## 在管理应用中发布

在「接入说明」核对当前渠道的网关权限。只发布模型时，给成员开放 `GET /openapi/openzwork/v1/manifest` 和 `GET /openapi/openzwork/v1/providers` 即可。首次发布技能包时另需读取 `skills` 和 `download`。撤空某类资源后，保留该分类的读取权限，方便离线成员重新连接时同步撤下。回执和投稿的 POST 权限可以分别授予。

1. 管理员在妙搭管理页选择稳定版或试用版。维护模型协议和端点、上传技能 ZIP，或创建其他资源。发布后将「接入说明」里的清单地址发给使用者。默认入口是部署域名下的 `/openapi/openzwork/v1/manifest`，试用地址附加 `?channel=pilot`。本机管理应用的回环地址只适合这台设备测试。
2. 在成员设备上连接清单并点击立即同步。模型进入可用列表，自动安装的技能随版本更新。可选技能、网络 MCP、子智能体和命令由成员决定是否采用。含本地启动命令的 MCP 只展示定义。插件由成员确认后经现有市场安装，断开时保留用户已安装的插件。
3. 在「版本记录」选择旧版本即可回退，下次同步生效。试用版可锁定版本、撤下或恢复跟随。渠道共用路由权限。目录读取失败时检查类别提示，在修复后重试。重复发布已存在的同一版本时请保持内容一致。
4. 支持回报的服务会显示「发送同步结果」。默认关闭，命令行连接时可用 `--report` 主动开启。回执反映最近一次处理结果，设备在线状态和使用量需要其他数据。投稿只上传成员在表单确认的文本。管理员可审核后单独发布，技能投稿还需要核对和上传原包。

## 对接其他服务

最简服务只要提供 [清单](examples/minimal/manifest.json) 和它引用的 [模型目录](examples/minimal/providers.json)。[完整示例](examples/full/manifest.json) 覆盖 11 类资源。正式接入请使用 HTTPS，调试可用回环 HTTP。清单中的相对链接以清单为基准，类别中的相对链接以该类别文档为基准。原包大小和 SHA-256 必须与下载内容一致。静态服务省略可选回执和投稿端点即可。

同步先读取清单，再读取变化的类别。发布时先准备原包和目录，最后切换清单，同时更新变化类别的 revision 和总 revision。跨域下载不携带连接令牌，回报和投稿仅使用同源端点。开放 API 与管理员登录分别授权。使用妙搭时，网关按方法和固定路径分配访问权限，部署前需核实实际可用的路由与文件桶。

- [协议、更新规则和验收场景](../../specs/enterprise-protocol-openzwork.md)
- [OpenAPI 3.1](openapi.json) 和 [JSON Schema](v1.schema.json)
- [本机同步与回退](../../specs/enterprise-sync-openzwork.md)、[模型和技能](../../specs/enterprise-resources-openzwork.md)、[动态工作流](../../specs/enterprise-dynamic-workflow-openzwork.md)

当前实际影响运行的推荐项为动态工作流和更新渠道。其他设置、开关可查看，接入对应功能后才会生效。更新链接供用户选择下载，客户端不会自动替换安装包。
