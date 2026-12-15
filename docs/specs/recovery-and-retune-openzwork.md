# 会话订阅恢复与工作流并发调整

## 会话订阅

桌面连续投递与网页远控可恢复投递共用订阅代际。会话列表和会话正文各自拥有本订阅的恢复请求。在线内容损坏触发强制快照，恢复期间同代在线错误并入已有请求。恢复基线已经到达后出现的新缺口在当前恢复结束后处理。只有恢复本身被拒绝才进入对应终态，旧订阅的错误直接丢弃。

```mermaid
sequenceDiagram
    participant T as 传输
    participant S as 当前订阅
    T->>S: 在线内容错误
    S->>T: 同订阅强制快照
    T->>S: 另一条在线错误，合并等待
    T->>S: 恢复快照与确认
    S->>S: 采纳新水位，检查是否仍有缺口
```

回归 `packages/ui/test/subscriptionRecovery-openzwork.test.ts` 分别验证两种投影的在线错误合并和恢复错误终态。

## 工作流并发上限

活跃工作流的 Journal 在一次提交内持久化并发上限和对应的变更事件。写入失败时旧上限和事件序列保持不变，同一请求可以重试。写入成功后引擎同步自己的上限，再通知订阅方并按新上限调度。控制面沿用原顺序更新座位闸门与运行条目。

```mermaid
sequenceDiagram
    participant C as 运行控制
    participant E as 引擎
    participant J as Journal
    C->>E: 调整并发
    E->>J: 原子记录新上限和变更事件
    J-->>E: 写入成功
    E->>E: 更新上限并发出事件
    E-->>C: 确认调整
    C->>C: 同步闸门和条目
```

引擎回归 `engine-retune-concurrency.test.ts` 覆盖失败后重试，存储回归 `dwf-journal-store.test.ts` 覆盖实际 SQLite 事件写入失败的回滚。
