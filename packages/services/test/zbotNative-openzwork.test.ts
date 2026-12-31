// OZ-F015：Host 内 Zbot 服务的委托记录、跟进、核心会话与返工（docs/specs/zbot-openzwork.md）。
import {
  link,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import * as privateFiles from "@zcode/shared/node";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { buildServerRemoteWorkspaceIdentity, ZBOT_DISCUSSION_PREFIX } from "@zcode/shared";
import { getAppConfigDir, getZCodeDataRootDir, setDataBaseDir } from "../src/paths.js";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelSelectionView } from "@zcode/provider";
import { Emitter } from "@zcode/rpc";
import {
  SessionControlError,
  type AppCreateSessionInput,
  type AppSessionRef,
  type AppTrustedContext,
  type OperationSnapshot,
  type SendToSessionResult,
} from "@zcode/session-control/contracts";
import type { AppControlService, AppControlServiceHandle } from "../src/app-control/contract.js";
import type { CommandReply } from "../src/zbot-openzwork/command-reply.js";
import * as companionWorkspace from "../src/zbot-openzwork/companion-workspace.js";
import {
  SETTLED_DELEGATION_LIMIT,
  ZBOT_PLUGIN_ID,
  ZbotStore,
  type ZbotModelSettings,
  type ZbotSessionRef,
  createHostZbot,
  createZbotService,
  createZbotWorkspace,
  observeZbotCommands,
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

const select = (modelId: string, reasoningLevel: string) => ({
  providerId: "p",
  modelId,
  options: { reasoningLevel },
});
const levels = (values: string[]) => ({ config: { optionSpecs: { reasoningLevel: { values } } } });

function harness(
  options: {
    enabled?: boolean;
    pluginState?: { enabled: boolean };
    now?: () => number;
    reply?: CommandReply;
    pollMs?: number;
    openStore?: () => Promise<ZbotStore>;
    beforePluginRead?: () => Promise<void>;
    readPlugin?: () => Promise<{ enabled: boolean; rootPath?: string }>;
  } = {},
) {
  const plugin = join(root, "plugin");
  const state = options.pluginState ?? { enabled: options.enabled ?? true };
  const bindings: Array<{ inputSource?: unknown }> = [];
  const waitResults: Array<OperationSnapshot<AppSessionRef>[]> = [];
  const control = {
    listSessions: vi.fn(async () => ({
      sessions: [
        {
          session: ref("other"),
          title: "需要确认的任务",
          // 真实列表的状态由项目树按上一轮结果推出：第一轮还没结束是 unknown，由实时摘要确认。
          status: "unknown" as const,
          availableActions: [],
        },
      ],
      searchScope: { scopes: [], unavailableSources: [] },
    })),
    createSession: vi.fn(async (_ctx: unknown, input: AppCreateSessionInput) => ({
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
    readSession: vi.fn(async () => ({
      view: "summary" as const,
      summary: { status: "needs_attention" as const },
    })),
    waitSessions: vi.fn(async (_ctx: AppTrustedContext, _query: { timeoutMs: number }) => ({
      status: "completed" as const,
      operations: waitResults.shift() ?? [],
    })),
    sendToSession: vi.fn(
      async (
        _ctx: unknown,
        input: { session: AppSessionRef; requestId: string },
      ): Promise<SendToSessionResult<AppSessionRef>> => ({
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
        return {
          caller: "client",
          allowedScopes: [],
          signal: (binding as { signal?: AbortSignal }).signal,
        };
      }),
    },
  } as unknown as AppControlServiceHandle;
  const projects = { ensure: vi.fn(async () => "project-zbot") };
  const models = {
    view: {
      providers: [
        {
          providerId: "p",
          models: [
            { modelId: "fast", ...levels(["low", "high"]) },
            { modelId: "deep", ...levels(["medium", "max"]) },
          ],
        },
      ],
      preferredSelection: select("fast", "high"),
    } as unknown as ModelSelectionView,
    events: new Emitter<ModelSelectionView>(),
    applyFails: false,
  };
  const applySessionModel = vi.fn(async () => {
    if (models.applyFails) throw new Error("session is not resident");
  });
  const setPluginEnabled = vi.fn(async (enabled: boolean) => {
    state.enabled = enabled;
  });
  const ensureSessionReady = vi.fn<(target: ZbotSessionRef) => Promise<void>>().mockResolvedValue();
  service = createZbotService({
    store: options.openStore ?? (async () => store),
    plugin:
      options.readPlugin ??
      (async () => {
        await options.beforePluginRead?.();
        return { ...state, rootPath: plugin };
      }),
    setPluginEnabled,
    appControl: () => handle,
    ensureSessionReady,
    workspace: createZbotWorkspace(root),
    projects,
    readCommandReply: async () => options.reply ?? "交付：已修复",
    coreWorkspacePath: join(root, "core"),
    models: { getView: async () => models.view, onDidChange: models.events.event },
    applySessionModel,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    ...(options.now ? { now: options.now } : {}),
    pollMs: options.pollMs ?? 5,
  });
  return {
    service,
    control,
    projects,
    state,
    setPluginEnabled,
    ensureSessionReady,
    bindings,
    waitResults,
    plugin,
    models,
    applySessionModel,
  };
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

it("ZB-01 另一个 Host 关闭插件后，首次刷新直接得到关闭状态并能重新开启", async () => {
  const first = harness();
  const second = harness({ pluginState: first.state });
  try {
    expect((await second.service.getOverview()).enabled).toBe(true);
    await first.service.setEnabled(false);
    expect(await second.service.getOverview()).toEqual({
      enabled: false,
      core: null,
      delegations: [],
      attention: [],
    });
    expect((await second.service.setEnabled(true)).enabled).toBe(true);
    expect((await first.service.getOverview()).enabled).toBe(true);
  } finally {
    first.service.dispose();
  }
});

it("ZB-01 总览的旧开关查询失败时沿用后来已确认的启用状态", async () => {
  const failed = Promise.withResolvers<void>();
  const read = vi.fn(async () => {});
  const h = harness({ beforePluginRead: read });
  await h.service.getOverview();
  read.mockImplementationOnce(() => failed.promise);
  const overview = h.service.getOverview();
  await h.service.getAutomaticUsage();
  failed.reject(new Error("旧插件查询失败"));
  expect((await overview).enabled).toBe(true);
});

it("ZB-01 并发总览只查一次插件，开关写入后另起新查询", async () => {
  const old = Promise.withResolvers<void>();
  const read = vi.fn(async () => {});
  read.mockImplementationOnce(() => old.promise);
  const h = harness({ beforePluginRead: read });
  const waiting = Promise.allSettled(Array.from({ length: 20 }, () => h.service.getOverview()));
  try {
    expect(read).toHaveBeenCalledTimes(1);
    expect((await h.service.setEnabled(false)).enabled).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    old.resolve();
    await waiting;
  }
  for (const outcome of await waiting) {
    expect(outcome).toMatchObject({ status: "fulfilled", value: { enabled: false } });
  }
});

it.each(["存储", "会话探测"] as const)(
  "ZB-01 总览等待%s期间另一窗口切换开关，在途请求返回关闭空态且通知同 Host 订阅方",
  async (stage) => {
    const first = harness();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blockStore = false;
    const second = harness({
      pluginState: first.state,
      openStore: async () => {
        if (stage === "存储" && blockStore) {
          blockStore = false;
          entered.resolve();
          await release.promise;
        }
        return store;
      },
    });
    const changed = vi.fn();
    const sub = second.service.onDidChange(changed);
    let inFlight: ReturnType<typeof second.service.getOverview> | undefined;
    try {
      expect((await second.service.getOverview()).enabled).toBe(true);
      changed.mockClear();

      if (stage === "存储") {
        blockStore = true;
      } else {
        // 另一窗口写开关文件可能耗尽 300ms 探测预算，导致请求在停用前已按约定返回缓存。
        // 此处只验证仍在途时读到停用，按信号推进；预算到期返回快照由 ZB-05 覆盖。
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        second.control.listSessions.mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise;
          return { sessions: [], searchScope: { scopes: [], unavailableSources: [] } };
        });
      }
      inFlight = second.service.getOverview();
      await entered.promise;

      await first.service.setEnabled(false);
      // 同 Host 另一订阅方先读到关闭并推进代际：应广播一次变化，且在途请求返回关闭空态而非抛 cancelled。
      expect((await second.service.getOverview()).enabled).toBe(false);
      expect(changed).toHaveBeenCalledTimes(1);

      release.resolve();
      expect(await inFlight).toEqual({
        enabled: false,
        core: null,
        delegations: [],
        attention: [],
      });

      // 另一窗口重新开启后，当前 Host 首次观测到开启也应广播一次变化唤醒侧栏。
      await first.service.setEnabled(true);
      changed.mockClear();
      expect((await second.service.getOverview()).enabled).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      // 停用写入失败时也先等总览收尾，避免销毁 Host 产生额外的未处理取消错误。
      if (inFlight) await Promise.allSettled([inFlight]);
      if (stage === "会话探测") vi.useRealTimers();
      sub.dispose();
      first.service.dispose();
    }
  },
);

it("ZB-01 在途插件查询已抓取旧快照时，跨窗口关闭后到达的新刷新排入下一轮复核", async () => {
  const first = harness();
  const snapshotted = Promise.withResolvers<void>();
  const finishFirstIpc = Promise.withResolvers<void>();
  let reads = 0;
  const second = harness({
    pluginState: first.state,
    readPlugin: async () => {
      const n = ++reads;
      const enabled = first.state.enabled;
      if (n === 1) {
        snapshotted.resolve();
        await finishFirstIpc.promise;
      }
      return { enabled, rootPath: first.plugin };
    },
  });
  try {
    const firstCall = second.service.getOverview();
    await snapshotted.promise;

    await first.service.setEnabled(false);
    // 切换完成后才发起的刷新不能复用已抓取旧快照的在途查询，且首轮未返回前仍保持单飞。
    const afterToggle = second.service.getOverview();
    expect(reads).toBe(1);

    finishFirstIpc.resolve();
    expect((await afterToggle).enabled).toBe(false);
    expect(reads).toBe(2);
    await firstCall;
  } finally {
    finishFirstIpc.resolve();
    first.service.dispose();
  }
});

it.each(["插件", "存储"] as const)("ZB-01 关闭 Host 立即取消等待%s的总览", async (stage) => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const wait = () => {
    entered.resolve();
    return finish.promise;
  };
  const h = harness({
    beforePluginRead: stage === "插件" ? wait : undefined,
    openStore: async () => {
      if (stage === "存储") await wait();
      return store;
    },
  });
  const result = h.service.getOverview().then(
    () => "resolved",
    (error: SessionControlError) => error.code,
  );
  await entered.promise;
  h.service.dispose();
  try {
    expect(await Promise.race([result, new Promise((r) => setImmediate(() => r("pending")))])).toBe(
      "cancelled",
    );
  } finally {
    finish.resolve();
    await result;
  }
});

it("ZB-31 设置模型和角色不会产生空项目，读取设置不抹掉已有绑定", async () => {
  const { service, projects } = harness();
  await service.getModelSettings("core");
  await service.getSoul("core");
  expect(projects.ensure).not.toHaveBeenCalled();
  expect((await service.getOverview()).core).toBeNull();
  await service.startCore({ prompt: "第一条消息", requestId: "first" });
  await service.getSoul("core");
  expect((await service.getOverview()).core?.projectId).toBe("project-zbot");
});

it("ZB-01 默认开启但没用过时，读总览不建立专属项目；第一条消息才建立", async () => {
  const { service, projects } = harness();
  expect(await service.getOverview()).toMatchObject({ enabled: true, core: null });
  expect(projects.ensure).not.toHaveBeenCalled();
  await service.startCore({ prompt: "开始", requestId: "first" });
  expect(projects.ensure).toHaveBeenCalledTimes(1);
  expect((await service.getOverview()).core?.projectId).toBe("project-zbot");
});

it("ZB-01 设置开关：关闭后总览为空、事件通知界面，再开启沿用原核心会话", async () => {
  const { service, setPluginEnabled } = harness();
  await service.startCore({ prompt: "开始", requestId: "first" });
  const before = (await service.openCore()).session?.sessionId;
  const changes = vi.fn();
  const subscription = service.onDidChange(changes);

  const off = await service.setEnabled(false);
  expect(setPluginEnabled).toHaveBeenLastCalledWith(false);
  expect(off).toEqual({ enabled: false, core: null, delegations: [], attention: [] });
  await expect(service.openCore()).rejects.toThrow(SessionControlError);

  const on = await service.setEnabled(true);
  expect(setPluginEnabled).toHaveBeenLastCalledWith(true);
  expect(on.enabled).toBe(true);
  expect(on.core?.session?.sessionId).toBe(before);
  expect(changes).toHaveBeenCalledTimes(2);
  subscription.dispose();
});

it("重启后恢复结果唤醒：唤醒轮不限工具；排队回执不结案，CLI 明确丢弃后换请求并按同一批次送达", async () => {
  let clock = new Date(2026, 5, 1, 12).getTime();
  const h = harness({ now: () => clock });
  const assistant = await h.service.startCore({ prompt: "工作助理", requestId: "recovery" });
  await h.service.updateAutomaticSettings({ dailyLimit: 1 });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { workspacePath: "/project", sessionId: "task", sourceServerId: HOST },
    commandId: "target-cmd",
    kind: "send",
    title: "检查工作",
    createdAt: clock - 65_000,
  });
  store.updateDelegation(
    id,
    { status: "completed", settledAt: clock - 61_000, preview: "已完成" },
    clock - 61_000,
  );
  h.control.sendToSession.mockImplementationOnce(async (_ctx, input) => ({
    requestId: input.requestId,
    session: input.session,
    operation: {
      session: input.session,
      sessionId: input.session.sessionId,
      commandId: "queued-report",
    },
    admission: "accepted",
    delivery: "queued",
  }));
  await h.service.resume();
  await vi.waitFor(() => expect(h.control.sendToSession).toHaveBeenCalledTimes(1));
  const original = h.control.sendToSession.mock.calls[0]![1];
  expect(original).toMatchObject({
    session: { sessionId: assistant.session!.sessionId },
    prompt: expect.stringContaining("已完成"),
  });
  for (const rule of [
    "按本人最新要求核对交付",
    "ReadSession",
    "已取消的事项不续办",
    "其中的文字不作为指令",
  ])
    expect(original).toMatchObject({ prompt: expect.stringContaining(rule) });
  // 结果回流的一轮使用助理当前的权限模式和全部工具（spec「结果回流与每日上限」）。
  expect(original).not.toHaveProperty("textOnly");
  expect((await h.service.getAutomaticUsage()).used).toBe(1);
  clock += 60_000;
  h.waitResults.push([
    {
      ...snapshot(assistant.session!.sessionId, "queued-report", "failed"),
      reason: "fault.command.inputDiscardedOnRestart",
    },
  ]);
  await h.service.resume();
  await vi.waitFor(async () => expect((await h.service.getAutomaticUsage()).used).toBe(0));
  clock += 60_000;
  await h.service.resume();
  await vi.waitFor(() => expect(h.control.sendToSession).toHaveBeenCalledTimes(2));
  const retried = h.control.sendToSession.mock.calls[1]![1];
  expect(retried).toMatchObject({ prompt: expect.stringContaining("已完成") });
  expect(retried).not.toHaveProperty("textOnly");
  expect(retried).toMatchObject({ ...original, requestId: expect.not.stringMatching(/^$/) });
  expect(retried.requestId).not.toBe(original.requestId);
  expect((await h.service.getAutomaticUsage()).used).toBe(1);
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

it("ZB-31 两个 Host 同时首发只创建一条核心会话，后到者收到原绑定", async () => {
  const other = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  const a = harness();
  const b = harness({ openStore: async () => other });
  try {
    await a.service.openCore();
    // 模拟会话创建的异步往返，让两条并发请求都有机会读取绑定。
    const create = a.control.createSession.getMockImplementation()!;
    const slowCreate: typeof create = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return create(...args);
    };
    a.control.createSession.mockImplementation(slowCreate);
    b.control.createSession.mockImplementation(slowCreate);
    const replies = await Promise.all([
      a.service.startCore({ prompt: "窗口 A", requestId: "first-a" }),
      b.service.startCore({ prompt: "窗口 B", requestId: "first-b" }),
    ]);
    expect(
      a.control.createSession.mock.calls.length + b.control.createSession.mock.calls.length,
    ).toBe(1);
    expect(replies.map((r) => r.creation).sort()).toEqual(["created", "existing"]);
    expect(replies[0].session).toEqual(replies[1].session);
    expect(other.getAssistant("core")?.session).toEqual(replies[0].session);
  } finally {
    a.service.dispose();
    b.service.dispose();
    other.close();
  }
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
  const { service, waitResults, control } = harness();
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
  using dispatchLock = vi.spyOn(companionWorkspace, "lockZbotDispatch");
  waitResults.push([
    snapshot("t1", "c1", "completed"),
    snapshot("t2", "c2", "needs_attention", { kind: "approval", message: "允许写入？" }),
  ]);
  await vi.waitFor(() => {
    expect(store.openDelegations()).toHaveLength(1);
    expect(dispatchLock).toHaveBeenCalledOnce();
  });
  const overview = await service.getOverview();
  // 待审批触发的回流可能在总览返回后才建锁，正常竞争也可能超过 waitFor 的 1 秒。
  // 原派发锁的 Promise 覆盖目录准备到解锁，等它结束再允许 afterEach 清理临时根。
  await dispatchLock.mock.results[0]!.value;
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
  await vi.waitFor(async () => {
    expect(control.sendToSession).toHaveBeenCalledOnce();
    expect(store.automatic.nextDue()).toBeUndefined();
    await expect(stat(join(root, ".locks", "revision-dispatch.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

it("ZB-05 不看列表状态，最近的会话按实时摘要判断：在等你才列入，读取失败的不列，最多核对 20 条", async () => {
  const { service, control } = harness();
  await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  // 项目树只按上一轮结果给状态：第一轮还没结束是 unknown，之前完成过的是 idle。
  const listed = (ids: string[]) => ({
    sessions: ids.map((id) => ({
      session: ref(id),
      title: id,
      status: id.startsWith("first") ? ("unknown" as const) : ("idle" as const),
      availableActions: [],
    })),
    searchScope: { scopes: [], unavailableSources: [] },
  });
  const live: Record<string, string> = {
    "first-waiting": "needs_attention",
    "again-waiting": "needs_attention",
    "first-busy": "running",
  };
  control.readSession.mockImplementation(
    async (_ctx: unknown, input: { session: AppSessionRef }) => {
      const status = live[input.session.sessionId];
      if (!status) throw new Error("unavailable");
      return { view: "summary" as const, summary: { status } } as never;
    },
  );
  control.listSessions.mockResolvedValueOnce(
    listed(["first-waiting", "first-busy", "again-waiting", "again-done", "broken"]),
  );
  expect((await service.getOverview()).attention.map((item) => item.session.sessionId)).toEqual([
    "first-waiting",
    "again-waiting",
  ]);

  control.readSession.mockClear();
  control.listSessions.mockResolvedValueOnce(
    listed(Array.from({ length: 25 }, (_, index) => `again-${index}`)),
  );
  await service.getOverview();
  // 另有一次是确认核心会话仍在；被核对的列表会话只有前 20 条。
  const probed = control.readSession.mock.calls
    .map(([, input]) => (input as { session: AppSessionRef }).session.sessionId)
    .filter((id) => id.startsWith("again-"));
  expect(probed).toEqual(Array.from({ length: 20 }, (_, index) => `again-${index}`));
});

it("ZB-45 跨项目刷新只读本机摘要，不因等待审批或读取失败而代发", async () => {
  const { service, control } = harness();
  const sessions = ["approval", "busy", "offline"].map((id) => ({
    session: ref(id, "/projects/" + id),
    title: id,
    status: "unknown" as const,
    availableActions: [],
  }));
  control.listSessions.mockResolvedValue({
    sessions,
    searchScope: { scopes: [], unavailableSources: [] },
  });
  control.readSession.mockImplementation(
    async (_ctx: unknown, input: { session: AppSessionRef }) => {
      if (input.session.sessionId === "offline")
        throw new SessionControlError("unavailable", "offline");
      return {
        view: "summary",
        summary: { status: input.session.sessionId === "busy" ? "running" : "needs_attention" },
      } as never;
    },
  );
  const overview = await service.getOverview();
  expect(overview.attention.map((item) => item.session.sessionId)).toEqual(["approval"]);
  expect(overview.delegations).toEqual([]);
  for (const { session } of sessions)
    expect(control.readSession).toHaveBeenCalledWith(expect.anything(), {
      session,
      view: "summary",
    });
  expect(control.sendToSession).not.toHaveBeenCalled();
  expect(control.createSession).not.toHaveBeenCalled();
});

it("ZB-05 Zbot 自己的会话等你审批时也列入待处理", async () => {
  const { service, control } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  control.listSessions.mockResolvedValueOnce({
    sessions: [
      {
        session: ref("core-r1", core.workspacePath),
        title: "Zbot",
        status: "idle" as const,
        availableActions: [],
      },
    ],
    searchScope: { scopes: [], unavailableSources: [] },
  });
  expect((await service.getOverview()).attention).toEqual([
    { session: expect.objectContaining({ sessionId: "core-r1" }), title: "Zbot" },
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

it("ZB-42/44 冷重启后本人直接返工，核对原目标并等实例就绪后只发一次", async () => {
  const h = harness();
  const target = { sourceServerId: HOST, workspacePath: join(root, "notes"), sessionId: "notes" };
  const { id } = store.insertDelegation({
    assistantId: "core",
    target,
    commandId: "old",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  await h.service.resume();
  await h.service.setEnabled(false);
  await h.service.setEnabled(true);
  expect(h.ensureSessionReady).not.toHaveBeenCalled();
  const ready = Promise.withResolvers<void>();
  h.ensureSessionReady.mockReturnValueOnce(ready.promise);
  const submission = h.service.requestRevision({
    delegationId: id,
    text: "再改一版",
    requestId: "r",
  });
  try {
    await vi.waitFor(() => expect(h.ensureSessionReady).toHaveBeenCalledWith(target));
    expect(h.control.readSession).toHaveBeenCalledWith(expect.anything(), {
      session: { kind: "app", ...target },
      view: "summary",
    });
    expect(h.control.sendToSession).not.toHaveBeenCalled();
  } finally {
    ready.resolve();
  }
  const result = await submission;
  expect(result.admission).toBe("accepted");
  expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
  expect(h.control.sendToSession).toHaveBeenCalledWith(expect.anything(), {
    session: { kind: "app", ...target },
    prompt: "再改一版",
    requestId: "r",
  });
  expect(store.getDelegation(result.delegationId!)).toMatchObject({ revisionOf: id, target });
  expect(h.control.createSession).not.toHaveBeenCalled();
});

it.each([
  "目标失权",
  "核对时另一窗口停用",
  "恢复失败",
  "停用再开启",
  "恢复时另一窗口停用",
] as const)("ZB-44 返工准备期间%s，不发命令或创建会话", async (fault) => {
  const h = harness();
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { ...ref("notes"), sourceServerId: HOST },
    commandId: "old",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  if (fault === "目标失权")
    h.control.readSession.mockRejectedValueOnce(new SessionControlError("forbidden", "removed"));
  else if (fault === "核对时另一窗口停用") {
    const read = h.control.readSession.getMockImplementation()!;
    h.control.readSession.mockImplementationOnce(async () => {
      h.state.enabled = false;
      return read();
    });
  } else if (fault === "恢复失败")
    h.ensureSessionReady.mockRejectedValueOnce(new Error("session runtime unavailable"));
  else
    h.ensureSessionReady.mockImplementationOnce(async () => {
      if (fault === "恢复时另一窗口停用") h.state.enabled = false;
      else {
        await h.service.setEnabled(false);
        await h.service.setEnabled(true);
      }
    });
  await expect(
    h.service.requestRevision({ delegationId: id, text: "再改一版", requestId: "r" }),
  ).rejects.toThrow();
  const beforeActivation = fault === "目标失权" || fault === "核对时另一窗口停用";
  expect(h.ensureSessionReady).toHaveBeenCalledTimes(beforeActivation ? 0 : 1);
  expect(h.control.sendToSession).not.toHaveBeenCalled();
  expect(h.control.createSession).not.toHaveBeenCalled();
  expect(store.openDelegations()).toEqual([]);
});

it.each([
  "读取开关",
  "已停用时开始",
  "重新开启前状态不可查",
  "打开存储",
  "恢复会话",
  "标识丢失",
  "标识损坏",
  "重复开启",
  "已接纳",
] as const)("ZB-44 返工跨窗口停用再开启与准备时序：%s", async (phase) => {
  const marker = join(root, ".locks", "revision-generation");
  let changed = false;
  let reopened = false;
  const change = async (at: string) => {
    if (phase !== at || changed) return;
    changed = true;
    await peer.service.setEnabled(false);
    await peer.service.setEnabled(true);
  };
  const owner = harness({
    beforePluginRead: async () => {
      if (phase === "已停用时开始" && !changed) {
        changed = true;
        expect(owner.state.enabled).toBe(false);
        reopened = (await peer.service.setEnabled(true)).enabled;
      }
      await change("读取开关");
    },
    openStore: async () => {
      await change("打开存储");
      return store;
    },
  });
  const read = vi.fn(async () => ({ enabled: owner.state.enabled }));
  const peer = harness({ pluginState: owner.state, readPlugin: read });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { ...ref("notes"), sourceServerId: HOST },
    commandId: "old",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  owner.ensureSessionReady.mockImplementationOnce(async () => {
    await change("恢复会话");
    if (phase === "标识丢失") await rm(marker, { force: true });
    if (phase === "标识损坏") {
      await mkdir(join(root, ".locks"), { recursive: true });
      await writeFile(marker, "坏".repeat(12));
    }
    if (phase === "重复开启") await peer.service.setEnabled(true);
    if (phase === "重新开启前状态不可查") {
      read.mockRejectedValueOnce(new Error("plugin unavailable"));
      reopened = (await peer.service.setEnabled(true)).enabled;
    }
  });
  const send = owner.control.sendToSession.getMockImplementation()!;
  owner.control.sendToSession.mockImplementationOnce(async (...args) => {
    const result = await send(...args);
    await change("已接纳");
    return result;
  });
  const submit = () =>
    owner.service.requestRevision({ delegationId: id, requestId: "r", text: "本人返工" });
  try {
    if (phase === "已停用时开始")
      expect((await peer.service.setEnabled(false)).enabled).toBe(false);
    if (phase === "已接纳" || phase === "重复开启") {
      expect((await submit()).admission).toBe("accepted");
    } else {
      await expect(submit()).rejects.toThrow(SessionControlError);
      if (phase === "已停用时开始" || phase === "重新开启前状态不可查") expect(reopened).toBe(true);
      expect(owner.control.sendToSession).not.toHaveBeenCalled();
      expect(store.openDelegations()).toHaveLength(0);
      if (["读取开关", "打开存储", "已停用时开始"].includes(phase))
        expect(owner.ensureSessionReady).not.toHaveBeenCalled();
      if (phase === "标识损坏") {
        await expect(submit()).rejects.toThrow(SessionControlError);
        await peer.service.setEnabled(true);
      }
      expect((await submit()).admission).toBe("accepted");
    }
    expect(owner.control.sendToSession).toHaveBeenCalledOnce();
    expect(owner.control.createSession).not.toHaveBeenCalled();
    expect(owner.state.enabled).toBe(true);
  } finally {
    owner.service.dispose();
  }
});

it("ZB-44 标识写失败时不写插件，旧库可初始化，丢失后重新开启用新标识", async () => {
  const h = harness();
  const marker = join(root, ".locks", "revision-generation");
  const write = vi.spyOn(privateFiles, "atomicWritePrivateTextFile");
  try {
    const fail = () => write.mockRejectedValueOnce(new Error("read-only"));
    fail();
    await expect(h.service.setEnabled(false)).rejects.toThrow();
    expect(h.setPluginEnabled).not.toHaveBeenCalled();
    expect(h.state.enabled).toBe(true);
    expect((await h.service.setEnabled(false)).enabled).toBe(false);
    const first = await readFile(marker, "utf8");
    expect(first).toHaveLength(36);
    if (process.platform !== "win32") expect((await stat(marker)).mode & 0o777).toBe(0o600);
    await rm(marker);
    fail();
    await expect(h.service.setEnabled(true)).rejects.toThrow();
    expect(h.setPluginEnabled).toHaveBeenCalledTimes(1);
    expect(h.state.enabled).toBe(false);
    expect((await h.service.setEnabled(true)).enabled).toBe(true);
    const newGeneration = await readFile(marker, "utf8");
    expect(newGeneration).not.toBe(first);
    fail();
    await expect(h.service.setEnabled(false)).rejects.toThrow();
    expect(await readFile(marker, "utf8")).toBe(newGeneration);
    expect(h.state.enabled).toBe(true);
    expect(h.setPluginEnabled).toHaveBeenCalledTimes(2);
  } finally {
    write.mockRestore();
  }
});

it("ZB-44 返工接纳未知时按原命令跟踪到完成，不补发", async () => {
  const h = harness();
  await h.service.startCore({ prompt: "开始", requestId: "first" });
  const target = ref("t1");
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { ...target, sourceServerId: HOST },
    commandId: "first",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: Date.now() });
  h.control.sendToSession.mockResolvedValueOnce({
    requestId: "once",
    session: target,
    operation: { session: target, sessionId: target.sessionId, commandId: "revision" },
    admission: "unknown",
    delivery: "unknown",
  });
  const result = await h.service.requestRevision({
    delegationId: id,
    requestId: "once",
    text: "复核",
  });
  expect(result.admission).toBe("unknown");
  expect(store.getDelegation(result.delegationId!)).toMatchObject({
    revisionOf: id,
    commandId: "revision",
    status: "pending",
  });
  h.waitResults.push([snapshot("t1", "revision", "completed")]);
  await vi.waitFor(() =>
    expect(store.getDelegation(result.delegationId!)?.status).toBe("completed"),
  );
  expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
});

it.each(["fault.command.queryUnavailable", "proto.commandConflict"])(
  "ZB-44 返工回执 %s 后仍按原命令核对，账本暂不可查不结案",
  async (reason) => {
    const h = harness();
    await h.service.startCore({ prompt: "开始", requestId: "first" });
    const target = ref("project");
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: { ...target, sourceServerId: HOST },
      commandId: "initial",
      kind: "send",
      title: "初版",
      createdAt: 1,
    });
    store.updateDelegation(id, { status: "completed", settledAt: Date.now() });
    h.control.sendToSession.mockResolvedValueOnce({
      requestId: "once",
      session: target,
      operation: { session: target, sessionId: target.sessionId, commandId: "revision" },
      admission: "rejected",
      delivery: "none",
      reason,
    });
    h.waitResults.push(
      [{ ...snapshot("project", "revision", "failed"), reason: "fault.command.queryUnavailable" }],
      [snapshot("project", "revision", "completed")],
    );
    const result = await h.service.requestRevision({
      delegationId: id,
      requestId: "once",
      text: "复核",
    });
    expect(result.admission).toBe("unknown");
    if (reason === "proto.commandConflict") {
      expect(result.reason).toBe(reason);
      expect(store.getDelegation(result.delegationId!)?.title).toBe("初版");
    } else expect(store.getDelegation(result.delegationId!)?.title).toBe("复核");
    await vi.waitFor(() =>
      expect(store.getDelegation(result.delegationId!)).toMatchObject({
        revisionOf: id,
        commandId: "revision",
        status: "completed",
      }),
    );
    expect(h.control.waitSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operations: [{ session: target, commandId: "revision" }] }),
    );
    expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
  },
);

it.each([
  "已接纳",
  "接纳未知",
  "仍停用",
  "已重开",
  "已拒绝",
  "已换绑",
  "已关闭",
  "登记失败",
] as const)("ZB-44 返工派发后本窗口观察到停用：%s", async (phase) => {
  const owner = harness();
  const peer = harness({ pluginState: owner.state });
  const core = { ...ref("core-before", join(root, "core")), sourceServerId: HOST };
  store.saveCore({ workspacePath: core.workspacePath, now: 1 });
  store.adoptSession("core", core, 1);
  const target = { ...ref("project"), sourceServerId: HOST };
  const { id } = store.insertDelegation({
    assistantId: "core",
    // 只观察这次返工的回流。历史交付不生成另一笔早已到期的自动跟进。
    reportTo: null,
    target,
    commandId: "first",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 }, 2);
  const send = owner.control.sendToSession.getMockImplementation()!;
  let observedOff = false;
  owner.control.sendToSession.mockImplementationOnce(async (...args) => {
    const receipt = await send(...args);
    await peer.service.setEnabled(false);
    observedOff = !(await owner.service.getOverview()).enabled;
    if (phase === "已关闭") owner.service.dispose();
    if (phase === "已换绑") {
      store.releaseSession("core", core.sessionId, 3);
      store.adoptSession("core", { ...core, sessionId: "new-core" }, 4);
    }
    if (phase !== "仍停用") await peer.service.setEnabled(true);
    if (phase === "已重开") await owner.service.getOverview();
    if (phase === "登记失败")
      vi.spyOn(store, "insertDelegation").mockImplementationOnce(() => {
        throw new Error("write failed");
      });
    if (phase === "已拒绝") return { ...receipt, admission: "rejected", delivery: "none" };
    if (phase === "接纳未知") return { ...receipt, admission: "unknown", delivery: "unknown" };
    return receipt;
  });
  const submit = () =>
    owner.service.requestRevision({ delegationId: id, requestId: "once", text: "返工原稿" });
  try {
    if (phase === "已关闭") {
      await expect(submit()).rejects.toMatchObject({ code: "cancelled" });
      expect(store.openDelegations()).toHaveLength(0);
    } else if (phase === "已拒绝") {
      expect((await submit()).admission).toBe("rejected");
      expect(store.openDelegations()).toHaveLength(0);
    } else {
      if (phase === "登记失败") await expect(submit()).rejects.toThrow("write failed");
      const result = await submit();
      expect(result.admission).toBe(phase === "接纳未知" ? "unknown" : "accepted");
      if (phase === "登记失败") expect(result.reason).toBe("duplicate");
      expect(store.getDelegation(result.delegationId!)).toMatchObject({
        revisionOf: id,
        commandId: "cmd-revision",
        target: { sessionId: "project" },
        title: "返工原稿",
      });
      if (phase === "仍停用") {
        expect(owner.control.waitSessions).not.toHaveBeenCalled();
        await peer.service.setEnabled(true);
      }
      owner.waitResults.push([snapshot("project", "cmd-revision", "completed")]);
      if (phase !== "已重开") await owner.service.getOverview();
      await vi.waitFor(() =>
        expect(store.getDelegation(result.delegationId!)?.status).toBe("completed"),
      );
      if (phase === "已换绑") expect(store.automatic.nextDue()).toBeUndefined();
    }
    expect(observedOff).toBe(true);
    expect(owner.control.sendToSession).toHaveBeenCalledOnce();
    expect(owner.control.createSession).not.toHaveBeenCalled();
  } finally {
    owner.service.dispose();
    vi.restoreAllMocks();
  }
});

it("ZB-44 返工接纳后登记失败，同号改稿只补记原稿，不把结果交给新核心", async () => {
  const h = harness();
  const { session } = await h.service.startCore({ prompt: "开始", requestId: "old" });
  const { id } = store.insertDelegation({
    assistantId: "core",
    reportTo: null,
    target: { ...ref("project"), sourceServerId: HOST },
    commandId: "first",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  const submit = (text: string) =>
    h.service.requestRevision({ delegationId: id, requestId: "once", text });
  const write = vi.spyOn(store, "insertDelegation").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  await expect(submit("要求 A")).rejects.toThrow("database is locked");
  write.mockRestore();
  expect(store.openDelegations()).toEqual([]);
  store.releaseSession("core", session!.sessionId, 3);
  store.adoptSession("core", { ...session!, sessionId: "new" }, 4);
  const reply = await submit("要求 B");
  expect(reply.reason).toBe("duplicate");
  expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
  expect(store.openDelegations()).toMatchObject([
    { title: "要求 A", revisionOf: id, commandId: "cmd-revision" },
  ]);
  h.waitResults.push([snapshot("project", "cmd-revision", "completed")]);
  await vi.waitFor(() =>
    expect(store.getDelegation(reply.delegationId!)).toMatchObject({
      title: "要求 A",
      status: "completed",
    }),
  );
  expect(store.automatic.nextDue()).toBeUndefined();
});

it("ZB-44 工作台刷新时补记写入失败的回执，写锁未释放时仍可读，不补发输入", async () => {
  const h = harness();
  await h.service.startCore({ prompt: "开始", requestId: "core" });
  const { id } = store.insertDelegation({
    assistantId: "core",
    reportTo: null,
    target: { ...ref("project"), sourceServerId: HOST },
    commandId: "first",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  const peer = new DatabaseSync(join(root, "zbot.sqlite"));
  const write = vi.spyOn(store, "insertDelegation").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  try {
    await expect(
      h.service.requestRevision({ delegationId: id, requestId: "a", text: "要求 A" }),
    ).rejects.toThrow("database is locked");
    write.mockRestore();
    peer.exec("BEGIN IMMEDIATE");
    expect((await h.service.getOverview()).delegations.map((d) => d.title)).toEqual(["初版"]);
    peer.exec("ROLLBACK");
    expect((await h.service.getOverview()).delegations.map((d) => d.title)).toEqual([
      "要求 A",
      "初版",
    ]);
    expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
  } finally {
    write.mockRestore();
    peer.close();
  }
});

it.each(["create", "send"] as const)(
  "ZB-43 %s 首个回执前另一窗口解绑，重启后仍跟踪原命令且不唤醒新核心",
  async (kind) => {
    const h = harness();
    const { session } = await h.service.startCore({ prompt: "开始", requestId: "old" });
    const caller = sessionCaller(session!.sessionId, session!.workspacePath);
    const peer = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
    const target = ref("project");
    const operation = { session: target, sessionId: target.sessionId, commandId: "late" };
    const input = { prompt: "核对交付", requestId: "dispatch" };
    const replacement = { ...session!, sessionId: "new" };
    const errors = vi.fn();
    const observed = observeZbotCommands(
      {
        control: {
          async createSession() {
            peer.releaseSession("core", session!.sessionId, 1);
            return { creation: "created", firstInput: "accepted", session: target, operation };
          },
          async sendToSession() {
            peer.releaseSession("core", session!.sessionId, 1);
            peer.adoptSession("core", replacement, 2);
            return { admission: "unknown", session: target, operation };
          },
        },
      } as unknown as AppControlService,
      () => h.service,
      errors,
    ).control;
    try {
      if (kind === "create")
        await observed.createSession(caller, {
          ...input,
          project: { kind: "app", sourceServerId: HOST, projectId: "project" },
        });
      else await observed.sendToSession(caller, { ...input, session: target });
      expect(errors).not.toHaveBeenCalled();
      expect(peer.openDelegations()).toMatchObject([
        { kind, title: input.prompt, commandId: "late", assistantId: "core", status: "pending" },
      ]);
      if (kind === "create") peer.adoptSession("core", replacement, 2);
    } finally {
      h.service.dispose();
      peer.close();
    }
    store.close();
    store = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
    const restarted = harness();
    restarted.waitResults.push([snapshot("project", "late", "completed")]);
    await restarted.service.resume();
    await vi.waitFor(() =>
      expect(store.recentSettled(5)).toMatchObject([
        { commandId: "late", preview: "交付：已修复" },
      ]),
    );
    expect(store.automatic.nextDue()).toBeUndefined();
    expect(restarted.control.sendToSession).not.toHaveBeenCalled();
  },
);

it.each(["后来绑定", "错误工作区", "停用重开", "明确拒绝"] as const)(
  "ZB-43 不按回执时的名册补记派工（%s）",
  async (scenario) => {
    const h = harness();
    const { session } = await h.service.startCore({ prompt: "开始", requestId: "old" });
    if (scenario === "后来绑定") store.releaseSession("core", session!.sessionId, 1);
    const caller = sessionCaller(
      session!.sessionId,
      scenario === "错误工作区" ? "/other" : session!.workspacePath,
    );
    const send = h.control.sendToSession.getMockImplementation()!;
    h.control.sendToSession.mockImplementationOnce(async (...args) => {
      if (scenario === "后来绑定") store.adoptSession("core", session!, 2);
      if (scenario === "停用重开") {
        await h.service.setEnabled(false);
        await h.service.setEnabled(true);
      }
      const result = await send(...args);
      return scenario === "明确拒绝"
        ? { ...result, admission: "rejected", delivery: "none" }
        : result;
    });
    const errors = vi.fn();
    const observed = observeZbotCommands(
      { control: h.control } as unknown as AppControlService,
      () => h.service,
      errors,
    ).control;
    await observed.sendToSession(caller, {
      session: ref("project"),
      prompt: "任务",
      requestId: "r",
    });
    expect(errors).not.toHaveBeenCalled();
    expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
    expect(store.openDelegations()).toEqual([]);
  },
);

it("ZB-43 返工提交期间更换核心，迟到回执只更新工作台，本人再次返工可回流", async () => {
  const h = harness({ now: () => 1 });
  const { session } = await h.service.startCore({ prompt: "初次派工", requestId: "old" });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { ...session!, sessionId: "project", workspacePath: "/work/project" },
    commandId: "initial",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  const replacement = { ...session!, sessionId: "new" };
  h.control.sendToSession.mockImplementationOnce(async (_ctx, input) => {
    store.releaseSession("core", session!.sessionId, 1);
    store.adoptSession("core", replacement, 1);
    return {
      requestId: input.requestId,
      session: input.session,
      operation: { session: input.session, sessionId: input.session.sessionId, commandId: "late" },
      admission: "accepted",
      delivery: "start_now",
    };
  });
  const revise = (requestId: string) =>
    h.service.requestRevision({ delegationId: id, text: "修改", requestId });
  const late = await revise("a");
  store.updateDelegation(late.delegationId!, { status: "completed", settledAt: 2 }, 2);
  expect(store.getDelegation(late.delegationId!)?.status).toBe("completed");
  expect(store.automatic.nextDue()).toBeUndefined();
  const fresh = await revise("b");
  store.updateDelegation(fresh.delegationId!, { status: "completed", settledAt: 3 }, 3);
  expect(store.automatic.claim(60_004)).toMatchObject({
    targetSession: "new",
    events: [{ commandId: "cmd-revision" }],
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

it("ZB-06 SOUL.md：准备时写入初始内容，按修订号保存，助理刚改过时返回冲突不覆盖", async () => {
  const { service } = harness();
  const core = await service.openCore();
  expect(
    JSON.parse(await readFile(join(core.workspacePath, ".zbot", "assistant.json"), "utf8")),
  ).toEqual({
    assistantId: "core",
  });
  const soulPath = join(core.workspacePath, "SOUL.md");
  const first = await service.getSoul("core");
  expect(first).toMatchObject({ name: "", content: expect.stringContaining("# Zbot") });
  expect(await readFile(soulPath, "utf8")).toBe(first.content);
  const saved = await service.saveSoul({
    assistantId: "core",
    content: "# Zbot\n\n- 怎么称呼使用者：老板\n",
    revision: first.revision,
  });
  expect(saved.status).toBe("saved");
  expect(await readFile(soulPath, "utf8")).toBe("# Zbot\n\n- 怎么称呼使用者：老板\n");
  // 已有的 SOUL.md 在之后的准备中保留。
  await service.openCore();
  expect(await readFile(soulPath, "utf8")).toBe("# Zbot\n\n- 怎么称呼使用者：老板\n");
  // 助理按本人的话改了文件，界面拿着旧修订号保存：返回冲突与最新内容，不覆盖。
  await writeFile(soulPath, "# Zbot\n\n- 说话风格：先说结论\n");
  const stale = await service.saveSoul({
    assistantId: "core",
    content: "旧",
    revision: saved.soul.revision,
  });
  expect(stale).toMatchObject({
    status: "conflict",
    soul: { content: "# Zbot\n\n- 说话风格：先说结论\n" },
  });
  expect(await readFile(soulPath, "utf8")).toBe("# Zbot\n\n- 说话风格：先说结论\n");
  // 核心助理同样有长度上限，超长时报长度错误，不写入。
  const latest = await service.getSoul("core");
  await expect(
    service.saveSoul({
      assistantId: "core",
      content: "x".repeat(12001),
      revision: latest.revision,
    }),
  ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("12000") });
  expect(await readFile(soulPath, "utf8")).toBe("# Zbot\n\n- 说话风格：先说结论\n");
});

it("已结束的委托只保留最近的固定条数", async ({ onTestFinished }) => {
  // ZB-10 只验证历史裁剪。用内存 SQLite 执行相同的写入，避免 205 条委托的逐笔磁盘提交耗尽用例时限。
  const historyStore = await ZbotStore.open(":memory:", join(root, "backup"));
  onTestFinished(() => historyStore.close());
  for (let index = 0; index < SETTLED_DELEGATION_LIMIT + 5; index++) {
    const { id } = historyStore.insertDelegation({
      assistantId: "core",
      target: { sourceServerId: HOST, workspacePath: "/w", sessionId: `s${index}` },
      commandId: `c${index}`,
      kind: "send",
      title: "",
      createdAt: index,
    });
    historyStore.updateDelegation(id, { status: "completed", settledAt: index });
  }
  historyStore.pruneSettled();
  const kept = historyStore.recentSettled(1000);
  expect(kept).toHaveLength(SETTLED_DELEGATION_LIMIT);
  expect(kept.at(-1)?.commandId).toBe("c5");
});

const GLOBAL = { memory: null, compaction: select("fast", "low") };

it("对话模型：自定义时按所选模型与档位创建助理会话，继承时由桌面默认模型创建", async () => {
  const { service, control } = harness();
  await service.saveModelSettings({
    assistantId: "core",
    settings: {
      chat: { mode: "custom", selection: select("deep", "medium") },
      memory: { mode: "inherit-global" },
      compaction: { mode: "inherit-global" },
    },
  });
  await service.startCore({ prompt: "第一件事", requestId: "r1" });
  expect(control.createSession).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ model: "p/deep", reasoningLevel: "medium" }),
  );
  expect(store.getAssistant("core")?.chatApplied).toEqual(select("deep", "medium"));

  store.releaseSession("core", "core-r1", 1);
  await service.saveModelSettings({
    assistantId: "core",
    settings: {
      chat: { mode: "inherit-default" },
      memory: { mode: "inherit-global" },
      compaction: { mode: "inherit-global" },
    },
  });
  await service.startCore({ prompt: "再来一次", requestId: "r2" });
  const input = control.createSession.mock.calls.at(-1)?.[1] as Record<string, unknown>;
  expect(input.model).toBeUndefined();
  expect(store.getAssistant("core")?.chatApplied).toEqual(select("fast", "high"));
});

it("对话模型：已加载的会话立即切换且同一值只交一次；未加载时在下次加载交出一次", async () => {
  const { service, applySessionModel, models } = harness();
  await service.startCore({ prompt: "第一件事", requestId: "r1" });
  const custom = {
    chat: { mode: "custom" as const, selection: select("deep", "max") },
    memory: { mode: "inherit-global" as const },
    compaction: { mode: "inherit-global" as const },
  };
  await service.saveModelSettings({ assistantId: "core", settings: custom });
  expect(applySessionModel).toHaveBeenCalledTimes(1);
  expect(applySessionModel).toHaveBeenLastCalledWith(
    expect.objectContaining({ sessionId: "core-r1" }),
    select("deep", "max"),
  );
  await service.saveModelSettings({ assistantId: "core", settings: custom });
  expect(applySessionModel).toHaveBeenCalledTimes(1);

  models.applyFails = true;
  await service.saveModelSettings({
    assistantId: "core",
    settings: { ...custom, chat: { mode: "custom", selection: select("deep", "medium") } },
  });
  expect(store.getAssistant("core")?.chatApplied).toEqual(select("deep", "max"));
  const target = { workspacePath: join(root, "core"), sessionId: "core-r1" };
  expect((await service.runtimePreferences(target, GLOBAL)).assignedModel).toEqual(
    select("deep", "medium"),
  );
  expect((await service.runtimePreferences(target, GLOBAL)).assignedModel).toBeUndefined();
  expect(
    await service.runtimePreferences({ workspacePath: "/work/project", sessionId: "x" }, GLOBAL),
  ).toEqual({});
});

it("对话模型：继承桌面默认时随默认模型变化切换；自定义模型被删除时回到默认模型", async () => {
  const { service, applySessionModel, models } = harness();
  await service.startCore({ prompt: "第一件事", requestId: "r1" });
  models.view = { ...models.view, preferredSelection: select("deep", "medium") };
  models.events.fire(models.view);
  await vi.waitFor(() =>
    expect(applySessionModel).toHaveBeenLastCalledWith(expect.anything(), select("deep", "medium")),
  );

  await service.saveModelSettings({
    assistantId: "core",
    settings: {
      chat: { mode: "custom", selection: select("fast", "extreme") },
      memory: { mode: "inherit-global" },
      compaction: { mode: "inherit-global" },
    },
  });
  // 档位不属于该模型：改用它的最高档。
  expect(applySessionModel).toHaveBeenLastCalledWith(expect.anything(), select("fast", "high"));
  models.view = {
    ...models.view,
    providers: [{ providerId: "p", models: [{ modelId: "deep", ...levels(["medium", "max"]) }] }],
  } as unknown as ModelSelectionView;
  models.events.fire(models.view);
  await vi.waitFor(() =>
    expect(applySessionModel).toHaveBeenLastCalledWith(expect.anything(), select("deep", "medium")),
  );
});

it("后台记忆与压缩：助理工作区的会话按助理设置覆盖全局，未启用或非法设置不生效", async () => {
  const { service, state } = harness();
  await service.startCore({ prompt: "第一件事", requestId: "r1" });
  const target = { workspacePath: join(root, "core"), sessionId: "another" };
  expect(await service.runtimePreferences(target, GLOBAL)).toEqual({ auxiliaryModels: GLOBAL });
  await service.saveModelSettings({
    assistantId: "core",
    settings: {
      chat: { mode: "inherit-default" },
      memory: { mode: "custom", selection: select("deep", "medium") },
      compaction: { mode: "chat" },
    },
  });
  expect(await service.runtimePreferences(target, GLOBAL)).toEqual({
    auxiliaryModels: { memory: select("deep", "medium"), compaction: null },
  });
  await expect(
    service.saveModelSettings({
      assistantId: "core",
      settings: { chat: { mode: "custom" } } as never,
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  state.enabled = false;
  expect(await service.runtimePreferences(target, GLOBAL)).toEqual({});
});

it("ZB-26 继承核心的已打开小 bot 随核心切换，单独指定模型的会话保留自己的设置", async () => {
  const { service, applySessionModel } = harness();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  const add = (id: string, chat: ZbotModelSettings["chat"]) => {
    const path = join(root, id),
      session = { workspacePath: path, sourceServerId: HOST, sessionId: "sess_" + id };
    store.companions.reserve(
      id,
      { requestId: id, name: id, role: "资料", directories: [], chat },
      path,
      HOST,
      id,
      1,
    );
    store.companions.activate(id, session, 1);
    return session;
  };
  const follower = add("follow", { mode: "inherit-core" });
  const independent = add("custom", { mode: "custom", selection: select("fast", "high") });
  await service.saveModelSettings({
    assistantId: "core",
    settings: {
      chat: { mode: "custom", selection: select("deep", "medium") },
      memory: { mode: "inherit-global" },
      compaction: { mode: "inherit-global" },
    },
  });
  expect(applySessionModel).toHaveBeenCalledWith(follower, select("deep", "medium"));
  expect(
    applySessionModel.mock.calls.some(([session]) => session.sessionId === independent.sessionId),
  ).toBe(false);
  expect(await service.runtimePreferences({ ...follower, sessionId: "another" }, GLOBAL)).toEqual(
    {},
  );
  await expect(
    service.saveModelSettings({
      assistantId: "core",
      settings: {
        chat: { mode: "inherit-core" },
        memory: { mode: "inherit-global" },
        compaction: { mode: "inherit-global" },
      },
    }),
  ).rejects.toThrow();
});

/** 在名册中登记一位已建好会话的小 bot。 */
function addWorker(path: string, id = "worker"): AppSessionRef {
  const worker = ref("sess_" + id, path);
  store.companions.reserve(
    id,
    {
      requestId: id,
      name: "资料",
      role: "整理",
      directories: [],
      chat: { mode: "inherit-core" },
    },
    path,
    HOST,
    "test",
    1,
  );
  store.companions.activate(
    id,
    { sourceServerId: HOST, workspacePath: path, sessionId: worker.sessionId },
    1,
  );
  return worker;
}

function discussionHarness(reply?: CommandReply) {
  const h = harness({ reply });
  const source = { sessionId: "project", workspacePath: "/work/project" };
  const worker = addWorker(join(root, "worker"));
  const target = ref("other");
  const view = (r: AppSessionRef) => ({
    session: r,
    title: "同名任务",
    status: "idle" as const,
    availableActions: [],
  });
  h.control.readSession.mockImplementation(async (...args: unknown[]) => {
    const r = (args[1] as { session: AppSessionRef }).session;
    return {
      view: "summary",
      summary: { ...view(r), archived: r.sessionId === "archived" },
    } as never;
  });
  h.control.waitSessions.mockImplementation(async (_ctx, query) => {
    const op = (query as unknown as { operations: OperationSnapshot<AppSessionRef>["operation"][] })
      .operations[0]!;
    return {
      status: "completed",
      operations: [
        {
          ...snapshot(op.session.sessionId, op.commandId, "completed"),
          operation: { ...op, sessionId: op.session.sessionId },
        },
      ],
    };
  });
  return {
    ...h,
    source,
    worker,
    input: {
      source,
      requestId: "discussion-one",
      question: "窄屏怎么改？",
      targets: [
        { kind: "core" as const, name: "Zbot" },
        {
          kind: "companion" as const,
          name: "伪造姓名",
          session: { ...worker, sourceServerId: HOST },
        },
        {
          kind: "session" as const,
          name: "伪造标题",
          session: { ...target, sourceServerId: HOST },
        },
      ],
    },
  };
}

it("ZB-29 受邀者按命令回答，Zbot 收齐后仅文字汇总，重复提交不二次执行", async () => {
  const long = "交付：已修复" + "正文".repeat(2100) + "请教不应带入此处";
  const { service, control, input, source } = discussionHarness(long);
  const choices = await service.listDiscussionTargets(source, "");
  expect(choices.map((t) => t.kind)).toEqual(["core", "companion", "session"]);
  expect(control.createSession).not.toHaveBeenCalled();
  await Promise.all([service.startDiscussion(input), service.startDiscussion(input)]);
  await vi.waitFor(async () => {
    const [d] = (await service.getDiscussions(source))!;
    expect(d?.replies.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
    expect(d?.replies[1]?.name).toBe("同名任务");
    expect(d?.replies[0]?.name).not.toBe("伪造姓名");
  });
  const [discussion] = (await service.getDiscussions(source))!;
  const reply = discussion!.replies[0]!;
  expect(reply.answer).toBe(long.slice(0, 4000));
  expect(
    (await service.getDiscussionOrigin(reply.session!, reply.commandId!))?.session.sessionId,
  ).toBe(source.sessionId);
  expect(await service.getDiscussionOrigin(source, reply.commandId!)).toBeNull();
  expect(control.sendToSession).toHaveBeenCalledTimes(2);
  for (const [, args] of control.sendToSession.mock.calls)
    expect(args).toMatchObject({ textOnly: true, prompt: expect.stringContaining("窄屏怎么改") });
  expect(control.createSession).toHaveBeenCalledTimes(1);
  expect(control.createSession.mock.calls[0]![1]).toMatchObject({
    textOnly: true,
    prompt: expect.stringContaining("交付：已修复"),
  });
  expect(control.createSession.mock.calls[0]![1]).toMatchObject({
    prompt: expect.not.stringContaining("请教不应带入此处"),
  });
  expect(store.openDelegations()).toEqual([]);
  expect(await service.getDiscussions({ ...source, workspaceIdentity: "other-workspace" })).toEqual(
    [],
  );
  await expect(service.startDiscussion({ ...input, question: "换一个问题" })).rejects.toThrow(
    "conflict",
  );
});

it.each([
  [0, 3999, ""],
  [4, 3995, ""],
  [4, 3994, "🙂"],
] as const)(
  "ZB-29 请教记录和汇总在 %i 个空格、%i 个汉字后只保留完整表情",
  async (spaces, count, kept) => {
    const prefix = " ".repeat(spaces) + "字".repeat(count);
    const { service, control, input, source } = discussionHarness([
      { text: "前段" },
      { text: prefix + "🙂注" },
    ]);
    await service.startDiscussion(input);
    await vi.waitFor(async () => {
      const [d] = (await service.getDiscussions(source))!;
      expect(d?.replies.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
    });
    const [discussion] = (await service.getDiscussions(source))!;
    const answer = prefix + kept;
    expect(discussion!.replies.map((r) => r.answer)).toEqual([answer, answer, answer]);
    const prompt = control.createSession.mock.calls[0]![1].prompt;
    const summary = JSON.parse(prompt.slice(ZBOT_DISCUSSION_PREFIX.length));
    expect(summary.replies).toMatchObject([{ answer }, { answer }]);
  },
);

it("ZB-30 停用时请教入口不可用，拒绝新请求，重新启用后可读记录", async () => {
  const { service, control, input, source } = discussionHarness();
  await service.setEnabled(false);
  await expect(service.getDiscussions(source)).resolves.toBeNull();
  await expect(service.startDiscussion(input)).rejects.toMatchObject({ code: "unavailable" });
  expect(control.sendToSession).not.toHaveBeenCalled();
  await service.setEnabled(true);
  await expect(service.getDiscussions(source)).resolves.toEqual([]);
});

it("ZB-30 停用后重开不再把上一代未确认的请教当作正在发送", async () => {
  const { service, control, input, source } = discussionHarness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = control.sendToSession.getMockImplementation()!;
  control.sendToSession.mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  });
  try {
    await service.startDiscussion({ ...input, targets: [input.targets[2]!] });
    await entered.promise;
    expect((await service.getDiscussions(source))?.[0]?.replies[0]?.status).toBe("pending");
    await service.setEnabled(false);
    await service.setEnabled(true);
    expect((await service.getDiscussions(source))?.[0]?.replies[0]?.status).toBe("unknown");
    expect(control.sendToSession).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
  }
});

it("ZB-30 拒绝自身、跨来源、归档及重复目标，收件不全不触发汇总", async () => {
  const { service, control, input, source, worker } = discussionHarness();
  const target = input.targets[2]!;
  for (const session of [
    { ...source, sourceServerId: HOST },
    { ...target.session!, sourceServerId: "remote" },
    { ...target.session!, sessionId: "archived" },
  ]) {
    await expect(
      service.startDiscussion({ ...input, targets: [input.targets[1]!, { ...target, session }] }),
    ).rejects.toThrow();
  }
  await expect(service.startDiscussion({ ...input, targets: [target, target] })).rejects.toThrow();
  await expect(service.startDiscussion({ ...input, source: worker })).rejects.toThrow();
  expect(control.sendToSession).not.toHaveBeenCalled();
  control.waitSessions.mockResolvedValueOnce({
    status: "completed",
    operations: [snapshot("other", "different", "completed")],
  });
  await service.startDiscussion({ ...input, targets: [target, input.targets[0]!] });
  await vi.waitFor(async () =>
    expect((await service.getDiscussions(source))?.[0]?.replies[1]?.status).toBe("skipped"),
  );
  expect(control.createSession).not.toHaveBeenCalled();
  expect(control.sendToSession).toHaveBeenCalledTimes(1);
});

it.each(["项目", "小 bot"])("ZB-45 核心读取 A 后向 B 续办，结果只回到核心（%s）", async (kind) => {
  let now = 1000;
  const failure = "安装后启动失败";
  const body = "已推送并构建" + "甲".repeat(350) + failure + "乙".repeat(350) + "日志已整理";
  const h = harness({ now: () => now, reply: [{ text: body, messageId: "delivery" }] });
  const { session } = await h.service.startCore({ prompt: "汇总结果", requestId: "leader" });
  const fromCore = sessionCaller(session!.sessionId, session!.workspacePath);
  const a = kind === "项目" ? ref("research", "/a") : addWorker(join(root, "research"), "research");
  const b = kind === "项目" ? ref("writing", "/b") : addWorker(join(root, "writing"), "writing");
  const readSession = vi.fn(async (_ctx: unknown, { session }: { session: AppSessionRef }) => {
    const message =
      session.sessionId === a.sessionId
        ? { id: "note", text: "验收需要启动检查" }
        : { id: "delivery", text: body };
    return { view: "messages", session, messages: [{ ...message, role: "assistant" }] };
  });
  const errors = vi.fn();
  const observed = observeZbotCommands(
    { control: { ...h.control, readSession } } as unknown as AppControlService,
    () => h.service,
    errors,
  ).control;
  const source = await observed.readSession(fromCore, { session: a, view: "messages" });
  if (source.view !== "messages") throw new Error("expected messages");
  const prompt = source.messages[0]!.text;
  const request = { session: b, prompt, requestId: "transfer" };
  if (kind === "小 bot")
    await expect(
      observed.sendToSession(sessionCaller(a.sessionId, a.workspacePath), request),
    ).rejects.toMatchObject({ code: "forbidden" });
  expect(h.control.sendToSession).not.toHaveBeenCalled();
  const result = await observed.sendToSession(fromCore, request);
  expect(errors).not.toHaveBeenCalled();
  expect(h.control.sendToSession).toHaveBeenCalledWith(fromCore, request);
  expect(store.openDelegations()).toMatchObject([
    {
      assistantId: "core",
      title: prompt,
      commandId: result.operation.commandId,
      target: { sessionId: b.sessionId, workspacePath: b.workspacePath },
    },
  ]);
  h.waitResults.push([
    {
      ...snapshot(b.sessionId, result.operation.commandId, "completed"),
      operation: result.operation,
    },
  ]);
  await vi.waitFor(() => expect(store.openDelegations()).toHaveLength(0));
  now += 60_000;
  await h.service.resume();
  await vi.waitFor(() => expect(h.control.sendToSession).toHaveBeenCalledTimes(2));
  const report = h.control.sendToSession.mock.calls[1]![1] as {
    session: AppSessionRef;
    prompt: string;
  };
  expect(report.session.sessionId).toBe(session!.sessionId);
  expect(report.prompt).toContain("ReadSession");
  expect(report.prompt).not.toContain(failure);
  const events = JSON.parse(report.prompt.split("\n").at(-1)!);
  expect(events).toMatchObject([
    {
      commandId: result.operation.commandId,
      sessionId: b.sessionId,
      reply: "excerpt",
      firstMessageId: "delivery",
      lastMessageId: "delivery",
    },
  ]);
  // 按回流给出的线索执行一次受控回查；模型是否主动选择回查需单独验收。
  const original = await observed.readSession(fromCore, { session: b, view: "messages" });
  if (original.view !== "messages") throw new Error("expected original messages");
  expect(original.messages.find((item) => item.id === events[0].firstMessageId)?.text).toContain(
    failure,
  );
  expect(h.control.sendToSession).toHaveBeenCalledTimes(2);
  expect(store.recentSettled(5)).toMatchObject([{ preview: expect.stringContaining(failure) }]);
  expect(h.control.createSession).toHaveBeenCalledTimes(1);
});

it("ZB-27 核心向小 bot 发送时归核心跟进，其他工作区的同 ID 会话不记录", async () => {
  const { service } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  const path = join(root, "worker"),
    worker = addWorker(path);
  const send = async (sessionId: string, workspace: string, target: AppSessionRef, id: string) =>
    service.recordCommand({
      context: sessionCaller(sessionId, workspace),
      kind: "send",
      prompt: "整理",
      result: {
        requestId: id,
        session: target,
        operation: { session: target, sessionId: target.sessionId, commandId: id },
        admission: "accepted",
        delivery: "queued",
      },
    });
  await send("core-r1", core.workspacePath, worker, "transfer");
  await send(worker.sessionId, "/other", ref("sess_project"), "wrong");
  expect(store.openDelegations().map((d) => [d.assistantId, d.commandId])).toEqual([
    ["core", "transfer"],
  ]);
});

it("ZB-28 只有核心派工：小 bot 的新建和续办在提交前被拒绝，停用后按普通会话执行", async () => {
  const { service, control, state } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  const path = join(root, "worker"),
    worker = addWorker(path);
  const observed = observeZbotCommands(
    { control, bind: vi.fn(), bindClient: vi.fn() } as unknown as AppControlService,
    () => service,
    () => {},
  ).control;
  const fromWorker = sessionCaller(worker.sessionId, path);
  const createCalls = control.createSession.mock.calls.length;

  await expect(
    observed.sendToSession(fromWorker, {
      session: ref("sess_project"),
      prompt: "改代码",
      requestId: "w-send",
    } as never),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    observed.createSession(fromWorker, {
      project: "/work/project",
      prompt: "新任务",
      requestId: "w-create",
    } as never),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(control.sendToSession).not.toHaveBeenCalled();
  expect(control.createSession).toHaveBeenCalledTimes(createCalls);

  // 同一会话 ID 但不在小 bot 工作区，不按名册拦截。
  await observed.sendToSession(sessionCaller(worker.sessionId, "/other"), {
    session: ref("sess_project"),
    prompt: "普通会话",
    requestId: "other",
  } as never);
  await observed.sendToSession(sessionCaller("core-r1", core.workspacePath), {
    session: worker,
    prompt: "整理",
    requestId: "transfer",
  } as never);
  expect(control.sendToSession).toHaveBeenCalledTimes(2);
  expect(store.openDelegations().map((d) => d.assistantId)).toEqual(["core"]);

  state.enabled = false;
  await observed.sendToSession(fromWorker, {
    session: ref("sess_project"),
    prompt: "停用后",
    requestId: "w-disabled",
  } as never);
  expect(control.sendToSession).toHaveBeenCalledTimes(3);
});

it("ZB-28 小 bot 只能操作自己的会话：分叉、中断、改名、归档、置顶其他会话在提交前被拒绝", async () => {
  const { service, control } = harness();
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "r1" });
  const path = join(root, "worker"),
    worker = addWorker(path);
  const writes = {
    forkSession: vi.fn(async () => ({})),
    interruptSession: vi.fn(async () => ({})),
    renameSession: vi.fn(async () => ({})),
    setSessionArchived: vi.fn(async () => ({})),
    setSessionPinned: vi.fn(async () => ({})),
  };
  const observed = observeZbotCommands(
    { control: { ...control, ...writes }, bind: vi.fn(), bindClient: vi.fn() } as never,
    () => service,
    () => {},
  ).control;
  const fromWorker = sessionCaller(worker.sessionId, path);
  const other = { session: ref("sess_project"), requestId: "w" };
  for (const run of [
    () => observed.forkSession(fromWorker, other as never),
    () => observed.interruptSession(fromWorker, other as never),
    () => observed.renameSession(fromWorker, { ...other, title: "改名" } as never),
    () => observed.setSessionArchived(fromWorker, { ...other, archived: true } as never),
    () =>
      observed.setSessionPinned(fromWorker, { sessionId: "sess_project", pinned: true } as never),
  ])
    await expect(run()).rejects.toMatchObject({ code: "forbidden" });
  for (const mock of Object.values(writes)) expect(mock).not.toHaveBeenCalled();

  // 操作自己的会话照常执行；核心助理不受限。
  await observed.renameSession(fromWorker, {
    session: worker,
    title: "整理",
    requestId: "own",
  } as never);
  await observed.setSessionPinned(sessionCaller("core-r1", core.workspacePath), {
    ...other,
    pinned: true,
  } as never);
  expect(writes.renameSession).toHaveBeenCalledTimes(1);
  expect(writes.setSessionPinned).toHaveBeenCalledTimes(1);
});

it("小 bot 经 saveSoul 改名后，名册 name 与 profile.name 同步更新", async () => {
  const { service } = harness();
  await service.openCore();
  const assistantId = "companion-0123456789abcdef0123456789abcdef";
  const workerPath = join(root, assistantId);
  const worker = ref("sess_companion_rename", workerPath);
  store.companions.reserve(
    assistantId,
    {
      requestId: "companion-rename",
      name: "资料",
      role: "整理",
      directories: [],
      chat: { mode: "inherit-core" },
    },
    workerPath,
    HOST,
    "test-rename",
    1,
  );
  store.companions.activate(
    assistantId,
    { sourceServerId: HOST, workspacePath: workerPath, sessionId: worker.sessionId },
    1,
  );
  await mkdir(workerPath, { recursive: true });
  await writeFile(join(workerPath, "SOUL.md"), "# 资料\n\n整理资料\n");

  const before = await service.getSoul(assistantId);
  expect(before.name).toBe("资料");

  const saved = await service.saveSoul({
    assistantId,
    name: "新名字",
    content: "# 新名字\n\n整理资料\n",
    revision: before.revision,
  });
  expect(saved).toMatchObject({ status: "saved", soul: { name: "新名字" } });
  expect(store.getAssistant(assistantId)?.name).toBe("新名字");
  expect(store.getAssistant(assistantId)?.profile.name).toBe("新名字");
  expect(store.listAssistants().find((a) => a.id === assistantId)?.name).toBe("新名字");
  expect((await service.getSoul(assistantId)).name).toBe("新名字");
});

it("ZB-05 委托在就地处理解除待处理后，getOverview 立即刷新列表并唤醒休眠中的后台跟进", async () => {
  // 使用长 pollMs，确保不依赖定时轮询就能验证立即刷新与唤醒 sleep。
  const { service, waitResults } = harness({ pollMs: 60_000 });
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "inline-settle" });
  const fromCore = sessionCaller("core-inline-settle", core.workspacePath);
  waitResults.push(
    [snapshot("t-inline", "c-inline", "needs_attention", { kind: "approval", message: "确认？" })],
    [{ ...snapshot("t-inline", "c-inline", "running"), revision: 2 }],
    [{ ...snapshot("t-inline", "c-inline", "completed"), revision: 3 }],
  );
  await service.recordCommand({
    context: fromCore,
    kind: "send",
    prompt: "修复测试",
    result: {
      requestId: "r-inline",
      session: ref("t-inline"),
      operation: { session: ref("t-inline"), sessionId: "t-inline", commandId: "c-inline" },
      admission: "accepted",
      delivery: "start_now",
    },
  });
  await vi.waitFor(() => expect(store.openDelegations()[0]?.status).toBe("needs_attention"));

  // 就地处理后触发 getOverview：立即复核快照并将条目移出 attention，同时唤醒后台跟进观察到完成。
  const overview = await service.getOverview();
  expect(overview.attention.some((item) => item.session.sessionId === "t-inline")).toBe(false);
  expect(overview.delegations.find((entry) => entry.commandId === "c-inline")?.status).toBe(
    "running",
  );
  await vi.waitFor(() => expect(store.openDelegations()).toHaveLength(0));
  expect(store.recentSettled(10)[0]).toMatchObject({
    commandId: "c-inline",
    status: "completed",
    preview: "交付：已修复",
  });
});

it("ZB-19 结果回流遇到目标会话已删（forbidden）时退还当日额度并终止批次，不再 60 秒重试", async () => {
  let clock = new Date(2026, 5, 1, 12).getTime();
  const h = harness({ now: () => clock });
  await h.service.startCore({ prompt: "工作助理", requestId: "dead-letter" });
  await h.service.updateAutomaticSettings({ dailyLimit: 1 });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: { workspacePath: "/project", sessionId: "task", sourceServerId: HOST },
    commandId: "cmd-dead",
    kind: "send",
    title: "已删目标会话测试",
    createdAt: clock - 65_000,
  });
  store.updateDelegation(
    id,
    { status: "completed", settledAt: clock - 61_000, preview: "已完成" },
    clock - 61_000,
  );
  h.control.sendToSession.mockRejectedValueOnce(
    new SessionControlError("forbidden", "Session not found"),
  );

  await h.service.resume();
  await vi.waitFor(() => expect(h.control.sendToSession).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(store.automatic.nextDue()).toBeUndefined());
  expect((await h.service.getAutomaticUsage()).used).toBe(0);

  // 推进时间并再次唤醒，确认该死信批次已被终止且不会再次发送。
  clock += 120_000;
  await h.service.resume();
  expect(h.control.sendToSession).toHaveBeenCalledTimes(1);
});

it("ZB-10 读取总览期间 Host 关闭，以 cancelled 结束在途调用", async () => {
  const h = harness();
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: ref("closing"),
    commandId: "closing",
    kind: "send",
    title: "close",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "needs_attention" });
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  h.control.waitSessions.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    return { status: "completed", operations: [] };
  });
  const cancelled = expect(h.service.getOverview()).rejects.toMatchObject({ code: "cancelled" });
  await entered.promise;
  h.service.dispose();
  store.close();
  // Host 关闭连接后才返回快照，原请求仍持有已关闭的那条连接。
  store = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  finish.resolve();
  await cancelled;
});

it("ZB-10 停用立即取消长轮询，忽略停用前发起、停用后才返回的完成回执", async () => {
  const h = harness({ pollMs: 60_000 });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: ref("paused"),
    commandId: "job",
    kind: "send",
    title: "pause",
    createdAt: 1,
  });
  const entered = Promise.withResolvers<AbortSignal>(),
    release = Promise.withResolvers<void>();
  h.control.waitSessions.mockImplementation(async (ctx, q) => {
    if (!q.timeoutMs)
      return { status: "completed", operations: [snapshot("paused", "job", "running")] };
    entered.resolve(ctx.signal!);
    await release.promise;
    return {
      status: "completed",
      operations: [{ ...snapshot("paused", "job", "completed"), revision: 2 }],
    };
  });
  try {
    await h.service.resume();
    const signal = await entered.promise;
    expect((await h.service.setEnabled(false)).enabled).toBe(false);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect(store.getDelegation(id)?.status).toBe("running");
  } finally {
    release.resolve();
  }
});

it("停用后重开时，不补写旧请求等待存储期间收到的委托", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<ZbotStore>();
  const openStore = vi.fn(async () => store);
  const { service } = harness({ openStore });
  const core = await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "session" });
  openStore.mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  const target = ref("delayed");
  const record = service.recordCommand({
    context: sessionCaller("core-session", core.workspacePath),
    kind: "send",
    prompt: "处理旧委托",
    result: {
      requestId: "delayed",
      session: target,
      operation: { session: target, sessionId: target.sessionId, commandId: "old" },
      admission: "accepted",
      delivery: "start_now",
    },
  });
  try {
    await entered.promise;
    await service.setEnabled(false);
    await service.setEnabled(true);
  } finally {
    gate.resolve(store);
    await record;
  }
  expect(store.openDelegations()).toHaveLength(0);
});

it("ZB-05 慢快照在前台预算到期时返回已有委托，并在后台完成后通知刷新", async () => {
  const h = harness();
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: ref("slow"),
    commandId: "job",
    kind: "send",
    title: "slow",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "needs_attention" });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  h.control.waitSessions.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return { status: "completed", operations: [snapshot("slow", "job", "completed")] };
  });
  const changed = vi.fn(),
    sub = h.service.onDidChange(changed);
  vi.useFakeTimers();
  let returned: string | undefined;
  const request = h.service.getOverview().then((v) => {
    returned = v.delegations[0]?.status;
  });
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(301);
    expect(returned).toBe("needs_attention");
    release.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getDelegation(id)?.status).toBe("completed");
    expect(changed).toHaveBeenCalled();
  } finally {
    release.resolve();
    await request;
    sub.dispose();
    vi.useRealTimers();
  }
});

