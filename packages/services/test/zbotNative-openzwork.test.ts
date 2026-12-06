// OZ-F015：Host 内 Zbot 服务的委托记录、跟进、核心会话与返工（docs/specs/zbot-openzwork.md）。
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SessionControlError,
  type AppSessionRef,
  type AppTrustedContext,
  type OperationSnapshot,
} from "@zcode/session-control/contracts";
import type { AppControlServiceHandle } from "../src/app-control/contract.js";
import {
  SETTLED_DELEGATION_LIMIT,
  ZBOT_PLUGIN_ID,
  ZbotStore,
  createZbotService,
  createZbotWorkspace,
  type ZbotServiceInstance,
} from "../src/zbot-openzwork/index.js";

const HOST = "local";
let root: string;
let store: ZbotStore;
let service: ZbotServiceInstance | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-native-"));
  store = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
});
afterEach(async () => {
  service?.dispose();
  service = undefined;
  store.close();
  await rm(root, { recursive: true, force: true });
});

const ref = (sessionId: string, workspacePath = "/work/project"): AppSessionRef => ({
  kind: "app",
  sourceServerId: HOST,
  workspacePath,
  sessionId,
});
const sessionCaller = (sessionId: string, workspacePath: string): AppTrustedContext =>
  ({ caller: "session", rootSession: ref(sessionId, workspacePath), allowedScopes: [] }) as never;
const snapshot = (
  sessionId: string,
  commandId: string,
  status: OperationSnapshot<AppSessionRef>["status"],
  attention?: OperationSnapshot<AppSessionRef>["attention"],
): OperationSnapshot<AppSessionRef> => ({
  operation: { session: ref(sessionId), sessionId, commandId },
  epoch: "e",
  revision: 1,
  status,
  ...(attention ? { attention } : {}),
});

function harness(options: { enabled?: boolean } = {}) {
  const plugin = join(root, "plugin");
  const state = { enabled: options.enabled ?? true };
  const bindings: Array<{ inputSource?: unknown }> = [];
  const waitResults: Array<OperationSnapshot<AppSessionRef>[]> = [];
  const control = {
    listSessions: vi.fn(async () => ({
      sessions: [
        {
          session: ref("other"),
          title: "需要确认的任务",
          status: "needs_attention" as const,
          availableActions: [],
        },
      ],
      searchScope: { scopes: [], unavailableSources: [] },
    })),
    createSession: vi.fn(async (_ctx: unknown, input: { requestId: string }) => ({
      requestId: input.requestId,
      creation: "created" as const,
      firstInput: "accepted" as const,
      delivery: "start_now" as const,
      session: ref(`core-${input.requestId}`, join(root, "core")),
      operation: {
        session: ref(`core-${input.requestId}`, join(root, "core")),
        sessionId: `core-${input.requestId}`,
        commandId: "cmd-core",
      },
    })),
    readSession: vi.fn(async () => ({ view: "summary" })),
    waitSessions: vi.fn(async () => ({
      status: "completed" as const,
      operations: waitResults.shift() ?? [],
    })),
    sendToSession: vi.fn(
      async (_ctx: unknown, input: { session: AppSessionRef; requestId: string }) => ({
        requestId: input.requestId,
        session: input.session,
        operation: {
          session: input.session,
          sessionId: input.session.sessionId,
          commandId: "cmd-revision",
        },
        admission: "accepted" as const,
        delivery: "start_now" as const,
      }),
    ),
  };
  const handle = {
    sourceServerId: HOST,
    service: {
      control,
      bind: vi.fn(),
      bindClient: vi.fn(async (binding: { inputSource?: unknown }) => {
        bindings.push(binding);
        return { caller: "client", allowedScopes: [] };
      }),
    },
  } as unknown as AppControlServiceHandle;
  const projects = { ensure: vi.fn(async () => "project-zbot") };
  service = createZbotService({
    store: async () => store,
    plugin: async () => ({ ...state, rootPath: plugin }),
    appControl: () => handle,
    workspace: createZbotWorkspace(),
    projects,
    readLatestReply: async () => "交付：已修复",
    coreWorkspacePath: join(root, "core"),
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    pollMs: 5,
  });
  return { service, control, projects, state, bindings, waitResults, plugin };
}

