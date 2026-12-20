# Colab 远程 E2E

从仓库根目录用 Python 3.11+ 调用 `scripts/colab-e2e/run.py`。本机通过已登录的 `gh` 解析版本，通过 `colab` 申请标准 CPU 实例，在 Linux 上运行指定的 OpenZWork 用例。线上运行按需触发。仓库的工程检查使用离线样本。

```bash
python3 scripts/colab-e2e/run.py --list-cases
python3 scripts/colab-e2e/run.py 'v4.0.0+openzwork.3'
python3 scripts/colab-e2e/run.py --plan plan.json --dry-run
python3 scripts/colab-e2e/run.py --plan plan.json
python3 scripts/colab-e2e/run.py --verify local/colab-e2e/runs/RUN_ID
```

## 运行合同

位置参数执行 Linux 发行版的 CLI 文件往返用例。计划允许一个 `candidate` 和一个可选的 `baseline`，同一实例内先 A 后 B，复用输入、测试代码与夹具，每个目标、用例和尝试有独立工作区和用户目录。运行报告保存在打印出的本机目录。

```json
{
  "schemaVersion": 1,
  "targets": [
    { "role": "baseline", "kind": "release", "tag": "v4.0.0+openzwork.2" },
    { "role": "candidate", "kind": "release", "tag": "v4.0.0+openzwork.3" }
  ],
  "cases": ["headless-cli-file-roundtrip", "cli-session-resume", "web-task-reload"],
  "runtime": { "shape": "standard-cpu", "maxInstances": 1, "deadlineSeconds": 900 }
}
```

`release` 和 `local-package` 从已校验的归档中使用 `zcode/openzwork`。为复测改名前的历史版本，旧包仍可使用 `zcode/zcode`。两者都存在时优先使用新入口。

`release` 锁定标签对应的提交、资产名、大小、SHA-256 和 Node 版本。`local-package` 使用计划目录下选定的 Linux 包 `path`、`expectedVersion` 和 `node`，可附 `buildInfo` 构建记录。`source` 通过公开 GitHub `repo` 和完整 `commit` 指定 OpenZWork 源码，用于桌面 WebdriverIO 用例。预检列出实际上传文件。Colab、GitHub 的个人凭据由本机 CLI 管理。模型响应使用 VM 内回环测试服务。

## 加入临时复现用例

在计划的 `cases` 中加入 `{"path":"./my-case"}`。在计划的 `inputs` 对象中以逻辑名称映射本机文件路径。两者均相对计划文件解析。`my-case/case.json` 选择要发送的代码、夹具和应当返回的产物，例如以下独立的文件核对用例。

```json
{
  "schemaVersion": 1,
  "caseId": "file-copy-repro",
  "caseVersion": 1,
  "action": "从本次工作区复制输入文件",
  "targetKinds": ["local-package"],
  "requires": ["linux-x86_64"],
  "driver": "case.py",
  "verify": "verify.py",
  "inputs": ["sample.txt"],
  "requiredAssertions": ["output_equal"],
  "evidence": ["report.json", "copy.txt"]
}
```

`files` 可列出额外的用例文件，`optionalEvidence` 可列出失败截图等可选产物。远端按 `python case.py --context CONTEXT --out DIR` 调用驱动。上下文提供 `identity`、`target`、`environment`、`home`、`workspace` 和 `inputs`。将用户可观察的结果写到 `DIR`，将同一份 `identity`、`status` 和 `assertions` 数组写进 `report.json`。每个断言含 `id`、`state`（`pass` 或 `fail`）、`expected`、`actual` 和证据文件名 `evidence`。

本机按 `python verify.py --context CONTEXT --evidence DIR` 调用由计划选定的本地校验器。它逐项比较收到的产物与 `inputs` 中的原件，向标准输出写形如 `{"checks":{"output_equal":true}}` 的 JSON。日后离线复核或恢复自定义用例时，附上 `--case-dir ./my-case` 以提供可信的本机校验代码。运行器先核对其摘要。每份证据包最多 32 MiB。

