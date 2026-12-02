import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BotActor, ZCodeStreamEvent } from "@zcode/shared";
import {
  createBotProjectFixture,
  createBotModelSelectionView,
  createBotsServiceHarness,
  createFeishuConfig,
  createFeishuCallback,
  createRecordingFeishuFetch,
  type RecordedRequest,
} from "../../../../../packages/desktop/test/e2e/bots/helpers/bots-service-harness.js";
import { forwardPrivateEvent } from "../../../../../packages/services/src/bots/zbot-private-mirror/relay.js";
import {
  createFeishuBotProvider,
  createFeishuWebSocketEventHandlers,
} from "../../../../../packages/services/src/bots/providers/feishuProvider.js";
import { checkZbotPrivateMirror } from "../../../../../packages/services/src/bots/zbot-private-mirror/identity.js";
import { setTimeout as delay } from "node:timers/promises";
import { acceptMirror, readMirrorRequest } from "../src/private-mirror.js";
import { startLocalChannel } from "../src/local-channel.js";

it("授权晚于 Bot 恢复时重新建立原订阅，慢卡片由桌面异步回复一次", async () => {
  const temp = await mkdtemp(join(tmpdir(), "zbot-recovery-")),
    root = join(temp, "data", "zbot@zcode-plugins-official"),
    workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const config = createFeishuConfig(),
    bot = config.bots[0]!,
    brain = "sess_recovery";
  const scope = {
    botId: bot.id,
    workspacePath,
    workspaceId: "demo",
    projectId: "demo",
    hostId: "local",
    activeTaskId: brain,
    mode: "task" as const,
    privateBindingId: "binding",
    updatedAt: 1,
  };
  const actor = {
    botId: bot.id,
    provider: bot.provider,
    providerUserId: bot.providerUserId!,
    chatType: "private" as const,
  };
  const requests: RecordedRequest[] = [],
    original = globalThis.fetch,
    platform = createRecordingFeishuFetch(requests);
  let granted = false,
    slow = false;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
    String(url).startsWith("http://127.0.0.1:") ? original(url, init) : platform(url, init),
  );
  const h = createBotsServiceHarness({
    config,
    state: { version: 3, bots: { [bot.id]: scope } },
    projectWorkspaces: [{ kind: "local", workspacePath, projectId: "demo" }],
    resolveZbotDataDirectory: async () => {
      if (slow) {
        slow = false;
        await delay(2100);
      }
      return granted ? root : undefined;
    },
    enableDesktopZbotRelay: true,
  });
  try {
    await checkZbotPrivateMirror(scope, bot, actor, async () => root, true);
    await acceptMirror(root, brain, (await readMirrorRequest(root, brain))!.nonce);
    await h.service.saveConfig(structuredClone(config));
    expect(h.subscriptions).toHaveLength(0);
    granted = true;
    await h.service.saveConfig(structuredClone(config));
    expect(h.subscriptions).toHaveLength(1);
    await access(join(root, "private-channel.json"));
    const parser = createFeishuBotProvider({ loadCredential: async () => null });
    const ports = {
      getBot: async () => bot,
      getState: async () => h.readState(),
      directory: async () => root,
      parse: (_: unknown, p: unknown) => parser.parseCallback(p),
    };
    const receipt = Promise.withResolvers<number>();
    const handlers = createFeishuWebSocketEventHandlers({
      bot,
      cardReplyMode: "deferred",
      onPayload: async (payload) => {
        try {
          const result = await forwardPrivateEvent(ports, bot.id, "feishu", payload);
          receipt.resolve(result.replies.length);
          return result.replies[0];
        } catch (error) {
          receipt.reject(error);
          throw error;
        }
      },
    });
    slow = true;
    expect(
      await handlers["card.action.trigger"]({
        event: {
          action: { value: { command: "/status" } },
          operator: { operator_id: { open_id: bot.providerUserId } },
          context: { chat_type: "p2p", open_message_id: "om_review" },
        },
      }),
    ).toEqual({});
    expect(await receipt.promise).toBe(1);
    expect(
      requests.filter((r) => r.method === "POST" && r.url.includes("/im/v1/messages?")),
    ).toHaveLength(1);
  } finally {
    await h.service.disposeAllAndWait();
    vi.unstubAllGlobals();
    await rm(temp, { recursive: true, force: true });
  }
});