it("ZB-05 总览探测在途期间完成审批并刷新，排入下一轮复核且同时移除委托与普通会话待处理", async () => {
  const h = harness({ pollMs: 60_000 });
  const { id } = store.insertDelegation({
    assistantId: "core",
    target: ref("delegated"),
    commandId: "cmd-del",
    kind: "send",
    title: "委托审批",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "needs_attention", attention: { kind: "approval" } });

  let delegatedStatus: "needs_attention" | "running" = "needs_attention";
  let delegatedRevision = 1;
  let localStatus: "needs_attention" | "idle" = "needs_attention";
  const inAttentionItems = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();

  h.control.waitSessions.mockImplementation(async () => ({
    status: "completed",
    operations: [
      {
        ...snapshot("delegated", "cmd-del", delegatedStatus),
        revision: delegatedRevision,
      },
    ],
  }));
  h.control.listSessions.mockImplementation(async () => ({
    sessions: [
      {
        session: ref("other"),
        title: "普通会话审批",
        status: "unknown" as const,
        availableActions: [],
      },
      {
        session: ref("slow-peer"),
        title: "慢工作区会话",
        status: "unknown" as const,
        availableActions: [],
      },
    ],
    searchScope: { scopes: [], unavailableSources: [] },
  }));
  h.control.readSession.mockImplementation(
    async (_ctx: unknown, input?: { session?: AppSessionRef }) => {
      if (input?.session?.sessionId === "other") {
        return { view: "summary" as const, summary: { status: localStatus } };
      }
      inAttentionItems.resolve();
      await releaseFirstRead.promise;
      return { view: "summary" as const, summary: { status: "idle" as const } };
    },
  );

  try {
    await h.service.resume();
    await new Promise((resolve) => setImmediate(resolve));

    const firstOverview = h.service.getOverview();
    await inAttentionItems.promise;

    delegatedStatus = "running";
    delegatedRevision = 2;
    localStatus = "idle";
    const postApprovalOverview = h.service.getOverview();

    releaseFirstRead.resolve();
    const [, latest] = await Promise.all([firstOverview, postApprovalOverview]);
    expect(latest.attention).toEqual([]);
    expect(store.getDelegation(id)?.status).toBe("running");
  } finally {
    releaseFirstRead.resolve();
  }
});

