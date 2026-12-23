# Pre-push Hook

仓库现在通过 Husky 接管 Git 的 `pre-push`。

- 安装依赖后会执行根脚本 `pnpm prepare`，自动完成 Husky 安装。
- `pre-push` 会执行 `pnpm run verify:pre-push`。
- 根 `pnpm test` 现在只跑单测，不再误把桌面端 `packages/desktop/test/e2e` 当成 Vitest 用例。
- Bugfix：单测脚本里的 E2E exclude glob 必须加引号；否则 shell 会先把 `packages/desktop/test/e2e/**/*.test.ts` 展开成真实文件列表，导致 Vitest 把多余文件当成 filters，同时又被 exclude 排除，最终报 `No test files found` 并阻止 push。
- `verify:pre-push` 依次检查工作区和 E2E 远程目标，执行 lint、数据库 schema 与架构检查，再运行回合开始协议回归和固定核心套件 `test:ci:core`。任一步失败都会阻止 push。
- 核心 CI 另通过 `test:repo-scripts` 串行执行 `scripts/test/*.test.mjs`，覆盖该目录全部现存 Node 测试。ARMS 安装补丁已随依赖退役，对应旧测试已清理。
- 上游 v3.17.1 在同一链路新增两道门禁，OpenZWork 暂未纳入 `verify:pre-push`，按需独立执行：
  - 过时文档措辞检查（`pnpm docs:stale-phrases:check`，`scripts/check-stale-doc-phrases.mjs`）：脚本登记已作废的说法，扫描 `docs/` 与 `apps/zcode-cli/docs/` 的 Markdown，出现即失败并指向现行规则；`docs/plans/`、`docs/v4-refactor/` 是历史记录，不检查。改规则时把旧说法加进登记表。
  - 工程 Vitest（engineering project）：`pnpm test:engineering <文件>`（精确清单 `scripts/engineering-test-files.json`）与 `pnpm test:engineering:affected --base <任务起点>`（`--scope push` 用于 push 基线，`--dry-run` 预览选中清单）；独立进程串行执行真实 IO 测试，未执行、零收集、平台跳过或环境失败均不代表测试通过。

这样可以在代码推到远端前，先用更快的静态检查拦住明显问题，再把单测问题拦在本地，同时保留 `pnpm test:e2e` 作为桌面端 E2E 的独立入口。

## 开发环境与版本管理工具

pre-push 直接使用当前 `PATH` 中的 pnpm / Node，不强制依赖 mise。此前 hook 外层的
`mise exec` 虽能选择指定版本，却使已用 nvm 等方式准备好环境的开发者也必须安装 mise，
否则检查尚未开始就会失败。

```text
开发者准备 Node / pnpm（mise、nvm 或其他方式）
    → Git hook 保留 push ref 信息并清理 Git local env
    → pnpm run verify:pre-push
    → 工作区检查 → lint → schema → 架构治理测试 → 架构检查 → 回合开始协议 → 固定核心单测
```

