import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@zcode-dev/plugin-api";
import { appControlCommandId } from "../../../../../packages/services/src/app-control/execution.js";
import { newState, type ReportBatch } from "../src/contract.js";
import { OperationTracker } from "../src/tracker.js";

const pluginId = "zbot@zcode-plugins-official";
const session = {
  kind: "app",
  sessionId: "sess_brain",
  sourceServerId: "local",
  workspacePath: "/assistant",
} as const;
const original = "14860f46-170c-4a69-9b03-576cbf288b17";
const commandId = appControlCommandId(
  { callerId: "local:client:extension:" + pluginId } as Parameters<typeof appControlCommandId>[0],
  original,
);
const trackers: OperationTracker[] = [];
afterEach(() => trackers.splice(0).forEach((tracker) => tracker.dispose()));

function fixture(status: string, reason?: string) {
  const state = newState();
  state.brainId = session.sessionId;
  const batch: ReportBatch = {
    version: 2,
    attempt: "unconfirmed",
    model: "p/removed",
    requestId: original,
    brainId: session.sessionId,
    events: [
      { key: "work", sessionId: "sess_work", commandId: "work", status: "completed", sequence: 1 },
    ],
  };
  state.reports.push(batch);
  const operation = { session, sessionId: session.sessionId, commandId };
  const send = vi.fn(async (input: { model?: string; requestId: string }) => {
    if (input.model === "p/removed")
      throw Object.assign(new Error("已移除"), { code: "invalid-input" });
    return { admission: "accepted", operation: { ...operation, commandId: "new-command" } };
  });
  const wait = vi.fn(async () => ({ operations: [{ operation, status, reason }] }));
  const readRows = vi.fn(async (_input: { beforeRowId?: number }): Promise<{rows: {kind:string;sourceCommandId?:string;rowId?:number}[]; hasMore?:boolean; logEpoch?:string}> => ({ rows: [] }));
  const models = vi.fn(async () => [{ id: "p/current" }]);
  let automatic = true;
  const save = vi.fn(async () => {});
  const tracker = new OperationTracker(
    {
      extension: { id: pluginId },
      sessions: { sendToSession: send, waitSessions: wait, readRows },
      models: { list: models },
    } as unknown as ExtensionContext,
    state,
    {
      model: () => "p/current",
      autoReport: () => automatic,
      enabled: () => true,
      changed: vi.fn(),
      error: vi.fn(),
      notify: vi.fn(),
      save,
    },
  );
  trackers.push(tracker);
  return {
    state,
    tracker,
    send,
    wait,
    readRows,
    models,
    save,
    disable: () => {
      automatic = false;
      tracker.settingsChanged();
    },
  };
}

