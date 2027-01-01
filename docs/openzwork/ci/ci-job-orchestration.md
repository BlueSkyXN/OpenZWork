# CI 分层、组件分组与作业编排

## 目标和范围

推送后默认不等待 CI：开发、叠层和交付照常进行，CI 结果异步核对。合并栈之前在栈顶跑完整层，发版由正式 tag 的完整 CI 把关。为此 CI 分两层，按组件只跑受影响的部分：

- **PR 层**（默认）：每个 PR 推送只在 Linux 上跑受影响组件，几分钟到十几分钟出结果，不占 macOS 和 Windows runner。
- **完整层**：main 推送、正式 tag（经 `workflow_call`）、每日定时、手动触发，以及带 `ci:full` 标签的 PR。三平台全部组件，加上 macOS 桌面 E2E 和 Extended 全量分片。

2026-12-08 的实测：每次 PR 推送原先约有 22 个作业、约 220 runner 分钟，其中 5 个 macOS 作业约 76 分钟。GitHub 标准 runner 同时最多 5 个 macOS 作业（Free、Pro、Team 相同，账号内所有仓库共用）。叠层 PR 级联推送 4 层，就是 20 个 macOS 作业排 5 个位置；当天多次排队一小时以上后被 GitHub 以 “not acquired by Runner” 取消。Extended 九个全量分片也在每次 PR 推送时运行。

## 组件分组

`scripts/ci-plan.mjs` 按改动文件决定 PR 层跑哪些组件。规则只往多里算：无法归类的路径、全局配置和构建脚本都按“全部组件”处理。

| 组件                | 作业                          | 内容                                                                                                            | 触发路径（PR 层）                                                                                                                                                             |
| ------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 静态                | `static checks`               | typecheck、Lint、格式、SQLite schema、依赖许可、架构、工作流配置回归、Agent workspace typecheck、私有化结构断言 | 每次都跑，只改文档时也有类型检查                                                                                                                                              |
| 单元与 Host、Web UI | `core unit (<platform>)`      | 固定核心套件 `tests/ci/core-tests.json`、仓库脚本回归、Host UI 组合、远控共享 Host、Agent 退出诊断              | 除纯文档外的任何改动                                                                                                                                                          |
| CLI                 | `core cli (<platform>)`       | CLI、协议、模型、MCP、ToolSearch、工作流、Zbot Hook、SEA 打包等专项回归                                         | `apps/zcode-cli/**`、`packages/services/**`、`tests/private-cleanup/**`、CLI 依赖的共享包（shared、session-control、provider、provider-node、model-option-map、formal-proof） |
| App server          | `core appserver (<platform>)` | 远程 server bundle 构建、远程链路冒烟、身份与远程路径行为                                                       | `packages/server/**`、`packages/zcode-server-cli/**`、`packages/services/**`、`packages/client/**`、CLI 与共享包                                                              |
| 桌面 GUI            | `desktop e2e (<platform>)`    | 工作流中枢、项目与插件重启、Zbot 与网页远控三组桌面 E2E                                                         | `packages/desktop/**`、`packages/ui/**`、`packages/web/**`、`packages/services/**`、`packages/server/**`、`packages/e2e-report/**`、CLI 与共享包                              |

全局路径（`.github/**`、`scripts/**`、`tests/ci/**`、根目录的 package、lockfile、workspace、mise、tsconfig、turbo、vitest 配置）触发全部组件。只改文档（`docs/**`、`local/**`、根目录 Markdown、`.agents/**` 和 `.claude/**` 下的 Markdown、`apps/zcode-cli/docs/**`，以及包级 `README`/`AGENTS`/`CLAUDE` 或模块 `CONTRACT.md`）时只跑静态检查；`.agents/` 下的脚本和配置，以及 `apps/`、`packages/` 下的运行时模板、随包发布的 CLI 插件和运行时宿主 README、内置技能/命令与测试夹具 Markdown 仍按所属组件或全部组件触发。单独修改 `apps/zcode-cli/packages/node-repl-host/README.md` 时，PR 应运行 Linux 上的单元、CLI、App server 和桌面 E2E，普通包级 README 仍只跑静态检查。

静态作业在 PR 上以目标分支提交为 SQLite 兼容基线。推送到 main 时以本次推送前的提交为基线。首次创建分支及没有可比较提交的事件只核对当前快照。只改文档时，静态作业另外核对正式用例矩阵、发布指南和功能图文件引用。CLI 配置导入回归直接依赖服务层。私有域清理测试变更触发单元、CLI 与 App server 组。路径和矩阵由 [CI 计划脚本](../../../scripts/ci-plan.mjs)判定；表中列出主要路径。

汇总按 plan 输出逐项核对。计划内作业必须成功，计划外作业必须跳过。输出缺失、失败、取消或与计划不符都阻止通过。维护扫描只把核心测试计入保证，按操作系统拆分的同一命令需覆盖互补的平台条件。

