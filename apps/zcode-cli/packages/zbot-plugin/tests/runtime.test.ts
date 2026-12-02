import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";
import { Assistant } from "../src/assistant.js";
import { newState } from "../src/contract.js";
import { OperationTracker } from "../src/tracker.js";
import { loadState } from "../src/storage.js";
import { assistantDataPath, runZbotClient } from "../src/client.js";
import { startLocalChannel } from "../src/local-channel.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
const brain = "sess_brain";
const session = {
  kind: "app",
  workspacePath: "/project",
  sessionId: "sess_task",
  sourceServerId: "local",
} as const;
const operation = (id: string) => ({
  session,
  sessionId: session.sessionId,
  commandId: id,
});
function dispatch(id: string): SessionRow {
  const receipt = {
    session,
    operation: operation(id),
    admission: "accepted",
    delivery: "queued",
  };
  return {
    kind: "toolCall",
    toolName: "SendToSession",
    rowId: 2,
    turnId: "turn",
    toolCallId: id,
    status: "success",
    input: { prompt: "测试 " + id },
    output: { text: JSON.stringify(receipt) },
  } as unknown as SessionRow;
}
async function fixture() {
  const dataRoot = await mkdtemp(join(tmpdir(), "zbot-runtime-"));
  const root = assistantDataPath(dataRoot);
  cleanup.push(() => rm(dataRoot, { recursive: true, force: true }));
  const instructions = join(root, "plugin", "templates", "AGENTS.md");
  await mkdir(dirname(instructions), { recursive: true });
  await writeFile(instructions, "岗位说明");
  const sub = () => ({ dispose: vi.fn() });
  const listSub = sub();
  let streamError: (e: Error) => void = () => {};
  const sessions = {
    listProjects: vi.fn().mockResolvedValue({ projects: [] }),
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    readSession: vi.fn().mockResolvedValue({ view: "summary" }),
    onDidChangeList: vi.fn((_change: unknown, error: (e: Error) => void) => {
      streamError = error;
      return listSub;
    }),
    onDidChangeRows: vi.fn(sub),
    onDidChangeInteractions: vi.fn(sub),
    readRows: vi.fn().mockResolvedValue({
      logEpoch: "1",
      rows: [],
      hasMore: false,
      revision: 1,
    }),
    waitSessions: vi.fn().mockImplementation(async ({ operations }) => ({
      operations: operations.map((op: unknown) => ({
        operation: op,
        status: "completed",
      })),
    })),
    createSession: vi.fn().mockResolvedValue({
      creation: "created",
      firstInput: "accepted",
      session: { sessionId: brain },
    }),
    sendToSession: vi.fn().mockResolvedValue({
      admission: "accepted",
      operation: operation("input"),
    }),
    resolveInteraction: vi.fn().mockResolvedValue({ status: "accepted" }),
    openSession: vi.fn().mockResolvedValue({ status: "opened" }),
  };
  const ctx = {
    extension: {
      id: "zbot@zcode-plugins-official",
      path: join(root, "plugin"),
      dataPath: root,
    },
    sessions,
    env: { get: async () => ({ locale: "zh-CN" }), onDidChange: sub },
    slots: { update: vi.fn() },
    grants: { request: vi.fn() },
    notifications: { show: vi.fn().mockResolvedValue({}) },
    settings: { get: async () => ({ values: {} }), onDidChange: sub },
    models: { list: async () => [] },
  };
  return {
    dataRoot,
    root,
    ctx: ctx as unknown as ExtensionContext,
    sessions,
    listSub,
    streamError: (e: Error) => streamError(e),
  };
}
it("首次接纳未知后原请求可核对，两条并发交办共享同一个大脑", async () => {
  const f = await fixture(),
    assistant = new Assistant(f.ctx, newState());
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  f.sessions.createSession.mockResolvedValueOnce({
    creation: "unknown",
    firstInput: "unknown",
  });
  await expect(assistant.send("第一件")).rejects.toThrow();
  const before = await loadState(f.root);
  expect(before.pending?.text).toBe("第一件");
  await writeFile(join(f.root, "workspace", "AGENTS.md"), "用户改过的说明");
  await Promise.all([assistant.send("", true), assistant.send("第二件")]);
  expect(f.sessions.createSession.mock.calls.map(([input]) => input.requestId)).toEqual([
    before.pending?.requestId,
    before.pending?.requestId,
  ]);
  expect(f.sessions.sendToSession).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: brain, prompt: "第二件" }),
  );
  expect(await readFile(join(f.root, "workspace", "AGENTS.md"), "utf8")).toBe("用户改过的说明");
  expect((await loadState(f.root)).pending).toBeNull();
});