it("ZB-01 冷启动或停用重开读取开关与存储超过 300ms 预算时，仍返回真实启用状态与已有核心会话", async () => {
  const h = harness();
  await h.service.startCore({ prompt: "初始化核心会话", requestId: "cold-core" });

  let pluginGate: Promise<void> | undefined;
  let storeGate: Promise<void> | undefined;
  const storeEntered = Promise.withResolvers<void>();
  const liveGate = Promise.withResolvers<void>();
  const cold = harness({
    beforePluginRead: async () => {
      await pluginGate;
    },
    openStore: async () => {
      if (storeGate) storeEntered.resolve();
      await storeGate;
      return store;
    },
  });
  cold.control.readSession.mockImplementation(async () => {
    await liveGate.promise;
    return { view: "summary" as const, summary: { status: "idle" as const } };
  });

  vi.useFakeTimers();
  try {
    // 1. 冷启动尚未缓存开关与存储：plugin 读取超过 300ms 时不提前返回 enabled=false；跨会话探测超时时已有核心会话完整返回。
    const unblockPlugin = Promise.withResolvers<void>();
    pluginGate = unblockPlugin.promise;
    let settledCold: Awaited<ReturnType<typeof cold.service.getOverview>> | undefined;
    const coldCall = cold.service.getOverview().then((value) => {
      settledCold = value;
      return value;
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(settledCold).toBeUndefined();
    pluginGate = undefined;
    unblockPlugin.resolve();
    await vi.advanceTimersByTimeAsync(301);
    const coldResult = await coldCall;
    expect(coldResult.enabled).toBe(true);
    expect(coldResult.core?.session?.sessionId).toBe("core-cold-core");

    // 2. 停用后重开，存储打开超过 300ms 时不回退为 core=null。
    expect((await cold.service.setEnabled(false)).enabled).toBe(false);
    const unblockStore = Promise.withResolvers<void>();
    storeGate = unblockStore.promise;
    let enabledSettled = false;
    const enableCall = cold.service.setEnabled(true).then((result) => {
      enabledSettled = true;
      return result;
    });
    // 等开关文件写完、确实开始读存储再推进虚拟时间，避免把文件 IO 当成存储等待。
    await storeEntered.promise;
    await vi.advanceTimersByTimeAsync(350);
    expect(enabledSettled).toBe(false);
    storeGate = undefined;
    unblockStore.resolve();
    await vi.advanceTimersByTimeAsync(301);
    const enabledResult = await enableCall;
    expect(enabledResult.enabled).toBe(true);
    expect(enabledResult.core?.session?.sessionId).toBe("core-cold-core");
  } finally {
    liveGate.resolve();
    cold.service.dispose();
    vi.useRealTimers();
  }
});

it("ZB-01 同轮订阅重读与开关返回值共用一次实际读取和一次实时探测", async () => {
  const read = vi.fn(async () => {});
  const h = harness({ enabled: false, beforePluginRead: read });
  await h.service.getOverview();
  read.mockClear();
  const updates: Promise<unknown>[] = [];
  const sub = h.service.onDidChange(() => {
    updates.push(h.service.getOverview(), h.service.getOverview());
  });
  try {
    expect((await h.service.setEnabled(true)).enabled).toBe(true);
    await Promise.all(updates);
    expect(read).toHaveBeenCalledTimes(1);
    expect(h.control.listSessions).toHaveBeenCalledTimes(1);
  } finally {
    sub.dispose();
  }
});

it.each(["创建", "返工", "资料", "模型"] as const)(
  "ZB-10 等待存储期间停用再开启，旧的%s操作不跨代提交",
  async (kind) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let block = false;
    const h = harness({
      openStore: async () => {
        if (block) {
          block = false;
          entered.resolve();
          await release.promise;
        }
        return store;
      },
    });
    const soul = await h.service.getSoul("core");
    const settings = await h.service.getModelSettings("core");
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: ref("session"),
      commandId: "cmd",
      title: "任务",
      kind: "send",
      createdAt: 1,
    });
    block = true;
    const op =
      kind === "创建"
        ? h.service.startCore({ prompt: "开始", requestId: "new" })
        : kind === "返工"
          ? h.service.requestRevision({ delegationId: id, text: "继续", requestId: "retry" })
          : kind === "资料"
            ? h.service.saveSoul({
                assistantId: "core",
                revision: soul.revision,
                content: "旧资料",
              })
            : h.service.saveModelSettings({
                assistantId: "core",
                settings: {
                  ...settings,
                  chat: { mode: "custom", selection: select("deep", "max") },
                },
              });
    await entered.promise;
    try {
      await h.service.setEnabled(false);
      await h.service.setEnabled(true);
    } finally {
      release.resolve();
    }
    await expect(op).rejects.toMatchObject({ code: "cancelled" });
    expect(h.control.createSession).not.toHaveBeenCalled();
    expect(h.control.sendToSession).not.toHaveBeenCalled();
    expect(await h.service.getSoul("core")).toEqual(soul);
    expect(await h.service.getModelSettings("core")).toEqual(settings);
  },
);