每条 core lane 仍各自安装依赖、生成根声明（`pnpm typecheck`）、准备 Agent workspace、构建 CLI/MCP runtime：核心单测与 CLI 回归依赖这些产物（例如 e2e-report 的运行时入口来自 tsc 输出）。Lint、格式、schema、许可、架构和工作流配置回归只在 `static checks` 跑一次。

单元组不再按包拆成独立作业：核心套件在 Linux 上约 1.5 分钟，拆开后每个作业多出约 3 分钟的安装和构建，更慢。

## 第三方许可材料

OpenZWork 以 [third-party/inventory.json](../../../third-party/inventory.json) 中的 `reviewRequired` 为当前待核验清单。npm 包缺少原文时，只有发布方提供了适用于目标版本的材料，才能补录原文、固定来源与核验依据，再运行 `node scripts/licenses.mjs notices` 生成清单和发行声明。引用另一版本的原文需要保留发布方明确说明适用范围的链接。

`tests/ci/license-declarations.test.mjs` 核对发布方授权、原文字节和发行声明中的版本归属。基础检查仍验证许可标识与材料新鲜度，`node scripts/licenses.mjs check --strict` 仍要求全部待核验事项关闭。

静态作业在基础检查后执行 `node scripts/check-third-party-review.mjs`。PR 与目标分支提交比，main 推送与推送前的提交比。正式 tag、定时和手动运行没有事件基线时，与上一个 OpenZWork 正式标签以及此后第一父提交历史中的材料登记变更逐一比较。这样，版本号提交和其他材料的更新都不能掩盖已关闭事项的回退。取不到基线时检查失败。本地可用 `node scripts/check-third-party-review.mjs origin/main` 指定基线。

检查从 `third-party/` 下的 `npm-overrides.json`、`copied-components.json`、`embedded-components.json` 和 `native-search/sources.json` 复核清单。删除待核验标记时，仍在使用的组件须有新增原文或构建证据。移除 npm 包要核对实际生产图，复制源码要核对 Git 跟踪的文件。原生组件与归档缺少逐项对应关系，仍有旧归档时，单独删除组件登记不能证明它已经退出。证据的适用性由评审人核对。

| 验收场景                                                         | 预期结果             |
| ---------------------------------------------------------------- | -------------------- |
| 既有项不变、补齐原文或对应依赖退出生产图                         | 通过并列出减少的事项 |
| 新增、已关闭项重新出现、总数不变但换包或换版本                   | 阻断并列出具体项目   |
| 内嵌组件的父包或 revision 改变，复制源码的参考版本或文件内容改变 | 仍待核验时阻断       |
| 只改生成清单、只删待核验标记或缺少比较基线                       | 阻断                 |

这些场景由 `tests/ci/third-party-review.test.mjs` 在静态作业中回归。

## 作业与平台

| 作业                        | PR 层                               | 完整层                                       |
| --------------------------- | ----------------------------------- | -------------------------------------------- |
| `plan`                      | Linux，读取事件与改动文件，输出矩阵 | 同左，输出全部组件                           |
| `static checks`             | Linux                               | Linux                                        |
| `core <lane> (<platform>)`  | 受影响的 lane，只在 Linux           | unit、cli、appserver × macOS、Windows、Linux |
| `desktop e2e (<platform>)`  | 桌面组受影响时在 Linux（xvfb）      | Linux 与 macOS                               |
| `CI result`                 | 汇总                                | 汇总                                         |
| Extended 全量分片           | 不跑                                | 九个分片照旧                                 |
| Desktop Main baseline audit | Linux                               | Linux                                        |

- 桌面 E2E 在 Linux 上用 `xvfb-run` 提供虚拟显示；Electron 启动参数已固定 `--no-sandbox`，有 X 显示时走 X11。macOS 桌面 E2E 留在完整层，作为平台差异的保底。
- `workflows-hub-e2e` 在每个选中的平台上用 `ZCODE_ENV=test` 从当前检出完整构建 Agent CLI 和 MCP，再构建报告运行时。仅工作流中枢步骤设置 `ZCODE_DESKTOP_AGENT_PREBUILT=1`，WDIO 仍构建桌面端、校验插件入口并重新暂存 Agent。准备失败或缺少必需产物时作业失败。不同平台、作业和重跑之间不复用这些产物。
- 项目与插件重启组复用中枢组的桌面和 Agent 构建（`ZCODE_E2E_SKIP_BUILD`、`ZCODE_E2E_SKIP_AGENT_BUILD`）。Zbot 与网页远控组的夹具改变构建期环境，仍独立构建桌面端和 Agent。
- 测试作业时限统一 180 分钟；`plan` 与汇总作业保留短时限。超过时限的作业由我们自己取消，与 GitHub 因排队取消是两回事，后者只能重跑。
- PR 加 `ci:full` 标签时，这次运行按完整层执行，Extended 全量分片也一起跑。其他标签产生的事件进入独立的并发组，不取消在跑的运行，所有作业跳过。

