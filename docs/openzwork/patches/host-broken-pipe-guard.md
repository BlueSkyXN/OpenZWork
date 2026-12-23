# Host 写日志遇到断开的管道后退出（OW-P039）

登记：[下游补丁清单](downstream-patches.yaml)的 `OW-P039`。

## 问题与所有者

Main 通过 `utilityProcess.fork` 启动 Host，未指定 `stdio`，因此 Host 继承 Main 的 stdout 和 stderr。输出是管道且读端先退出时，Host 的日志写入可能触发异步 `EPIPE`。3.18.2 的 Main 有自己的流错误处理，Host 没有；未捕获的断管会进入 Host 的致命异常处理。

```mermaid
sequenceDiagram
    participant Reader as 管道读端
    participant Main
    participant Host
    Main->>Host: fork（继承 stdout 和 stderr）
    Reader--xMain: 读端退出
    Host->>Host: 日志写入触发流 error
    alt EPIPE
        Host->>Host: 忽略断管错误，继续运行
    else 其他错误
        Host->>Host: 原样抛出，由既有异常处理接管
    end
```

## 规则

1. 在 Host 入口首次写日志前，给 stdout、stderr 各装一个 `error` 监听。逻辑归 `hostBrokenPipeGuard.ts`，入口只接线，不导入 Main 的 logger。
2. 只忽略错误码为 `EPIPE` 的错误，其他错误以原对象抛出，沿用 `hostUncaughtExceptionGuard.ts` 的分派。不增加 Host 重启或改变其他清理路径。
3. 新文件只作单文件架构准入，不收编整个 Host 目录。补丁标记留在入口、实现与回归，准入理由只描述架构边界。
4. 上游 Host 提供等效护栏时，撤除重复实现和接线，保留回归。

## 验收

- 固定核心套件分别验证 stdout 和 stderr。Unix 上让子进程继承 FIFO 的写端，并在子进程中核对描述符类型。Node 的 `stdio: "pipe"` 在 Unix 上可能创建套接字，读端退出时的错误码与 FIFO 不同。Windows 继续使用 Node 创建的管道。
- 子进程就绪后，父进程关闭读端，等关闭完成再通过独立 IPC 通知子进程写入。无护栏时必须报告未捕获的 `EPIPE`。有护栏时，写入回调仍收到 `EPIPE`，子进程继续执行并正常退出。夹具只发送首个终态，避免 Windows 在致命回执发完前又报告存活。
- 对两路分别注入 `EPIPE`、`ENOTCONN` 和 `ECONNRESET`，只有 `EPIPE` 可继续。其他错误即使消息中含 `EPIPE`，仍由原致命处理接收同一对象。
- 真实管道回归失败时，按通道和护栏状态输出错误码、系统调用、流状态、退出码和信号。只通过独立 IPC 传递这些诊断字段，不记录写入内容。遇到其他错误码仍按失败处理。
- 隔离 Electron Utility Process 探针验证继承管道的行为；完整桌面窗口另验：读端提前退出后仍能使用依赖 Host 的窗口操作。