Web 用例在临时实例中准备项目已采用的 Playwright Core 和 esbuild，由固定的仓库 RPC 客户端和公开的项目服务建立测试项目。浏览器通过页面选择该项目、发送任务、刷新并打开历史。Electron 用例在临时实例中准备 Xvfb、D-Bus、源码指定的 pnpm 和匹配的 ChromeDriver。桌面构建较长时，可在计划的 `deadlineSeconds` 中设置适合该次运行的时限。

## 执行与恢复

```mermaid
sequenceDiagram
    participant M as 本机控制器
    participant C as Colab 服务
    participant R as Linux 测试进程
    M->>M: 固定版本、用例、输入和断言
    M->>C: 记录申请意图并申请具名实例
    M->>R: 上传固定材料并按尝试 ID 启动
    R->>R: 运行产品并封存结果
    M->>R: 下载证据并核对摘要
    M->>C: 按实例身份释放并回查
    M->>M: 输出各用例结论与释放状态
```

控制器独占本机运行目录。它先持久化操作意图，再执行有副作用的命令。远端尝试目录只创建一次。`--recover RUN_DIR` 继续观察原进程或取回其封存结果。`--recover RUN_DIR --retry ROLE/CASE` 在原尝试已终止且实例仍可用时发起新尝试。`--release RUN_DIR` 可从另一终端提交提前释放请求，由持锁控制器停止申请或启动新工作、补收已封存证据，再按身份回收。如果原控制器已经退出，由请求方接手。释放命令确认资源回收后返回 0，产品结果保存在报告中。归属不明或回查失败时保留待确认状态。截止时间从申请实例开始，预留最后 60 秒回收证据和资源。控制端断线期间仍可能持续计量。

准备远端材料时，如果 Colab 命令超时，控制器会在剩余时限内向同一实例重试一次。它重新核对运行目录归属、已上传字节和文件摘要，然后才启动用例。提前结束的运行在摘要中给出原因，已启动但缺少封存回执的用例列为证据不足。

## 证据与验收

| 用例                          | 用户动作与证据                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `headless-cli-file-roundtrip` | 真实 CLI Agent 依次 Read 和 Write，Mac 对照原件核对远端输入和产物                       |
| `cli-session-resume`          | 第二个 CLI 进程用第一轮的 session ID 恢复，核对两轮结果、标记和写入次数                 |
| `web-task-reload`             | 同机 Chromium 从页面发起读文件任务，刷新并从历史重开，核对任务身份、回复和工具次数      |
| `electron-plugin-restart`     | 从固定提交构建桌面测试环境，在 Xvfb 运行插件持久化 spec，按 WDIO 用例标题和真实结果核销 |

执行端和本机都检查 WDIO 的 status、state、skipped、pending，存在跳过标记时按证据不足处理。进程结束时再核对一次封存结果。每轮补收的远端等待上限为 25 秒，含实例归属核对。每次开始补收时，将剩余时间均分给尚未处理的尝试。单次失败或超时单独记录，未用完的时间留给后续尝试，整轮到期后转入回收。

本机根据计划中的用例 ID、代码和夹具摘要、目标、尝试 ID 及必需断言清单解释返回包。产物缺失、跳过、重复或无法校验时报告证据不足。A/B 展示同一断言两侧的观察值。退出码依次优先表示资源仍待确认（3）、候选版有确证失败（1）、环境受阻或证据不全（2）、候选版通过且所请求的核验与回收完成（0）。旧版单用例证据可以用相同的 `--verify` 入口离线复核。

`--list-cases` 为每个内置用例列出最近一次可复核的通过报告。目录会核对当次锁定的运行器、输入材料、报告中的尝试和对应的实际证据。

本工具的离线工程回归位于 [colab-e2e.test.mjs](../../../tests/ci/colab-e2e.test.mjs)。