it("首次创建和后续输入接纳后丢回执，重启能按原 ID 核对，不能挪用 ID 改正文", async () => {
  const f = await fixture(),
    first = randomUUID(),
    next = randomUUID();
  let a = new Assistant(f.ctx, newState());
  await a.start();
  await a.send("创建", false, first);
  await a.send("续办", false, next);
  await a.dispose();
  a = new Assistant(f.ctx, await loadState(f.root));
  cleanup.push(() => a.dispose());
  await a.start();
  expect(await a.send("创建", false, first)).toMatchObject({ accepted: true, requestId: first });
  expect(await a.send("", true, next)).toMatchObject({ accepted: true, requestId: next });
  expect(await a.send("改写过的委托", false, next)).toMatchObject({
    accepted: false,
    requestId: next,
    reason: "请求 ID 已用于其他正文。",
  });
  expect(f.sessions.createSession).toHaveBeenCalledTimes(1);
  expect(f.sessions.sendToSession).toHaveBeenCalledTimes(1);
});
it("重启从长历史回读遗失的回执，并把找回的原任务链接交给 Host 打开", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  f.sessions.readRows.mockImplementation(async ({ beforeRowId }) => ({
    logEpoch: "stable",
    rows: beforeRowId ? [dispatch("old")] : [{ kind: "turnHeader", rowId: 400, turnId: "new" }],
    revision: 8,
    hasMore: !beforeRowId,
  }));
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  await vi.waitFor(() => expect(state.items[0]?.status).toBe("completed"));
  expect(f.sessions.waitSessions).toHaveBeenCalledWith({
    operations: [operation("old")],
    mode: "all",
    timeoutMs: 0,
  });
  await assistant.open("sess_found_in_history");
  expect(f.sessions.openSession).toHaveBeenCalledWith({
    sessionId: "sess_found_in_history",
  });
  await expect(assistant.open("../elsewhere")).rejects.toThrow();
  f.streamError(Object.assign(new Error("access revoked"), { code: "not-granted" }));
  expect((await assistant.snapshot()).granted).toBe(false);
  expect(f.listSub.dispose).toHaveBeenCalledTimes(1);
  await assistant.authorize(true);
  expect(f.sessions.onDidChangeList).toHaveBeenCalledTimes(2);
});

it("CLI 在真实 HTTP 连接丢失后凭原回执恢复，下一次主动交办能用相同正文", async () => {
  const f = await fixture();
  const assistant = new Assistant(f.ctx, newState());
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  let drop = true,
    output = "",
    error = "";
  const port = {
    invoke: async (method: string, input: Record<string, unknown>) => {
      const result = await assistant.send(
        String(input.text ?? ""),
        method === "retry",
        String(input.requestId),
      );
      if (drop) {
        drop = false;
        await channel.close();
      }
      return result;
    },
  };
  let channel = await startLocalChannel(f.root, "", port);
  cleanup.push(() => channel.close());
  const cli = (...args: string[]) =>
    runZbotClient(args, {
      dataRoot: async () => f.dataRoot,
      stdout: { write: (s) => (output = s) },
      stderr: { write: (s) => (error = s) },
    });
  const prompt = "跟进这项工作";
  expect(await cli("send", prompt)).toBe(1);
  const id = f.sessions.createSession.mock.calls[0]![0].requestId;
  expect(error).toContain(id);
  const pendingFile = join(f.root, "cli-pending", id + ".json");
  expect(JSON.parse(await readFile(pendingFile, "utf8"))).toEqual({ requestId: id, text: prompt });
  channel = await startLocalChannel(f.root, "", port);
  expect(await cli("retry")).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ requestId: id, accepted: true, brainId: brain });
  await expect(readFile(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await cli("send", prompt, "--request-id", id)).toBe(0);
  expect(await cli("send", "冲突正文", "--request-id", id)).toBe(1);
  expect(error).toContain("其他正文");
  await expect(readFile(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await cli("retry", "--request-id", id)).toBe(0);
  const simultaneous = await Promise.all(
    Array.from({ length: 8 }, () => cli("send", prompt, "--request-id", id)),
  );
  expect(simultaneous).toEqual(Array(8).fill(0));
  expect(f.sessions.sendToSession).not.toHaveBeenCalled();
  expect(await cli("send", prompt)).toBe(0);
  expect(JSON.parse(output).requestId).not.toBe(id);
  expect(f.sessions.createSession).toHaveBeenCalledOnce();
  expect(f.sessions.sendToSession).toHaveBeenCalledOnce();
});

it("重启只在完整对账且代际及修订相同时跳过老页", async () => {
  const f = await fixture();
  let epoch = "A",
    revision = 1;
  f.sessions.readRows.mockImplementation(async ({ beforeRowId }) => ({
    rows: beforeRowId
      ? [dispatch(epoch + revision)]
      : [{ kind: "turnHeader", rowId: 400, turnId: "new" }],
    logEpoch: epoch,
    revision,
    hasMore: !beforeRowId,
  }));
  const state = newState();
  state.brainId = brain;
  for (const [logEpoch, rev, pages] of [
    ["A", 1, 2],
    ["A", 1, 1],
    ["A", 2, 2],
    ["B", 2, 2],
  ] as const) {
    epoch = logEpoch;
    revision = rev;
    f.sessions.readRows.mockClear();
    const current = pages === 2 && rev === 1 ? state : await loadState(f.root);
    const assistant = new Assistant(f.ctx, current);
    try {
      await assistant.start();
      await vi.waitFor(() => {
        expect(f.sessions.readRows).toHaveBeenCalledTimes(pages);
        expect(current.history).toMatchObject({ logEpoch, revision: rev });
        expect(current.items.find((item) => item.callId === epoch + rev)?.status).toBe("completed");
      });
    } finally {
      await assistant.dispose();
    }
  }
  expect((await loadState(f.root)).items.map((item) => item.callId)).toEqual(["A1", "A2", "B2"]);
});