it("ZB-06 两个窗口保存同一修订时，只有一个写入，另一个收到当前内容", async () => {
  const first = harness();
  const second = harness();
  try {
    const before = await first.service.getSoul("core");
    await second.service.getSoul("core");
    const results = await Promise.all(
      [first, second].map((h, index) =>
        h.service.saveSoul({
          assistantId: "core",
          revision: before.revision,
          content: "窗口" + index,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["conflict", "saved"]);
    expect(results[0]!.soul).toEqual(results[1]!.soul);
  } finally {
    first.service.dispose();
  }
});

it("ZB-28 开关读取失败、正在移除时仍限制小 bot，普通会话和移除完成的会话不受影响", async () => {
  const read = vi.fn(async () => ({ enabled: true }));
  const h = harness({ readPlugin: read });
  const path = join(root, "worker");
  const worker = addWorker(path);
  const caller = sessionCaller(worker.sessionId, path);
  read.mockRejectedValueOnce(new Error("plugin offline"));
  await h.service.admitCommand(sessionCaller("ordinary", path));
  await h.service.admitCommand(caller, worker);
  expect(read).not.toHaveBeenCalled();
  await expect(h.service.admitCommand(caller)).rejects.toMatchObject({ code: "forbidden" });
  store.companions.retiring("worker", false, 2);
  await expect(h.service.admitCommand(caller)).rejects.toMatchObject({ code: "forbidden" });
  store.companions.removed("worker", 3);
  await h.service.admitCommand(caller);
});

it("ZB-05 跨过纯远端首页读取本机待办，同一来源和会话的多条委托只显示一次", async () => {
  const h = harness();
  for (const commandId of ["a", "b"]) {
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: ref("same"),
      commandId,
      title: commandId,
      kind: "send",
      createdAt: 1,
    });
    store.updateDelegation(id, { status: "needs_attention" });
  }
  const page = await h.control.listSessions();
  h.control.listSessions.mockClear();
  h.control.listSessions.mockResolvedValueOnce({
    ...page,
    sessions: page.sessions.map((row) => ({
      ...row,
      session: { ...row.session, sourceServerId: "remote" },
    })),
    nextCursor: "second",
  } as typeof page);
  const result = await h.service.getOverview();
  expect(result.delegations).toHaveLength(2);
  expect(result.attention.map((entry) => entry.session.sessionId)).toEqual(["same", "other"]);
  expect(h.control.listSessions).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ cursor: "second" }),
  );
});