it("未启用时总览为空，委托不记录", async () => {
  const { service, state } = harness({ enabled: false });
  expect(await service.getOverview()).toEqual({
    enabled: false,
    core: null,
    delegations: [],
    attention: [],
  });
  state.enabled = false;
  await expect(service.openCore()).rejects.toThrow(SessionControlError);
});

it("打开 Zbot 建立专属工作区，只写一次岗位模板；第一条消息创建核心会话", async () => {
  const { service, plugin, projects, control, bindings } = harness();
  await mkdir(join(plugin, "templates"), { recursive: true });
  await writeFile(join(plugin, "templates", "AGENTS.md"), "岗位模板");
  const core = await service.openCore();
  expect(core).toEqual({ workspacePath: join(root, "core"), projectId: "project-zbot" });
  expect(projects.ensure).toHaveBeenCalledWith(join(root, "core"), "Zbot");
  await writeFile(join(root, "core", "AGENTS.md"), "用户改过的岗位");
  const started = await service.startCore({ prompt: "看看今天的进展", requestId: "r1" });
  expect(started).toMatchObject({ creation: "created", session: { sessionId: "core-r1" } });
  expect(control.createSession).toHaveBeenCalledWith(expect.anything(), {
    project: { kind: "app", projectId: "project-zbot", sourceServerId: HOST },
    prompt: "看看今天的进展",
    requestId: "r1",
    mode: "build",
  });
  expect(bindings.at(-1)?.inputSource).toEqual({ kind: "extension", pluginId: ZBOT_PLUGIN_ID });
  expect(await service.startCore({ prompt: "再来一次", requestId: "r2" })).toMatchObject({
    creation: "existing",
    session: { sessionId: "core-r1" },
  });
  expect(control.createSession).toHaveBeenCalledOnce();
  expect(await readFile(join(root, "core", "AGENTS.md"), "utf8")).toBe("用户改过的岗位");
});

it("只记录名册会话已接纳的命令，同一命令只记一次", async () => {
  const { service } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "session" });
  const fromCore = sessionCaller("core-session", core.workspacePath);
  const result = (
    sessionId: string,
    commandId: string,
    admission: "accepted" | "rejected" | "unknown",
  ) => ({
    requestId: "r",
    session: ref(sessionId),
    operation: { session: ref(sessionId), sessionId, commandId },
    admission,
    delivery: admission === "rejected" ? ("none" as const) : ("unknown" as const),
  });
  await service.recordCommand({
    context: fromCore,
    kind: "send",
    prompt: "修复 CI\n细节",
    result: result("t1", "c1", "accepted"),
  });
  await service.recordCommand({
    context: fromCore,
    kind: "send",
    prompt: "修复 CI",
    result: result("t1", "c1", "accepted"),
  });
  await service.recordCommand({
    context: fromCore,
    kind: "send",
    prompt: "被拒绝",
    result: result("t2", "c2", "rejected"),
  });
  await service.recordCommand({
    context: fromCore,
    kind: "send",
    prompt: "未知",
    result: result("t3", "c3", "unknown"),
  });
  await service.recordCommand({
    context: sessionCaller("stranger", "/work/other"),
    kind: "send",
    prompt: "普通会话",
    result: result("t4", "c4", "accepted"),
  });
  const open = store.openDelegations();
  expect(open.map((entry) => [entry.target.sessionId, entry.commandId, entry.title])).toEqual([
    ["t1", "c1", "修复 CI"],
    ["t3", "c3", "未知"],
  ]);
});

