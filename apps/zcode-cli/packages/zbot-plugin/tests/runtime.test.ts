import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";
import { Assistant } from "../src/assistant.js";
import { newState } from "../src/contract.js";
import { readDelivery } from "../src/delivery.js";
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
    listSessions: vi.fn().mockResolvedValue({
      sessions: [],
      searchScope: {
        scopes: [{ scope: "host", sourceServerId: "local", kind: "app" }],
        unavailableSources: [],
      },
    }),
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
  expect(before.pendingInputs[0]?.text).toBe("第一件");
  await writeFile(join(f.root, "workspace", "AGENTS.md"), "用户改过的说明");
  await Promise.all([assistant.send("", true), assistant.send("第二件")]);
  expect(f.sessions.createSession.mock.calls.map(([input]) => input.requestId)).toEqual([
    before.pendingInputs[0]?.requestId,
    before.pendingInputs[0]?.requestId,
  ]);
  expect(f.sessions.sendToSession).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: brain, prompt: "第二件" }),
  );
  expect(await readFile(join(f.root, "workspace", "AGENTS.md"), "utf8")).toBe("用户改过的说明");
  expect((await loadState(f.root)).pendingInputs).toHaveLength(0);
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
        expect(
          f.sessions.readRows.mock.calls.filter(([args]) => args.sessionId === brain),
        ).toHaveLength(pages);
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
  state.items.push({
    key: "call:old",
    callId: "old",
    title: "跟进中",
    status: "unknown",
    sequence: 0,
  });
  state.pendingInputs.push({
    brainId: brain,
    requestId: randomUUID(),
    text: "等待回执",
    model: "",
  });
  const { saveState } = await import("../src/storage.js");
  await saveState(f.root, state);
  f.sessions.readSession.mockRejectedValue(
    Object.assign(new Error("forbidden"), { code: "forbidden" }),
  );
  f.sessions.listSessions
    .mockResolvedValueOnce({
      sessions: [],
      nextCursor: "page-two",
      searchScope: {
        scopes: [{ kind: "app", scope: "host", sourceServerId: "local" }],
        unavailableSources: [],
      },
    })
    .mockResolvedValueOnce({ sessions: [{ session: { sessionId: brain } }] });
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  expect(state.brainId).toBe(brain);
  expect(f.sessions.createSession).not.toHaveBeenCalled();
  f.sessions.listSessions.mockResolvedValueOnce({
    sessions: [],
    searchScope: {
      scopes: [],
      unavailableSources: [{ sourceServerId: "local", reason: "source_unavailable" }],
    },
  });
  await assistant.authorize(false);
  expect(state.brainId).toBe(brain);
  const retained = await loadState(f.root);
  expect(retained.items[0]?.callId).toBe("old");
  expect(retained.pendingInputs[0]?.text).toBe("等待回执");
  f.sessions.listSessions.mockResolvedValueOnce({
    sessions: [],
    searchScope: {
      scopes: [{ kind: "app", scope: "host", sourceServerId: "local" }],
      unavailableSources: [{ sourceServerId: "remote", reason: "source_unavailable" }],
    },
  });
  await assistant.authorize(false);
  expect(state.brainId).toBeNull();
  await assistant.send("新委托");
  expect(f.sessions.createSession).toHaveBeenCalledOnce();
});