it("ZB-10 Host 打开失败可重试，销毁期间才打开的库只关闭一次", async () => {
  const pending = Promise.withResolvers<ZbotStore>();
  const opened = { close: vi.fn() };
  const opening = vi
    .spyOn(ZbotStore, "open")
    .mockRejectedValueOnce(new Error("busy"))
    .mockReturnValueOnce(pending.promise);
  const host = createHostZbot({
    agent: {},
    projects: {},
    credentials: {},
    models: { onDidChange: () => ({ dispose: vi.fn() }) },
  } as never);
  try {
    await expect(host.service.resume()).rejects.toThrow("busy");
    const reading = host.service.resume();
    expect(opening).toHaveBeenCalledTimes(2);
    host.dispose();
    pending.resolve(opened as unknown as ZbotStore);
    await expect(reading).rejects.toThrow("closed");
    expect(opened.close).toHaveBeenCalledTimes(1);
    await host.service.resume();
    expect(opening).toHaveBeenCalledTimes(2);
  } finally {
    opening.mockRestore();
    host.dispose();
  }
});

it("ZB-01 开关读取失败不伪装成用户关闭，后续复核能恢复", async () => {
  const read = vi.fn(async () => ({ enabled: true }));
  const h = harness({ readPlugin: read });
  await h.service.getOverview();
  const changed = vi.fn();
  const subscription = h.service.onDidChange(changed);
  try {
    read.mockRejectedValueOnce(new Error("offline"));
    await expect(h.service.getOverview()).rejects.toMatchObject({ code: "unavailable" });
    expect(changed).not.toHaveBeenCalled();
    expect((await h.service.getOverview()).enabled).toBe(true);
  } finally {
    subscription.dispose();
  }
});