it("跟进到完成时写入预览；待处理事项与其他需要处理的会话进入列表", async () => {
  const { service, waitResults } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "session" });
  const fromCore = sessionCaller("core-session", core.workspacePath);
  for (const [session, command] of [
    ["t1", "c1"],
    ["t2", "c2"],
  ] as const)
    await service.recordCommand({
      context: fromCore,
      kind: "create",
      prompt: `任务 ${session}`,
      result: {
        requestId: "r",
        creation: "created",
        firstInput: "accepted",
        delivery: "start_now",
        session: ref(session),
        operation: { session: ref(session), sessionId: session, commandId: command },
      },
    });
  waitResults.push([
    snapshot("t1", "c1", "completed"),
    snapshot("t2", "c2", "needs_attention", { kind: "approval", message: "允许写入？" }),
  ]);
  await vi.waitFor(() => expect(store.openDelegations()).toHaveLength(1));
  const overview = await service.getOverview();
  expect(overview.delegations.find((entry) => entry.commandId === "c1")).toMatchObject({
    status: "completed",
    preview: "交付：已修复",
  });
  expect(overview.attention).toEqual([
    expect.objectContaining({
      title: "任务 t2",
      attention: { kind: "approval", message: "允许写入？" },
    }),
    { session: expect.objectContaining({ sessionId: "other" }), title: "需要确认的任务" },
  ]);
});

it("返工以 Zbot 客户端身份提交到原会话，新委托带原委托出处", async () => {
  const { service, control, bindings } = harness();
  await service.openCore();
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { sourceServerId: HOST, workspacePath: "/work/project", sessionId: "t1" },
    commandId: "c1",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  const result = await service.requestRevision({
    delegationId: id,
    text: "按评审意见修改",
    requestId: "req-1",
  });
  expect(result.admission).toBe("accepted");
  expect(control.sendToSession).toHaveBeenCalledWith(expect.anything(), {
    session: expect.objectContaining({ sessionId: "t1" }),
    prompt: "按评审意见修改",
    requestId: "req-1",
  });
  expect(bindings.at(-1)?.inputSource).toEqual({ kind: "extension", pluginId: ZBOT_PLUGIN_ID });
  expect(store.getDelegation(result.delegationId!)).toMatchObject({
    revisionOf: id,
    commandId: "cmd-revision",
  });
});

it("原核心会话确认删除后释放，下一条消息重新创建；查询失败不释放", async () => {
  const { service, control } = harness();
  await service.startCore({ prompt: "开始", requestId: "first" });
  control.readSession.mockRejectedValueOnce(new SessionControlError("unavailable", "offline"));
  expect((await service.openCore()).session?.sessionId).toBe("core-first");
  control.readSession.mockRejectedValueOnce(new SessionControlError("forbidden", "deleted"));
  expect((await service.openCore()).session).toBeUndefined();
  expect(
    (await service.startCore({ prompt: "重新开始", requestId: "second" })).session?.sessionId,
  ).toBe("core-second");
});

it("资料按修订号保存并写入专属工作区，过期修订返回冲突", async () => {
  const { service } = harness();
  const core = await service.openCore();
  expect(
    JSON.parse(await readFile(join(core.workspacePath, ".zbot", "assistant.json"), "utf8")),
  ).toEqual({
    assistantId: "core",
  });
  const first = await service.getProfile("core");
  expect(first).toEqual({ name: "", role: "", memory: "", revision: 0 });
  const saved = await service.saveProfile({
    assistantId: "core",
    name: "小助",
    role: "跟进 CI",
    memory: "",
    revision: 0,
  });
  expect(saved).toEqual({
    status: "saved",
    profile: { name: "小助", role: "跟进 CI", memory: "", revision: 1 },
  });
  expect(await readFile(join(core.workspacePath, ".zbot", "profile.md"), "utf8")).toBe(
    "# 助理资料\n\n称呼：小助\n\n岗位要求：\n跟进 CI\n",
  );
  const stale = await service.saveProfile({
    assistantId: "core",
    name: "旧",
    role: "",
    memory: "",
    revision: 0,
  });
  expect(stale).toEqual({ status: "conflict", profile: saved.profile });
});

it("已结束的委托只保留最近的固定条数", () => {
  for (let index = 0; index < SETTLED_DELEGATION_LIMIT + 5; index++) {
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: { sourceServerId: HOST, workspacePath: "/w", sessionId: `s${index}` },
      commandId: `c${index}`,
      kind: "send",
      title: "",
      createdAt: index,
    });
    store.updateDelegation(id, { status: "completed", settledAt: index });
  }
  store.pruneSettled();
  const kept = store.recentSettled(1000);
  expect(kept).toHaveLength(SETTLED_DELEGATION_LIMIT);
  expect(kept.at(-1)?.commandId).toBe("c5");
});