it("同目标的两个操作独立，重启和未知的汇报接纳沿用同批请求且不同通知只发一次", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  let reportModel = "provider/assistant";
  const ports = {
    save: vi.fn().mockResolvedValue(undefined),
    changed: vi.fn(),
    enabled: () => true,
    autoReport: () => true,
    model: () => reportModel,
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
  const id = state.reports[0]?.requestId;
  expect(id).toBeTruthy();
  first.dispose();
  // 恢复时用户可能已换模型，也可能刚刚手动取回原先不可读的交付。
  reportModel = "provider/new-model";
  state.items[0]!.delivery = { text: "稍后补取的版本", files: [] };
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
  expect(f.sessions.sendToSession.mock.calls[0]![0].prompt).toEqual(
    f.sessions.sendToSession.mock.calls[1]![0].prompt,
  );
  expect(state.reports).toHaveLength(0);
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
    for (const item of state.items)
      item.status = item.rowId === 1 ? "needs_attention" : "completed";
    tracker.rebuildIndex();
    const expected = [1, ...Array.from({ length: 100 }, (_, i) => 700 - i)];
    const { inputDigest } = await import("../src/requests.js");
    const older = state.items.find((item) => item.callId === "2")!;
    expect(tracker.recentItems(inputDigest(older.key)).at(-1)?.callId).toBe("2");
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

it("交付按命令跨页找到原回合，只展示该回合的结论和文件名", async () => {
  const f = await fixture();
  const h = (rowId: number, turnId: string, sourceCommandId: string) => ({
    kind: "turnHeader",
    rowId,
    turnId,
    sourceCommandId,
    state: "completedSuccess",
  });
  const t = (rowId: number, turnId: string, text: string) => ({
    kind: "assistantText",
    rowId,
    turnId,
    text,
    state: "complete",
  });
  let changedEpoch = false;
  f.sessions.readRows.mockImplementation(async ({ beforeRowId }) => ({
    logEpoch: beforeRowId && changedEpoch ? "new" : "same",
    revision: 2,
    hasMore: !beforeRowId,
    rows: beforeRowId
      ? [h(1, "first", "one")]
      : [
          t(2, "first", "周一预算"),
          {
            kind: "artifact",
            rowId: 3,
            turnId: "first",
            displayName: "预算.md",
            artifactVersionId: "v1",
            ref: "本机私有引用",
          },
          h(4, "second", "two"),
          t(5, "second", "周五预算"),
        ],
  }));
  expect(await readDelivery(f.ctx.sessions, operation("one"), () => true)).toEqual({
    text: "周一预算",
    files: [{ name: "预算.md", version: "v1" }],
  });
  expect(await readDelivery(f.ctx.sessions, operation("two"), () => true)).toMatchObject({
    text: "周五预算",
  });
  expect(await readDelivery(f.ctx.sessions, operation("one"), () => true, 0, 2)).toMatchObject({
    text: "周一",
    nextOffset: 2,
  });
  expect(await readDelivery(f.ctx.sessions, operation("one"), () => true, 2, 2)).toMatchObject({
    text: "预算",
  });
  changedEpoch = true;
  expect(await readDelivery(f.ctx.sessions, operation("one"), () => true)).toBeUndefined();
});

it("对旧交付的返工经原会话接纳，丢回执后重试不会派到另一项", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  const { readDispatch } = await import("../src/operations.js");
  const parent = readDispatch(dispatch("one"), brain)!;
  parent.status = "completed";
  state.items.push(parent);
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  const requestId = randomUUID();
  f.sessions.sendToSession.mockResolvedValueOnce({ admission: "unknown" }).mockResolvedValue({
    admission: "accepted",
    delivery: "queued",
    operation: operation("rev1"),
  });
  await expect(assistant.send("修改第三节", false, requestId, parent.key)).rejects.toThrow();
  expect((await loadState(f.root)).pendingInputs[0]?.revisionOf).toBe(parent.key);
  await expect(assistant.send("", true, requestId)).resolves.toMatchObject({ accepted: true });
  await expect(assistant.send("修改第三节", false, requestId, parent.key)).resolves.toMatchObject({
    accepted: true,
  });
  await expect(assistant.send("修改第三节", false, requestId)).resolves.toMatchObject({
    accepted: false,
  });
  expect(f.sessions.sendToSession).toHaveBeenCalledTimes(2);
  expect(f.sessions.sendToSession.mock.calls.map(([input]) => input)).toEqual(
    Array(2).fill({
      session,
      requestId,
      prompt: expect.stringContaining('"commandId":"one"'),
    }),
  );
  expect(state.items.filter((i) => i.revisionOf === parent.key)).toHaveLength(1);
});

it("宿主只返回本人可回答的普通问题，过期请求和敏感交互都留在原会话", async () => {
  const { createSessionControls } =
    await import("../../../../../packages/services/src/extensions/sessionControls.js");
  const { grantsCover } = await import("@zcode/shared/extension-host");
  expect(grantsCover(["sessions.write", "sessions.fullAccess"], "sessions.questions")).toBe(false);
  const ordinary = {
    kind: "userInput",
    toolName: "AskUserQuestion",
    prompt: "请选择口径",
    questions: [{ question: "预算版本", header: "预算", options: [], multiSelect: false }],
  };
  const interactions = [
    { interactionId: "ordinary", payload: ordinary },
    { interactionId: "sensitive", payload: { ...ordinary, sensitive: true } },
    { interactionId: "plan", payload: { ...ordinary, toolName: "ExitPlanMode" } },
    {
      interactionId: "permission",
      payload: { kind: "permission", summary: "需要批准", options: [] },
    },
  ];
  const target = { sessionId: "sess_manual", workspacePath: "/manual" };
  const command = vi.fn().mockResolvedValue({ status: "accepted" });
  const read = vi.fn().mockResolvedValue({ target, event: { interactions } });
  const controls = createSessionControls({
    agent: { sendConversationCommandV4: command },
    reads: { readInteractions: read },
    sessions: {
      run: (_call: unknown, _cap: string, run: (ctx: object) => Promise<unknown>) => run({}),
    },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as Parameters<typeof createSessionControls>[0]);
  const call = { pluginId: "zbot@zcode-plugins-official", gen: 1 };
  const input = {
    sessionId: target.sessionId,
    interactionId: "ordinary",
    requestId: "a",
    answers: { 预算版本: ["周一版"] },
  };
  expect(
    (await controls.readUserQuestions(call, target.sessionId)).questions.map((q) => q.id),
  ).toEqual(["ordinary"]);
  for (const interactionId of ["sensitive", "plan", "permission", "expired"])
    await expect(controls.answerUserQuestion(call, { ...input, interactionId })).resolves.toEqual({
      status: "stale",
    });
  await expect(
    controls.answerUserQuestion(call, { ...input, answers: { 其他问题: ["周一版"] } }),
  ).rejects.toThrow();
  expect(command).not.toHaveBeenCalled();
  await expect(controls.answerUserQuestion(call, input)).resolves.toEqual({ status: "accepted" });
  expect(read).toHaveBeenLastCalledWith(call, target.sessionId, true);
  expect(command.mock.calls[0]?.[0]).toMatchObject({
    envelope: {
      sessionId: target.sessionId,
      payload: {
        interactionId: "ordinary",
        answer: { action: "accept", content: { answer: "周一版" } },
      },
    },
  });
  read.mockResolvedValue({ target, event: { interactions: [] } });
  await expect(controls.answerUserQuestion(call, input)).resolves.toEqual({ status: "stale" });
  expect(command).toHaveBeenCalledTimes(1);
});

it("跨会话提问仅向随包助理开放，远端或只读会话在挂镜像前拒绝", async () => {
  const { createSessionReads } =
    await import("../../../../../packages/services/src/extensions/sessionReads.js");
  let ref: Record<string, unknown> = session,
    actions = ["sendToSession"];
  const reads = createSessionReads({
    sessions: {
      run: async () => ({ view: "summary", summary: { session: ref, availableActions: actions } }),
    },
    currentGen: () => 1,
    localSourceServerId: () => "local",
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  } as unknown as Parameters<typeof createSessionReads>[0]);
  const allowed = { pluginId: "zbot@zcode-plugins-official", gen: 1 };
  await expect(
    reads.readInteractions({ ...allowed, pluginId: "other" }, session.sessionId, true),
  ).rejects.toMatchObject({ code: "forbidden" });
  ref = { ...session, sourceServerId: "remote" };
  await expect(reads.readInteractions(allowed, session.sessionId, true)).rejects.toMatchObject({
    code: "forbidden",
  });
  ref = session;
  actions = [];
  await expect(reads.readInteractions(allowed, session.sessionId, true)).rejects.toMatchObject({
    code: "forbidden",
  });
  reads.dispose();
});

it("升级时已待核对的旧汇报按原正文和原请求重放", async () => {
  const f = await fixture(),
    state = newState(),
    event = {
      key: "old",
      sessionId: session.sessionId,
      commandId: "old",
      status: "completed" as const,
      sequence: 1,
    };
  state.brainId = brain;
  state.reports = [{ brainId: brain, requestId: "legacy-id", events: [event] }];
  const tracker = new OperationTracker(f.ctx, state, {
    save: async () => {},
    changed: () => {},
    enabled: () => true,
    autoReport: () => true,
    model: () => "",
    notify: async () => {},
    error: vi.fn(),
  });
  cleanup.push(async () => tracker.dispose());
  await tracker.flushReport();
  const { key: _key, ...facts } = event;
  expect(f.sessions.sendToSession).toHaveBeenCalledWith({
    sessionId: brain,
    requestId: "legacy-id",
    textOnly: true,
    prompt:
      "[Zbot operation update v1]\n请按下面的操作回执汇报进展，附原任务链接。仅回执明确的事实可以写入汇报。\n" +
      JSON.stringify([facts]),
  });
});

function trackerFor(f: Awaited<ReturnType<typeof fixture>>, state = newState(), model = () => "") {
  const notices = vi.fn(async () => {});
  const tracker = new OperationTracker(f.ctx, state, {
    save: async () => {},
    changed: () => {},
    enabled: () => true,
    autoReport: () => true,
    model,
    notify: notices,
    error: vi.fn(),
  });
  cleanup.push(async () => tracker.dispose());
  return { tracker, state, notices };
}
it("派工回执未知时保留操作，换工具调用重试或倒序回读都只有一笔", async () => {
  const f = await fixture();
  const initial = dispatch("original");
  const op = operation("original");
  const first = {
    ...initial,
    output: {
      text: JSON.stringify({
        session,
        operation: op,
        requestId: "original",
        admission: "unknown",
        delivery: "unknown",
      }),
    },
  } as SessionRow;
  const retry = {
    ...initial,
    rowId: 9,
    toolCallId: "retry",
    input: { retryOf: "original", prompt: "重试" },
    output: {
      text: JSON.stringify({
        session,
        operation: op,
        requestId: "original",
        admission: "accepted",
        delivery: "queued",
      }),
    },
  } as SessionRow;
  for (const rows of [
    [first, retry],
    [retry, first],
  ]) {
    const { tracker, state } = trackerFor(f);
    tracker.ingest([rows[0]!], brain, new Set());
    expect(state.items[0]?.operation).toEqual(op);
    tracker.ingest([rows[1]!], brain, new Set());
    expect(state.items).toHaveLength(1);
    tracker.refresh();
    await vi.waitFor(() => expect(state.items[0]?.status).toBe("completed"));
  }
});
it("返工回执待核对时接纳独立交办，再按原 ID 核对返工", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  const { readDispatch } = await import("../src/operations.js");
  const parent = readDispatch(dispatch("parent"), brain)!;
  parent.status = "completed";
  state.items.push(parent);
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(() => assistant.dispose());
  await assistant.start();
  const a = randomUUID(),
    b = randomUUID();
  f.sessions.sendToSession.mockResolvedValueOnce({ admission: "unknown" }).mockResolvedValue({
    admission: "accepted",
    delivery: "queued",
    operation: operation("revision"),
  });
  await expect(assistant.send("A 返工", false, a, parent.key)).rejects.toThrow();
  expect((await assistant.send("交给 B", false, b)).accepted).toBe(true);
  expect((await assistant.send("", true, a)).accepted).toBe(true);
  expect(f.sessions.sendToSession.mock.calls.map(([v]) => v.requestId)).toEqual([a, b, a]);
});
it("同一审批中途查询失败，保留状态和提醒身份", async () => {
  const f = await fixture(),
    { tracker, state, notices } = trackerFor(f);
  const op = operation("one");
  f.sessions.waitSessions.mockResolvedValue({
    operations: [{ operation: op, status: "needs_attention" }],
  });
  tracker.ingest([dispatch("one")], brain, new Set());
  tracker.refresh();
  await vi.waitFor(() => expect(notices).toHaveBeenCalledOnce());
  f.sessions.waitSessions.mockRejectedValueOnce(new Error("offline"));
  tracker.refresh();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(state.items[0]?.status).toBe("needs_attention");
  tracker.refresh();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(notices).toHaveBeenCalledOnce();
  expect(state.events).toHaveLength(1);
});
it("执行先完成、交付随后可读时重启补报一次，手动重取与后台共享结果", async () => {
  const f = await fixture(),
    { tracker, state, notices } = trackerFor(f);
  state.brainId = brain;
  tracker.ingest([dispatch("one")], brain, new Set());
  f.sessions.readRows.mockRejectedValueOnce(new Error("offline"));
  tracker.refresh();
  await vi.waitFor(() => expect(notices).toHaveBeenCalledOnce());
  await tracker.flushReport();
  tracker.dispose();
  const { saveState } = await import("../src/storage.js");
  await saveState(f.root, state);
  const saved = await loadState(f.root);
  const { tracker: resumed } = trackerFor(f, saved);
  f.sessions.readRows.mockResolvedValue({
    logEpoch: "1",
    hasMore: false,
    rows: [
      {
        kind: "turnHeader",
        rowId: 1,
        sourceCommandId: "one",
        turnId: "t",
        state: "completedSuccess",
      },
      { kind: "assistantText", rowId: 2, turnId: "t", text: "迟到的交付", state: "complete" },
    ],
  });
  resumed.refresh();
  await vi.waitFor(() => expect(saved.items[0]!.delivery?.text).toBe("迟到的交付"));
  await resumed.delivery(saved.items[0]!.key);
  await resumed.flushReport();
  await resumed.flushReport();
  expect(f.sessions.sendToSession).toHaveBeenCalledTimes(2);
  expect(f.sessions.sendToSession.mock.calls[1]![0].prompt).toContain("迟到的交付");
});
it("重启后 CLI 从扩展列出、重发和放弃指定的未确认批次", async () => {
  const f = await fixture();
  const { saveState } = await import("../src/storage.js");
  const { activate, deactivate } = await import("../src/extension.js");
  const state = newState();
  state.brainId = brain;
  const ids = [randomUUID(), randomUUID()];
  state.reports = ids.map((requestId) => ({
    requestId,
    brainId: brain,
    model: "p/removed",
    attempt: "unconfirmed",
    rejected: true,
    events: [
      {
        key: requestId,
        sessionId: session.sessionId,
        commandId: "old",
        status: "completed",
        sequence: 1,
      },
    ],
  }));
  await saveState(f.root, state);
  const ctx = {
    ...f.ctx,
    views: { register: vi.fn() },
    settings: {
      ...f.ctx.settings,
      get: async () => ({ values: { auto_report: true } }),
    },
  } as unknown as ExtensionContext;
  let output = "";
  const cli = (...args: string[]) =>
    runZbotClient(["reports", ...args], {
      dataRoot: async () => f.dataRoot,
      stdout: { write: (s) => (output = s) },
      stderr: { write: (s) => (output = s) },
    });
  await activate(ctx);
  try {
    expect(await cli("pending")).toBe(0);
    expect(JSON.parse(output).map((item: { requestId: string }) => item.requestId)).toEqual(ids);
    expect(await cli("discard", ids[0]!)).toBe(0);
    expect(await cli("resend", ids[1]!)).toBe(0);
    expect(await cli("resend", ids[1]!)).toBe(1);
    expect(f.sessions.sendToSession).toHaveBeenCalledTimes(1);
    expect(f.sessions.sendToSession.mock.calls[0]?.[0].requestId).not.toBe(ids[1]);
    expect(await cli("pending")).toBe(0);
    expect(JSON.parse(output)).toEqual([]);
  } finally {
    await deactivate();
  }
  expect((await loadState(f.root)).reports).toEqual([]);
});

it("首次发送前模型已失效，换可用模型后新旧汇报均可接纳", async () => {
  const f = await fixture(),
    state = newState();
  let model = "p/old";
  const { tracker } = trackerFor(f, state, () => model);
  state.brainId = brain;
  const event = {
    key: "one",
    commandId: "one",
    sessionId: session.sessionId,
    status: "completed" as const,
    sequence: 1,
  };
  state.events.push(event);
  f.sessions.sendToSession.mockImplementation(async ({ model: sentModel }) => {
    if (sentModel === "p/old")
      throw Object.assign(new Error("模型已移除"), { code: "invalid-input" });
    return { admission: "accepted", operation: operation("report") };
  });
  await tracker.flushReport().catch(() => {});
  model = "p/new";
  state.events.push({ ...event, key: "two", commandId: "two" });
  await tracker.flushReport();
  await tracker.flushReport();
  expect(state.events).toHaveLength(0);
  expect(state.reports).toHaveLength(0);
  const reports = f.sessions.sendToSession.mock.calls
    .map(([r]) => r)
    .filter((r) => r.model === "p/new");
  expect(reports.map((r) => r.prompt).join(" ")).toContain('"commandId":"one"');
  expect(reports.map((r) => r.prompt).join(" ")).toContain('"commandId":"two"');
});

it("旧批回执未知时独立项目先汇报，同一委托的新进展保持顺序", async () => {
  const f = await fixture(),
    state = newState();
  state.brainId = brain;
  let model = "p/old";
  const { tracker } = trackerFor(f, state, () => model);
  const event = {
    key: "A",
    commandId: "A",
    sessionId: session.sessionId,
    status: "needs_attention" as const,
    sequence: 1,
  };
  state.events.push(event);
  f.sessions.sendToSession.mockResolvedValueOnce({ admission: "unknown" });
  await tracker.flushReport();
  const original = f.sessions.sendToSession.mock.calls[0]![0];
  model = "p/new";
  state.events.push(
    { ...event, commandId: "B", key: "B" },
    { ...event, status: "completed", sequence: 2 },
  );
  f.sessions.sendToSession.mockImplementation(async (input) => {
    if (input.requestId === original.requestId)
      throw Object.assign(new Error("旧模型不可用"), { code: "invalid-input" });
    return { admission: "accepted", operation: operation("report-B") };
  });
  await tracker.flushReport();
  const calls = f.sessions.sendToSession.mock.calls.map(([input]) => input);
  expect(calls[1]).toMatchObject({
    model: "p/new",
    prompt: expect.stringContaining('"commandId":"B"'),
  });
  expect(calls[2]).toEqual(original);
  expect(state.events.map((e) => [e.key, e.sequence])).toEqual([["A", 2]]);
  expect(state.reports.map((r) => r.requestId)).toEqual([original.requestId]);
});
it("旧版占位与成功重试在历史回读后合并，两个目标的真实操作保持独立", async () => {
  const f = await fixture(),
    state = newState();
  const { readDispatch } = await import("../src/operations.js");
  const original = dispatch("first"),
    accepted = readDispatch(original, brain)!;
  state.items.push(
    { ...accepted, key: "call:first", callId: "first", operation: undefined, status: "unknown" },
    { ...accepted, callId: "retry" },
  );
  const { tracker } = trackerFor(f, state);
  tracker.ingest([original], brain, new Set());
  expect(state.items).toHaveLength(1);
  const different = { ...session, sessionId: "sess_other" };
  tracker.ingest(
    [
      {
        ...original,
        toolCallId: "another",
        input: { prompt: "另一项目", retryOf: "first" },
        output: {
          text: JSON.stringify({
            requestId: "first",
            session: different,
            operation: { session: different, sessionId: different.sessionId, commandId: "first" },
            admission: "accepted",
            delivery: "queued",
          }),
        },
      } as SessionRow,
    ],
    brain,
    new Set(),
  );
  expect(state.items.map((i) => i.operation?.sessionId)).toEqual([session.sessionId, "sess_other"]);
});

it("委托通知经宿主保留原标记，点击已不在历史窗口的委托仍能定位", async () => {
  const f = await fixture(),
    state = newState();
  const { createNotificationRelay } =
    await import("../../../../../packages/services/src/extensions/notificationRelay.js");
  const { notificationsShowInputSchema } = await import("@zcode/shared/extension-host");
  const { readDispatch } = await import("../src/operations.js");
  const pluginId = f.ctx.extension.id,
    viewId = pluginId + "/home",
    item = readDispatch(dispatch("old"), brain)!;
  state.brainId = brain;
  state.items.push(item);
  for (let i = 0; i < 100; i++) {
    const done = readDispatch({ ...dispatch("history-" + i), rowId: 10 + i }, brain)!;
    state.items.push({ ...done, status: "completed" });
  }
  const relay = createNotificationRelay({
    staticTable: () =>
      ({
        plugins: [{ pluginId, extension: { state: "ok", views: [{ pluginId, id: viewId }] } }],
      }) as ReturnType<Parameters<typeof createNotificationRelay>[0]["staticTable"]>,
    grantState: () => undefined,
    logger: { info: vi.fn() },
  });
  let clicked: string | undefined;
  const registration = relay.onRequests((req) => {
    expect(req.viewId).toBe(viewId);
    clicked = req.anchor;
    relay.ack({ requestId: req.requestId, result: { shown: true } });
  });
  vi.mocked(f.ctx.notifications.show).mockImplementation((input) =>
    relay.show(pluginId, notificationsShowInputSchema.parse(input)),
  );
  const assistant = new Assistant(f.ctx, state);
  cleanup.push(async () => {
    await assistant.dispose();
    registration.dispose();
    relay.dispose();
  });
  await assistant.start();
  await vi.waitFor(() => expect(clicked).toBeTruthy());
  expect((await assistant.snapshot()).items.some((i) => i.key === item.key)).toBe(false);
  expect((await assistant.snapshot(clicked)).items.find((i) => i.focused)?.key).toBe(item.key);
});