- 仓库负责声明工具版本和执行检查；个人环境负责让合适的 Node / pnpm 可被 Git 找到。
- mise 仍是可选的开发入口；`mise.toml`、`mise-run.mjs` 和现有子进程 PATH 保护保持不变。
- GUI Git 客户端若找不到 Node / pnpm，可在个人 `~/.config/husky/init.sh` 中初始化自己的
  版本管理环境，参见 [Husky 官方说明](https://typicode.github.io/husky/how-to.html#node-version-managers-and-guis)。
- 缺少命令或检查失败仍然阻止 push；hook 不自动安装工具，不静默跳过检查。
- Node / pnpm 版本以 `mise.toml` 和 `package.json` 为准；hook 沿用调用方准备好的环境。

## 测试边界

本地可单独运行 `pnpm test:bot-turn-protocol`。pre-push 用它构建当前工作区的 CLI 依赖，检查开始事件样例是否包含 CLI 声明的全部字段，再验证 App 能解析映射后的事件。CI 在已有的 CLI 构建之后运行同一份类型检查和用例。

CI 的 `Local bundled plugins and metadata regression` 步骤执行真实文件系统集成：
`plugins.test.ts` 与 `plugins-protocol.test.ts` 使用 30 秒单例期限，包含冷缓存播种、恢复和清理。
该步骤保留单 worker、禁止文件并发、`--bail=1` 与全部断言；不增加 retry。
`tests/ci/core-scope.test.mjs` 检查该步骤的文件清单和命令行时限。以下时限由用例单独设置，工作流参数和全局超时保持不变。

- `botLocalBoundaries.test.ts` 新建飞书、Lark 和微信机器人后，最多等 5 秒让扫码按钮出现。仍须验证新建后保持停用、点击前没有注册请求、点击后仅请求一次。
- `system-prompt-settings.test.ts` 的 `sections` 和 `replace` 两个 SQLite 恢复用例各限 15 秒，覆盖建库、五轮会话、关闭重开和清理。保留历史公告过滤、规则更新和快照兼容性断言。
- `bash-direct-execution.test.ts` 中等待真实子进程输出的用例各限 20 秒，覆盖启动、读取和退出。首段输出、进度、后代写入仍各自限 5 秒，命令的执行、取消和转后台期限不变。
- `skill-catalog.test.ts` 的连续目录变更用例限 20 秒。分别等待工作区新增、用户目录新增和工作区删除的快照，每次仍限 5 秒。
- `memory-isolation.test.ts` 的四种目录和既有记忆组合各限 15 秒。每例连续两次启动并关闭真实 App，逐次核对旧文件、目标文件和迁移标记，最后清理临时目录。

### 独立入口

以下命令供手动选择受影响单测或 lint-staged 调用；默认 `verify:pre-push` 使用前述固定核心套件。

- 工程 Vitest：pnpm test:engineering <文件>，精确清单见 scripts/engineering-test-files.json。
- 工程增量：pnpm test:engineering:affected --base <任务起点>；--dry-run 可预览官方依赖图选中清单。
  pre-push 使用 --scope push；仅选择 engineering 项目，CLI/CUA 仍走独立入口。
  全量选择按既有规则报告跳过，不把跳过当通过；显式全量使用 pnpm test:engineering。
- 工程执行工具回归：pnpm test:engineering-tools。
- 架构及推送工具：pnpm test:architecture；schema：pnpm db:schema:check。
- Node 工程测试：按受影响文件执行 node --test。
- CUA：pnpm --filter @zcode/zcode-cua test；Agent CLI 按 apps/zcode-cli/AGENTS.md 执行。
- 桌面与浏览器验收保留既有入口及生命周期，不由工程检查代替。

| 入口                                         | 官方选择范围                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `pnpm test:unit:affected`                    | `changed: true`，包含已暂存、未暂存、未跟踪文件                                       |
| `pnpm test:unit:affected --base <commit>`    | `changed: <SHA>`，包含任务起点之后的提交及当前未提交改动                              |
| `pnpm test:unit:affected --scope push`       | 显式基线优先；默认用 hook remote SHA，首次推送用 HEAD 与 origin/staging 的 merge-base |
| `pnpm test:unit:affected --files <files...>` | 官方 related，供 lint-staged 等显式文件入口使用                                       |
| 上述入口加 `--dry-run` / `--dry-run --json`  | 预览官方选中的测试文件；JSON 只包含测试清单                                           |

任务开始记录一次 HEAD SHA；任务结束使用该起点。开始前已有未提交改动全部纳入；不保存或扣除初始 patch。官方 changed 使用 Git 的三点比较和当前未提交文件，合并带入的改动正常参与选择，不做来源过滤或额外净差异运算。

Push 要求已暂存、未暂存、未跟踪改动均为空（忽略 Git 已忽略的文件）。不干净时非零退出，不自动 stash 或创建 checkout，保证执行内容就是推送版本。hook 非删除 ref 必须指向当前 HEAD；多个 ref 通过各自基线调用官方选择，再合并精确测试规格。删除 ref 无需测试。手动 push 模式没有 hook 输入时使用 upstream；没有有效 upstream 时使用 origin/staging 的 merge-base。不存在可用基线、需要使用的 remote SHA 无效、目标不是 HEAD 均非零退出。显式基线优先于 hook remote SHA；未提供显式基线时，新分支基线只使用 origin/staging，不猜测其他分支。

所有模式的基线优先级均为 `--base` → `ZCODE_AFFECTED_TEST_BASE` → `ZCODE_PRE_PUSH_BASE` → 场景默认基线。`ZCODE_AFFECTED_TEST_BASE=<ref> git push` 使用指定分支、tag 或 commit 的已解析 SHA 交给 Vitest changed；不把 staging 等分支名写死。即使指定基线，Push 仍须工作区干净且非删除目标是 HEAD。显式基线无效时报错，不回退到 remote SHA。

默认工作区没有显式基线时不读取 upstream。--files / --files-manifest 使用官方 related，不与 --base 或 push 混用。

### 选择与执行

```text
场景与基线 → Push 工作区检查 → Vitest 官方选择 → 与完整根 UT 规格比较
                                                     ├─ 0 个：说明，exit 0
                                                     ├─ 部分：执行同一份规格清单
                                                     └─ 全部：说明原因，跳过 UT，exit 0
```

- 粒度为测试文件；选中文件后执行文件内全部 case。根配置包含的项目构成整个根 UT 套件，排除 desktop E2E，不含 CLI 独立测试；scripts 下的 Node 原生测试另用 node --test，不自动关联。
- 使用公开 getRelevantTestSpecifications 选择；globTestSpecifications 提供完整清单。预览只转换模块，不 collect/import 测试；执行使用同一 Vitest 实例和同一份精确规格，避免 CLI 文件名子串匹配扩大范围。
- 官方 forceRerunTriggers 保留默认配置，补充配置文件模式 `**/{vitest,vite}.config.*`（当前默认 glob 尾部 `/**` 未匹配部分配置文件），再加入公共 vitest.setup.ts。原因：官方模块依赖分析不会额外纳入 setupFiles；公共 setup 改动必须作为全量影响，由入口说明并跳过 UT，成功退出。
- 全量指选中完整套件（按 project/pool/path 识别规格），不是任意数量阈值。大量真实关联测试若未覆盖完整套件，照常运行。即使是 dry-run / JSON，选中整个非空套件说明后成功退出，不因此阻止 Push。
- 无选中测试说明后 exit 0；这不代表所有改动已验证。官方依赖识别的限制照常适用，不增加字面量文件读取、类型依赖、删除文件基线等自建补偿。
- 选择精度靠准确的模块图，不靠选择规则：官方选择是文件级传递闭包，经由 barrel 的 `export *` 会把一个模块的改动传给所有导入 barrel 的测试。高扇入的纯常量模块因此只走子路径，不进根 barrel。`packages/shared/src/test-ids.ts` 的常量只从 `@zcode/shared/test-ids` 导入，根入口不再 re-export，从根入口导入这些常量会被 typecheck 拒绝；工作流一族 `test-ids-workflow.ts` 仍由根入口导出，不在本规则内。原因：根入口由 100 多条 `export *` 汇总，改 test-ids 曾选中 1379/2638 个测试，其中直接引用 test-ids 的约 50 个。
- 测试失败 exit 1；Git、参数、基线、Vitest 错误以及脏工作区 exit 2；全量跳过 exit 0，不代表测试通过。绝不自动回退全量、追加全量重试或静默吞掉选择器异常。pnpm test / pnpm test:unit 保持显式全量入口。
- 输出选中数量与基线；跳过全量时说明官方选中整个套件，列出官方 related 改动文件。dry-run 列精确规格，JSON 包含 runner/project/pool/path，不伪造逐文件关联原因。
- Git/文件操作异步；保留 hook local env 清理和 lint-staged JSON manifest，Windows 不经 shell 展开文件名。不修改工作区和 index。

全量跳过适用于 affected 命令的工作区、任务结束、`--scope push` 和显式文件模式。该入口的脏工作区、基线及实际局部测试失败仍会返回非零退出码；默认 pre-push 的固定核心套件始终执行。

### 回归验收

使用临时 Git 仓库、真实 Vitest 和命令入口验证：局部选择与预览/执行一致、未选择文件不执行、任务跨 commit 与旧 WIP、新增测试、配置与公共 setup 全量跳过、共同依赖全量跳过、真实 git push 在全量跳过后成功推送、无关联成功退出、测试失败、无效基线、首次/已有分支 Push、脏工作区和非 HEAD 推送阻止、多个 ref 与删除 ref、集成合并正常参与选择、lint-staged manifest 和 Git local env 隔离。夹具移除外层 push/基线环境后再注入本场景参数，避免真实仓库 SHA 污染临时仓库。

### 新工作区的 hook 入口

`core.hooksPath=.husky/_` 相对各工作区解析。创建 worktree 后若直接复用或 APFS 克隆依赖，
需要在新工作区根目录执行 `pnpm exec husky`，生成该工作区的 `.husky/_/pre-push`。
准备完成后确认入口存在且可执行；仅复制 `node_modules` 不会运行 `prepare`。
保留相对 hooksPath，避免其他工作区推送时执行错误 checkout 的检查脚本。

### 时序与真实子进程测试

- 计时算法用受控时钟和数据事件验证先后顺序；真实 IO 接线保留独立集成覆盖，不把进程启动排队计入很短的算法测试窗口。
- 真实 Bash 编码回归的外层测试期限覆盖夹具准备、10 秒命令执行期限和结果读取；保留命令自身期限，并断言正常完成、成功退出和完整输出，避免外层默认 5 秒先中止测试。
- 真实子进程的关闭测试先等待夹具在注册退出处理器后发出的 ready 事件，再开始关闭计时；固定 sleep 不能证明子进程已就绪。
- 本地远端冒烟后端为每次执行创建独立 POSIX 进程组。夹具退出时先终止该组，等待管道关闭；忽略 TERM 的子进程按有限期限升级为 KILL。完成清理后才删除临时 HOME，避免正常关闭超时后留下 Node 子进程占用测试管道。

```mermaid
flowchart LR
    A[独立进程组启动] --> B[真实握手与断言]
    B --> C[请求正常关闭]
    C --> D[夹具终止自己创建的进程组]
    D --> E[等待 close；必要时升级 KILL]
    E --> F[删除临时 HOME]
```

- 必须在短窗口内启动独立 Node、显示服务进程树或原生依赖的集成测试，放入 `vitest.config.ts` 的 `fork-isolated` 组。该组在普通测试后按单文件串行执行；保留真实进程、原断言和超时值，不跳过用例。
- 远控前端选源的 CI shell 集成测试会连续启动 Git、Bash 和 Node，归入上述串行组，保留真实选源、构建接线、清理验证和原 30 秒超时。
- 原生文件监听的集成测试也在串行组验证真实事件送达；通知去重与事件顺序使用受控 watcher 事件单独验证，避免把逻辑断言绑定到系统事件的调度时机。Gen UI 状态覆盖外部写入、重复文件事件、同值写入 ACK，以及读取最新状态后仍能收到通知。
- 正常完成同时断言退出码、`timedOut: false` 和 `aborted: false`。取消或截止不能把信号退出当作成功；资源清理断言应确认只移除本次创建的资源。

```text
普通 unit（受控事件/时钟） → fork-isolated（真实进程，单文件串行）
                                     └─ 正常结束 / 取消 / 截止 → 核对状态与资源清理
```

### CLI 原生测试环境

Core CI 的工作流调度与辅助会话回归包含真实 SQLite 冷恢复，插件与元数据回归会实际播种内置插件缓存；ToolSearch runtime 回归中的 hydration 同样会创建、写入并重开真实 SQLite。这三个步骤在同一 runner 内分别以单 worker、文件串行执行各自原有的六个、两个和五个测试文件。保留默认 5 秒用例期限、所有断言与失败退出；跨平台和 Extended 的跨 runner 并行保持不变。该隔离用于降低多文件同时转换模块、启动运行时和读写存储的竞争，不将偶发超时直接归因为某一种主机故障。

录屏编码器的超时单测先等待自定义编码器实际进入，再用受控时钟验证 29ms 时未结束、30ms 时以编码超时结束并取消信号。真实帧文件准备不消耗这条算法断言的计时预算；stop 总预算和真实子进程终止仍由各自用例独立覆盖。该文件加入核心套件，并按真实子进程回归规则在现有 `fork-isolated` 组执行。

```mermaid
flowchart LR
    A[真实帧文件准备] --> B[编码器进入信号]
    B --> C[受控时钟推进 29ms]
    C --> D[确认未结束]
    D --> E[推进 1ms]
    E --> F[编码超时并取消信号]
```

CLI 全量入口通过 pretest 构建根 workspace 的 `@zcode/model-option-map`，确保 SEA 测试从干净 checkout 也能读取运行时资源；不能依赖先前手动构建的 dist。

冷恢复集成夹具通过当前迁移和 Store 一次生成基准历史库，checkpoint 并关闭后每例复制为独立数据库，按需设置本例身份，再关库重开并执行原断言；默认 5 秒期限与显式旧格式升级回归保留。见 [OW-P012 夹具规范](../openzwork/ci/ci-cold-resume-fixtures.md)。

数据目录锁的完整回归纳入核心套件，包含暂停 owner 写入的受控竞争和八个真实进程的陈旧锁竞争；首次取得与恢复必须使用同一门闩，保留唯一 owner 断言。见 [OW-P014 取得顺序](../openzwork/patches/source-server-lock-acquisition.md)。