describe("断线后汇报的原模型失效", () => {
  it("三批积压只移除已送达的一批，其余按原序发送", async () => {
    const f = fixture("unknown");
    const originalBatch = f.state.reports[0]!;
    f.state.reports = ["a", "b", "c"].map((requestId) => ({
      ...originalBatch, requestId, model: "p/current",
    }));
    await f.tracker.flushReport();
    expect(f.state.reports.map((r) => r.requestId)).toEqual(["b", "c"]);
    await f.tracker.flushReport();
    await f.tracker.flushReport();
    expect(f.send.mock.calls.map(([input]) => input.requestId)).toEqual(["a", "b", "c"]);
    expect(f.state.reports).toHaveLength(0);
  });
  it("曾明确未发出的批次再次发送时，检查点不残留人工重发入口", async () => {
    const f = fixture("unknown");
    Object.assign(f.state.reports[0]!, { model: "p/current", attempt: "not-sent", rejected: true });
    f.save.mockImplementationOnce(async () => {
      expect(f.state.reports[0]).toMatchObject({ attempt: "unconfirmed" });
      expect(f.tracker.pendingReports()).toEqual([]);
    });
    await f.tracker.flushReport();
    expect(f.state.reports).toHaveLength(0);
  });
  it("用原 Host 命令核对已经接纳的输入，结束汇报且不重发", async () => {
    const f = fixture("completed");
    await f.tracker.flushReport();
    expect(f.wait).toHaveBeenCalledWith({
      operations: [{ sessionId: session.sessionId, commandId }],
      mode: "all",
      timeoutMs: 0,
    });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.state.autoCommands).toEqual([commandId]);
    expect(f.state.reports).toHaveLength(0);
  });
  it("已执行的汇报回合即使失败也不重复唤醒模型", async () => {
    const f = fixture("failed");
    f.readRows.mockResolvedValueOnce({
      rows: [{ kind: "turnHeader", sourceCommandId: commandId }],
    });
    await f.tracker.flushReport();
    expect(f.state.autoCommands).toEqual([commandId]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("失败回执跨页查到同一日志的原轮次后确认送达", async () => {
    const f = fixture("failed");
    f.readRows.mockResolvedValueOnce({hasMore:true,logEpoch:"a",rows:[{kind:"assistantText",rowId:201}]}).mockResolvedValueOnce({logEpoch:"a",rows:[{kind:"turnHeader",sourceCommandId:commandId,rowId:1}]});
    await f.tracker.flushReport();
    expect(f.readRows.mock.calls[1]?.[0]).toMatchObject({beforeRowId:201});
    expect(f.state.autoCommands).toEqual([commandId]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it.each(["failed", "unknown"])("原命令缺少确定回执时交给本人处理：%s", async (status) => {
    const f = fixture(status, "fault.command.queryUnavailable");
    await f.tracker.flushReport();
    expect(f.tracker.pendingReports()).toHaveLength(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("原命令在接纳前被拒绝，新模型沿用原批事件并使用新身份", async () => {
    const f = fixture("failed", "modelUnavailable");
    await f.tracker.flushReport();
    expect(f.state.reports[0]?.requestId).not.toBe(original);
    await f.tracker.flushReport();
    expect(f.send.mock.calls[1]?.[0]).toMatchObject({ model: "p/current", textOnly: true });
    expect(f.state.reports).toHaveLength(0);
  });
  it.each(["resend", "discard"] as const)(
    "查不到原命令，暂停批次并只执行一次本人选择 %s",
    async (action) => {
      const f = fixture("unknown");
      await f.tracker.flushReport();
      await f.tracker.flushReport();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.tracker.pendingReports()).toMatchObject([
        { requestId: original, model: "p/removed", assignments: ["sess_work"] },
      ]);
      const choices = await Promise.allSettled([
        f.tracker.resolveReport(original, action),
        f.tracker.resolveReport(original, action),
      ]);
      expect(choices.filter((choice) => choice.status === "fulfilled")).toHaveLength(1);
      expect(f.send).toHaveBeenCalledTimes(action === "resend" ? 2 : 1);
      expect(f.state.reports).toHaveLength(0);
    },
  );
  it.each(["resend", "discard"] as const)("选择 %s 时检查点写失败仍保留原批次", async (action) => {
    const f = fixture("unknown");
    await f.tracker.flushReport();
    f.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.tracker.resolveReport(original, action)).rejects.toThrow("disk full");
    expect(f.tracker.pendingReports()).toMatchObject([{ requestId: original }]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("读取模型目录暂时失败时保留原身份，关闭自动汇报清空待处理批次", async () => {
    const f = fixture("unknown");
    f.models.mockRejectedValueOnce(new Error("离线"));
    await f.tracker.flushReport();
    expect(f.state.reports[0]?.requestId).toBe(original);
    expect(f.tracker.pendingReports()).toHaveLength(0);
    await f.tracker.flushReport();
    expect(f.tracker.pendingReports()).toHaveLength(1);
    f.disable();
    expect(f.state.reports).toHaveLength(0);
  });
  it("汇报排入等待队列期间保留待核对批次，落入回合记录结案或重启丢弃后更换身份补发", async () => {
    const f = fixture("queued");
    f.state.reports[0]!.model = "p/current";
    f.state.reports[0]!.attempt = "not-sent";
    f.send.mockResolvedValueOnce({
      admission: "accepted",
      delivery: "queued",
      operation: { session, sessionId: session.sessionId, commandId },
    });
    await f.tracker.flushReport();
    // 排队期间不提前删批次，但已登记为自动汇报命令。
    expect(f.state.reports).toHaveLength(1);
    expect(f.tracker.isReportCommand(commandId)).toBe(true);

    // 情况 A：正常未退出，对应 turnHeader 进入对话记录后立即结案。
    expect(
      f.tracker.ingest(
        [{ rowId: 10, turnId: "turn-report", kind: "turnHeader", state: "running", sourceCommandId: commandId } as never],
        session.sessionId,
        new Set(["turn-report"]),
      ),
    ).toBe(true);
    expect(f.state.reports).toHaveLength(0);

    // 情况 B：排队期间退出进程，冷启动恢复后原排队输入被标为 fault.command.inputDiscardedOnRestart，立即换新请求身份补发一次。
    f.state.reports.push({
      version: 2,
      attempt: "unconfirmed",
      model: "p/current",
      requestId: original,
      brainId: session.sessionId,
      events: [
        { key: "work-2", sessionId: "sess_work", commandId: "work-2", status: "completed", sequence: 1 },
      ],
    });
    f.send
      .mockResolvedValueOnce({
        admission: "rejected",
        delivery: "none",
        reason: "fault.command.inputDiscardedOnRestart",
        operation: { session, sessionId: session.sessionId, commandId },
      })
      .mockResolvedValueOnce({
        admission: "accepted",
        delivery: "start_now",
        operation: { session, sessionId: session.sessionId, commandId: "cmd-resent" },
      });
    await f.tracker.flushReport();
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.send.mock.calls[1]?.[0].requestId).toBe(original);
    expect(f.send.mock.calls[2]?.[0].requestId).not.toBe(original);
    expect(f.state.reports).toHaveLength(0);
    expect(f.state.autoCommands).toContain("cmd-resent");
  });
});