it.each([{ badPage: [] }, { badPage: [{ kind: "turnHeader", rowId: 400, turnId: "same" }] }])(
  "分页未前进时保留上次已完成的修订",
  async ({ badPage }) => {
    const f = await fixture(),
      state = newState();
    state.brainId = brain;
    state.history = { brainId: brain, logEpoch: "A", revision: 1 };
    f.sessions.readRows.mockImplementation(async ({ beforeRowId }) => ({
      rows: beforeRowId ? badPage : [{ kind: "turnHeader", rowId: 400, turnId: "new" }],
      logEpoch: "A",
      revision: 2,
      hasMore: true,
    }));
    const assistant = new Assistant(f.ctx, state);
    cleanup.push(() => assistant.dispose());
    await assistant.start();
    await vi.waitFor(async () => expect((await assistant.snapshot()).error).toContain("分页"));
    expect(state.history.revision).toBe(1);
    expect(f.sessions.readRows).toHaveBeenCalledTimes(2);
  },
);
it("原大脑暂时拒绝读取时保留委托，目录确认已删除后才在下一条交办新建", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  f.sessions.readSession.mockRejectedValue(
    Object.assign(new Error("forbidden"), { code: "forbidden" }),
  );
  f.sessions.listSessions
    .mockResolvedValueOnce({ sessions: [], nextCursor: "page-two" })
    .mockResolvedValueOnce({ sessions: [{ session: { sessionId: brain } }] });
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  expect(state.brainId).toBe(brain);
  expect(f.sessions.createSession).not.toHaveBeenCalled();
  await assistant.authorize(false);
  expect(state.brainId).toBeNull();
  await assistant.send("新委托");
  expect(f.sessions.createSession).toHaveBeenCalledOnce();
});

it("同目标的两个操作独立，重启和未知的汇报接纳沿用同批请求且不同通知只发一次", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  const ports = {
    save: vi.fn().mockResolvedValue(undefined),
    changed: vi.fn(),
    enabled: () => true,
    autoReport: () => true,
    model: () => "provider/assistant",
    notify: vi.fn().mockResolvedValue(undefined),
    error: vi.fn(),
  };
  const first = new OperationTracker(f.ctx, state, ports);
  cleanup.push(async () => first.dispose());
  first.ingest([dispatch("one"), dispatch("two"), dispatch("one")], brain, new Set());
  first.refresh();
  first.refresh();
  await vi.waitFor(() => expect(ports.notify).toHaveBeenCalledTimes(2));
  expect(state.items.map((i) => i.operation?.commandId)).toEqual(["one", "two"]);
  expect(state.events).toHaveLength(2);
  f.sessions.sendToSession.mockResolvedValueOnce({ admission: "unknown" });
  await first.flushReport();
  const id = state.reporting?.requestId;
  expect(id).toBeTruthy();
  first.dispose();
  const resumed = new OperationTracker(f.ctx, state, ports);
  cleanup.push(async () => resumed.dispose());
  resumed.refresh();
  await resumed.flushReport();
  await resumed.flushReport();
  expect(f.sessions.sendToSession.mock.calls.map(([input]) => input.requestId)).toEqual([id, id]);
  expect(f.sessions.sendToSession.mock.calls.map(([input]) => input.model)).toEqual([
    "provider/assistant",
    "provider/assistant",
  ]);
  expect(state.reporting).toBeNull();
  expect(state.autoCommands).toEqual(["input"]);
  expect(ports.notify).toHaveBeenCalledTimes(2);
});

it("旧委托乱序回读与状态更新保持最近一百条，完整操作仍能对账", async () => {
  const f = await fixture(),
    state = newState();
  const tracker = new OperationTracker(f.ctx, state, {
    save: async () => {},
    changed: () => {},
    enabled: () => true,
    autoReport: () => false,
    model: () => "",
    notify: async () => {},
    error: () => {},
  });
  try {
    for (let id = 700; id > 0; id--)
      tracker.ingest([{ ...dispatch(String(id)), rowId: id }], brain, new Set());
    expect(state.items).toHaveLength(700);
    const expected = Array.from({ length: 100 }, (_, i) => 700 - i);
    expect(tracker.recentItems().map((item) => item.rowId)).toEqual(expected);
    tracker.rebuildIndex();
    expect(tracker.recentItems().map((item) => item.rowId)).toEqual(expected);
    tracker.ingest([{ ...dispatch("700"), rowId: 700 }], brain, new Set());
    expect(state.items).toHaveLength(700);
  } finally {
    tracker.dispose();
  }
  expect(tracker.recentItems()).toHaveLength(0);
});