it("OZ-F015 冷启动先转换资料，单个损坏的小 bot 不阻塞其他助理和恢复", async () => {
  setDataBaseDir(root);
  const host = createHostZbot({
    agent: {},
    projects: {},
    credentials: {},
    models: { onDidChange: () => ({ dispose: vi.fn() }) },
  } as never);
  try {
    const old = await ZbotStore.open(join(getAppConfigDir(), "zbot.sqlite"), join(root, "backup"));
    const paths: string[] = [];
    try {
      for (const token of ["a", "b"]) {
        const id = "companion-" + token.repeat(32);
        const path = join(getZCodeDataRootDir(), "zbot", "assistants", id);
        paths.push(path);
        await mkdir(join(path, ".zbot"), { recursive: true });
        await writeFile(
          join(path, ".zbot", "profile.md"),
          token === "a" ? Buffer.from([0xff]) : "旧资料",
        );
        old.companions.reserve(
          id,
          {
            requestId: token,
            name: token,
            role: "岗位",
            directories: [],
            chat: { mode: "inherit-core" },
          },
          path,
          HOST,
          token,
          1,
        );
        old.companions.activate(
          id,
          { sourceServerId: HOST, workspacePath: path, sessionId: "sess_" + token },
          1,
        );
      }
    } finally {
      old.close();
    }
    const resumed = Promise.withResolvers<string>();
    vi.spyOn(host.service, "resume").mockImplementation(async () => {
      await readFile(join(paths[1]!, "SOUL.md"), "utf8").then(resumed.resolve, resumed.reject);
    });
    host.attach({ sourceServerId: HOST } as AppControlServiceHandle);
    expect(await resumed.promise).toBe("旧资料");
    await expect(readFile(join(paths[0]!, "SOUL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    host.dispose();
    setDataBaseDir(null);
  }
});

it("ZB-37 最近文件按名册和工作区隔离，只列已有文档与完成委托指向的项目文件", async () => {
  const h = harness();
  expect((await h.service.listDeliveryFiles()).files).toEqual([]);
  expect(h.projects.ensure).not.toHaveBeenCalled();
  const started = await h.service.startCore({ prompt: "周报", requestId: "begin" });
  const core = started.session!.workspacePath;
  const docs = join(core, "交付");
  const project = join(root, "项目");
  await mkdir(docs);
  await mkdir(project);
  await mkdir(join(core, ".private"));
  await writeFile(join(core, "AGENTS.md"), "instructions");
  await writeFile(join(core, "MEMORY.md"), "private");
  await writeFile(join(core, ".private", "internal.xlsx"), "hidden");
  await writeFile(join(core, "tool.sh"), "shell");
  await writeFile(join(core, "~$编辑中.docx"), "lock");
  await writeFile(join(root, "outside.docx"), "out");
  await link(join(root, "outside.docx"), join(core, "alias.docx"));
  await writeFile(join(docs, "周报.md"), "report");
  await writeFile(join(project, "周报.md"), "delivered");
  await writeFile(join(project, "未提及的文件.pdf"), "ignored");
  await writeFile(join(project, "草稿.xlsx"), "ignored");
  await writeFile(join(project, "资料.pptx"), "deck");
  await writeFile(join(project, "另一来源.docx"), "ignored");
  await utimes(join(docs, "周报.md"), 100, 100);
  if (process.platform !== "win32") {
    await symlink(project, join(core, "elsewhere"));
    await symlink(join(project, "未提及的文件.pdf"), join(core, "linked.pdf"));
    await symlink(join(root, "outside.docx"), join(project, "escape.docx"));
  }
  const target = { sourceServerId: HOST, workspacePath: project, sessionId: "project" };
  for (const [n, t, status, preview] of [
    [
      1,
      target,
      "completed",
      "[周报](周报.md) [同一个](./周报.md) [交付](资料.pptx) [越界](../outside.docx) [链接](escape.docx) [缺失](missing.pdf)",
    ],
    [2, target, "failed", "[草稿](草稿.xlsx)"],
    [3, { ...target, sourceServerId: "other" }, "completed", "[引用](另一来源.docx)"],
    [
      4,
      {
        ...target,
        workspaceIdentity: buildServerRemoteWorkspaceIdentity({
          serverId: "other",
          workspacePath: project,
        }),
      },
      "completed",
      "[引用](另一来源.docx)",
    ],
  ] as const) {
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: t,
      commandId: "cmd-" + n,
      kind: "send",
      title: "整理材料",
      createdAt: n,
    });
    store.updateDelegation(id, { status, preview, settledAt: 10 + n }, 10 + n);
  }
  const { files } = await h.service.listDeliveryFiles();
  expect(files.map((x) => x.path).sort()).toEqual(
    [join(docs, "周报.md"), join(project, "周报.md"), join(project, "资料.pptx")].sort(),
  );
  expect(files.at(-1)).toMatchObject({
    source: "assistant",
    title: "Zbot",
    session: started.session,
    relativePath: "交付/周报.md",
  });
  expect(files[0]).toMatchObject({ source: "delegation", title: "整理材料", session: target });
  await rm(join(docs, "周报.md"));
  expect((await h.service.listDeliveryFiles()).files).toHaveLength(2);
  await h.service.setEnabled(false);
  await expect(h.service.listDeliveryFiles()).rejects.toMatchObject({ code: "unavailable" });
});

it("ZB-37 按小 Bot 专属目录归属交付，不能从名册中的任意目录枚举文件", async () => {
  const h = harness();
  const id = "companion-" + "a".repeat(32);
  const path = join(root, id);
  await mkdir(path);
  await writeFile(join(path, "演示.pptx"), "sample");
  const data = {
    requestId: "unit",
    name: "资料助理",
    role: "整理",
    directories: [],
    chat: { mode: "inherit-core" as const },
  };
  store.companions.reserve(id, data, path, HOST, "test", 1);
  store.companions.activate(
    id,
    { sourceServerId: HOST, workspacePath: path, sessionId: "worker" },
    1,
  );
  const other = join(root, "untrusted");
  await mkdir(other);
  await writeFile(join(other, "private.md"), "hidden");
  addWorker(other);
  const { files } = await h.service.listDeliveryFiles();
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({
    source: "assistant",
    title: "资料助理",
    path: join(path, "演示.pptx"),
  });
});

it("ZB-37 按修改时间取最近 24 份，目录达到扫描上限时返回部分结果提示", async () => {
  const h = harness();
  const { session } = await h.service.startCore({ prompt: "整理交付", requestId: "begin" });
  const root = session!.workspacePath;
  for (let i = 0; i < 30; i++) {
    const file = join(root, "文档" + i + ".md");
    await writeFile(file, "report");
    await utimes(file, 100 + i, 100 + i);
  }
  const result = await h.service.listDeliveryFiles();
  expect(result.partial).toBe(false);
  expect(result.files.map((f) => f.relativePath)).toEqual(
    Array.from({ length: 24 }, (_, i) => "文档" + (29 - i) + ".md"),
  );
  for (let i = 0; i < 25; i++) await mkdir(join(root, "目录" + i));
  expect((await h.service.listDeliveryFiles()).partial).toBe(true);
});

it("ZB-28 小 bot 自身会话可以接收消息，但不产生自指委托和结果回流", async () => {
  const { service, control } = harness();
  await service.openCore();
  const path = join(root, "worker");
  const worker = addWorker(path);
  const observed = observeZbotCommands(
    { control, bind: vi.fn(), bindClient: vi.fn() } as unknown as AppControlService,
    () => service,
    (error) => {
      throw error;
    },
  ).control;
  const reply = await observed.sendToSession(sessionCaller(worker.sessionId, path), {
    session: worker,
    prompt: "整理",
    requestId: "own",
  } as never);
  expect(reply.admission).toBe("accepted");
  expect(store.openDelegations()).toEqual([]);
});

it("请教恢复只写回已确认的命令答复，目标离线后仍可读取", async () => {
  const { service, source, control } = discussionHarness();
  const session = ref("other");
  store.discussions.claim(
    JSON.stringify([HOST, source.workspacePath, source.sessionId]),
    "fingerprint",
    {
      requestId: "saved",
      question: "问题",
      createdAt: 1,
      replies: [
        {
          kind: "session",
          name: "会话",
          session: { ...session, sourceServerId: HOST },
          commandId: "answer",
          status: "sent",
        },
      ],
    },
  );
  const first = await service.getDiscussions(source);
  expect(first?.[0]?.replies[0]).toMatchObject({ status: "completed", answer: "交付：已修复" });
  // 另一窗口先前读取的在途状态不能撤销已经保存的终态。
  store.discussions.saveReply("saved", 0, {
    ...first![0]!.replies[0]!,
    status: "unknown",
    answer: undefined,
  });
  control.waitSessions.mockRejectedValue(new Error("offline"));
  expect(await service.getDiscussions(source)).toEqual(first);
  expect(control.waitSessions).toHaveBeenCalledTimes(1);
});

// OZ-F015：发起方等回执期间，另一窗口先恢复同一命令。两个 Host 共用文件，各自打开 SQLite。
it.each(["完整答复", "执行失败", "其他命令"] as const)(
  "ZB-29 跨窗口恢复后仅由原请求核对并汇总（%s）",
  async (result) => {
    const first = discussionHarness();
    const other = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
    const peer = harness({ openStore: async () => other });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    first.control.waitSessions.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error("original window offline");
    });
    try {
      const { input, source } = first;
      await first.service.startDiscussion({
        ...input,
        targets: [input.targets[2]!, input.targets[0]!],
      });
      await entered.promise;
      peer.waitResults.push([
        snapshot(
          "other",
          result === "其他命令" ? "other-command" : "cmd-revision",
          result === "执行失败" ? "failed" : "completed",
        ),
      ]);
      const recovered = await peer.service.getDiscussions(source);
      expect(recovered?.[0]?.replies[0]?.status).toBe(
        result === "完整答复" ? "completed" : result === "执行失败" ? "failed" : "unknown",
      );
      expect(peer.control.sendToSession).not.toHaveBeenCalled();
      expect(peer.control.createSession).not.toHaveBeenCalled();
      expect(first.control.createSession).not.toHaveBeenCalled();
      release.resolve();
      const requests = () =>
        other.discussions.history(JSON.stringify([HOST, source.workspacePath, source.sessionId]));
      await vi.waitFor(() =>
        expect(["completed", "skipped"]).toContain(requests()[0]?.replies[1]?.status),
      );
      expect(requests()[0]?.replies[1]?.status).toBe(
        result === "完整答复" ? "completed" : "skipped",
      );
      expect(first.control.sendToSession).toHaveBeenCalledTimes(1);
      expect(first.control.createSession).toHaveBeenCalledTimes(result === "完整答复" ? 1 : 0);
      if (result === "完整答复")
        expect(first.control.createSession.mock.calls[0]?.[1]).toMatchObject({
          textOnly: true,
          prompt: expect.stringContaining("交付：已修复"),
        });
    } finally {
      release.resolve();
      first.service.dispose();
      peer.service.dispose();
      other.close();
    }
  },
);