it("真实 BotsService 的私聊选择和结果投递核对同一接收人，换绑后丢弃迟到回复", async () => {
  const root = await mkdtemp(join(tmpdir(), "zbot-delivery-"));
  const directory = join(root, "data", "zbot@zcode-plugins-official");
  const workspacePath = join(directory, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const config = createFeishuConfig(),
    bot = config.bots[0]!;
  const taskId = "sess_assistant",
    projectId = "e2e-project-0";
  const projectWorkspaces = [{ kind: "local" as const, workspacePath, projectId }];
  const { projectService } = createBotProjectFixture(projectWorkspaces);
  const { projects } = await projectService.readTree();
  const task = {
    taskId,
    title: "PRIVATE_TASK_TITLE",
    workspacePath,
    projectId,
    hostId: "local",
    provider: "glm",
    createdAt: 1,
    updatedAt: 1,
  };
  const requests: RecordedRequest[] = [];
  const localFetch = globalThis.fetch,
    feishuFetch = createRecordingFeishuFetch(requests);
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
    String(url).startsWith("http://127.0.0.1:") ? localFetch(url, init) : feishuFetch(url, init),
  );
  const view = createBotModelSelectionView();
  const selection = view.preferredSelection!;
  const assistantModel = { providerId: selection.providerId, modelId: "other-assistant-model" };
  const channel = await startLocalChannel(directory, "", {
    invoke: async (method, input) => {
      expect(method).toBe("privateChannelModel");
      expect(input.brainId).toBe(taskId);
      return assistantModel;
    },
  });
  const h = createBotsServiceHarness({
    config,
    modelSelectionService: {
      getView: async (options) => ({
        ...view,
        effectiveSelection: options?.selection ?? selection,
      }),
    },
    projectWorkspaces,
    projectService: {
      ...projectService,
      readTree: async () => ({ projects, tasks: [task] }),
    } as never,
    resolveZbotDataDirectory: async () => directory,
    enableDesktopZbotRelay: true,
    state: {
      version: 3,
      bots: {
        [bot.id]: {
          botId: bot.id,
          mode: "draft",
          workspacePath,
          workspaceId: projectId,
          projectId,
          hostId: "local",
          privateBindingId: "test-binding",
          activeTaskId: null,
        } as never,
      },
    },
  });
  h.zcodeTaskService.listTasks = async () => [task];
  h.zcodeTaskService.getTaskModelSelection = async () => selection;
  const actor: BotActor = {
    botId: bot.id,
    provider: "feishu",
    providerUserId: bot.providerUserId!,
    chatType: "private",
  };
  const inbound = (text: string) => h.service.handleInboundMessage({ botId: bot.id, actor, text });
  try {
    const selectReply = await inbound("/task " + taskId);
    expect(JSON.stringify(selectReply)).toContain("桌面");
    expect(h.subscriptions).toHaveLength(0);
    const pairing = await readMirrorRequest(directory, taskId);
    expect(pairing).toBeTruthy();
    await acceptMirror(directory, taskId, pairing!.nonce);
    await inbound("/task " + taskId);
    expect(h.readState().bots[bot.id]?.activeTaskId).toBe(taskId);
    expect(h.subscriptions).toHaveLength(1);
    const emit = h.subscriptions[0]!.listener;
    const run = async (label: string) => {
      const base = { taskId, traceId: label, inputId: label };
      await emit({
        ...base,
        type: "task_run_started",
        startedAt: Date.now(),
        inputOrigin: "desktop",
      } as ZCodeStreamEvent);
      await emit({ ...base, type: "agent_message_chunk", content: label } as ZCodeStreamEvent);
      await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    };
    await run("ZBOT_REPORT_FOR_OWNER");
    const sends = requests.filter((r) => r.method === "POST" && r.url.includes("/im/v1/messages?"));
    expect(sends).toHaveLength(1);
    expect(sends[0]?.body).toContain(actor.providerUserId);
    expect(sends[0]?.body).toContain("ZBOT_REPORT_FOR_OWNER");
    const parser = createFeishuBotProvider({ loadCredential: async () => null });
    const relayPorts = {
      getBot: async (id: string) => config.bots.find((b) => b.id === id),
      getState: async () => h.readState(),
      directory: async () => directory,
      parse: (_p: "feishu" | "lark", v: unknown) => parser.parseCallback(v),
    };
    const event = createFeishuCallback(bot.id, "ZBOT_RECEIVER_DELEGATE");
    const unexpectedWake = vi.fn(async () => {
      throw new Error("unexpected wake");
    });
    const forwarded = await forwardPrivateEvent(
      relayPorts,
      bot.id,
      "feishu",
      event,
      unexpectedWake,
    );
    expect(forwarded.ok).toBe(true);
    await vi.waitFor(() => expect(h.sendPromptCalls.length).toBe(1));
    expect(h.sendPromptCalls[0]).toMatchObject({
      taskId,
      modelSelection: assistantModel,
      modelSelectionBasis: selection,
    });
    await forwardPrivateEvent(relayPorts, bot.id, "feishu", event, unexpectedWake);
    expect(h.sendPromptCalls.length).toBe(1);
    expect(unexpectedWake).not.toHaveBeenCalled();
    // 模拟发送前持久配置已换绑，但原订阅仍在运行的窗口。
    config.bots[0] = { ...bot, providerUserId: "ou_rebound", enabled: true };
    const count = requests.length;
    await forwardPrivateEvent(relayPorts, bot.id, "feishu", event, unexpectedWake);
    expect(unexpectedWake).not.toHaveBeenCalled();
    await run("ZBOT_PREVIOUS_OWNER_LATE");
    expect(requests).toHaveLength(count);
  } finally {
    await h.service.disposeAllAndWait();
    await channel.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