## 测试时限诊断

`pnpm test:timing:check` 和静态作业使用同一入口。范围是核心清单和 `checks` 中通过 `pnpm --filter` 直接点名的 CLI Vitest 文件。按项目配置、命令行、套件和用例确定整例时限，标出单次显式等待达到或超过整例时限的位置。报告列出文件、用例和等待的行号及两项时限，供定位冷启动和清理阶段缺少余量的用例。命中本身不阻断 CI，不加重试，不调整任何运行时限。

检查识别直接调用及同文件一层辅助函数内的等待。动态时限、禁用超时、模拟时钟、跨文件调用和多段耗时累加不作判定。报告只提示需要复核的代码；配置加载或源码读取失败须明确报错。桌面 E2E 由原有回放与报告校验负责。

## 汇总门禁

`CI result` 汇总 `plan`、`static`、`checks` 和 `workflows-hub-e2e`。前两项必须成功；后两组按计划执行时须成功，计划不执行时须跳过，计划内失败或取消会令汇总失败。`plan` 失败时由它的结果拦下。另有只在手动触发并选中桌面测试时运行的 `interactive e2e`，不属于这四项。

汇总在判定前记录本次运行序号和各组结果。重跑时附首次运行链接，排查时可以核对首次失败和本次结果；重跑沿用本次作业的门禁判定。

```mermaid
flowchart LR
    E[事件与改动文件] --> P[plan]
    P --> S[static checks]
    P --> C[core lane × 平台]
    P --> A[选中的桌面 E2E 平台构建 Agent CLI、MCP 和报告运行时]
    A --> H[工作流中枢：构建桌面端，校验并暂存 Agent]
    H --> U[项目与插件重启：复用同一构建]
    U --> D[Zbot 与网页远控：独立构建]
    S --> R[CI result]
    C --> R
    D --> R
    R -->|全部 success 或按计划跳过| OK[通过]
```

## 所有者和顺序

CI workflow 拥有层级、lane 分配与门禁；分组规则由 `scripts/ci-plan.mjs` 持有并由 `tests/ci/ci-plan.test.mjs` 回归；核心清单仍由 `tests/ci/core-tests.json` 拥有。Extended 的分片归属与报告合并按 [Extended 并行规范](extended-ci-parallel.md)执行。发布器继续以 tag 上三条工作流整体成功验收，tag 上的运行始终是完整层。

台账 `OZ-F012` 维护 CI 调度、报告、桌面 runner 和已有验证材料。各步骤的命令、用例、pool、worker、单步超时和失败退出策略沿用原值：SQLite 冷恢复、插件与 ToolSearch runtime 回归采用单 worker、文件串行；ToolSearch hydration 会真实创建、写入并重开 SQLite，五文件并行时触发过默认 5 秒超时，保留全部断言与期限，只收紧该步骤的文件并发。

CLI 同一步骤内逐行执行多条必跑命令时，三平台显式使用 `shell: bash`，由 Actions 以 `-eo pipefail` 执行。任一命令退出非零，步骤立即以该退出码失败，后续命令不再执行。全部成功才通过。

CLI 的 `skills.test.ts` 会在空目录中初始化内置插件，与 `plugins.test.ts`、`plugins-protocol.test.ts` 一起在插件集成步骤中串行执行，每例沿用该步骤的 30 秒时限。企业命令测试另行启动真实 App，两个步骤依次执行，避免同时复制内置插件。三份插件与技能测试都要完整运行，任一用例失败即阻断。

常规桌面重启回归与 Zbot 桌面 E2E 分别在各自独立的报告目录核对 `tests/ci/desktop-restart-cases.json` 与 `tests/ci/desktop-zbot-cases.json` 中的必跑标题，漏跑、跳过或失败会阻断对应的桌面任务。Office 面板在 cli lane 执行单测与表格面板的浏览器回放。

## 验收

1. `tests/ci/ci-plan.test.mjs`：事件与路径到层级、组件、矩阵的映射，包括纯文档、全局配置、无法归类的路径、`ci:full` 标签、其他标签、tag 与定时。
2. `tests/ci/core-scope.test.mjs`：原有步骤全部仍在某个作业内执行，平台无关检查只在 `static checks`，平台相关回归按 lane 分配，核心报告只由 unit 上传；汇总对失败、取消和计划外跳过退出非零。
3. `tests/ci/actions-runtime.test.mjs`：对 CLI 多命令步骤逐条注入失败，核对退出码与已执行的命令顺序，并验证全成功路径。完整构建先于工作流中枢，只有中枢复用预构建 Agent，重启组和 Zbot 组各自保留原有构建方式。执行 Node 回归、actionlint、typecheck、lint、架构检查和正常 pre-push。
4. PR 实跑 PR 层：只调度 Linux 作业，桌面 E2E 在 Linux 上三组通过；加 `ci:full` 后调度完整层。记录最长路径、排队和累计 runner 用时，与 2026-12-08 的基线比较。