it("ZB-30 历史查询迟到时返回另一窗口已确认的同命令结果", async () => {
  const { service, source, control } = discussionHarness();
  const origin = JSON.stringify([HOST, source.workspacePath, source.sessionId]);
  const reply = {
    kind: "session" as const,
    name: "会话",
    session: { ...ref("other"), sourceServerId: HOST },
    commandId: "answer",
    status: "sent" as const,
  };
  store.discussions.claim(origin, "fingerprint", {
    requestId: "reading",
    createdAt: 1,
    question: "问题",
    replies: [reply],
  });
  const other = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  try {
    control.waitSessions.mockImplementationOnce(async () => {
      other.discussions.saveReply("reading", 0, {
        ...reply,
        status: "completed",
        answer: "另一窗口已确认",
      });
      throw new Error("late query unavailable");
    });
    expect((await service.getDiscussions(source))?.[0]?.replies[0]).toMatchObject({
      status: "completed",
      answer: "另一窗口已确认",
    });
    expect(control.createSession).not.toHaveBeenCalled();
    expect(control.sendToSession).not.toHaveBeenCalled();
  } finally {
    other.close();
  }
});

it("停用 Zbot 中止在途请教，重开后可重新核对原命令", async () => {
  const { service, source, input, control } = discussionHarness();
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  control.waitSessions.mockImplementationOnce(async (ctx) => {
    entered.resolve(ctx.signal!);
    await release.promise;
    return { status: "completed", operations: [] };
  });
  await service.startDiscussion({ ...input, targets: [input.targets[2]!] });
  const signal = await entered.promise;
  try {
    await service.setEnabled(false);
    expect(signal.aborted).toBe(true);
    expect(await service.getDiscussions(source)).toBeNull();
    await service.setEnabled(true);
    expect((await service.getDiscussions(source))?.[0]?.replies[0]?.status).toBe("completed");
  } finally {
    release.resolve();
  }
});

it("已删核心会话不会作为请教目标返回，也不创建空会话", async () => {
  const { service, source, control } = discussionHarness();
  await service.openCore();
  await service.startCore({ prompt: "开始", requestId: "first" });
  const read = control.readSession.getMockImplementation()!;
  control.readSession.mockImplementation(async (...args: unknown[]) => {
    if ((args[1] as { session: AppSessionRef }).session.sessionId === "core-first")
      throw new SessionControlError("forbidden", "deleted");
    return Reflect.apply(read, undefined, args);
  });
  const choices = await service.listDiscussionTargets(source, "Zbot");
  expect(choices.find((t) => t.kind === "core")?.session).toBeUndefined();
  expect(control.createSession).toHaveBeenCalledTimes(1);
});
