import { setTimeout as delay } from "node:timers/promises";
import { dataDirectory, resolveDesktopDataRoot } from "@zcode/shared/data-directory";
import { writeFile } from "node:fs/promises";
import { botsStateFileSchema } from "@zcode/shared";
import { runPrivateGateway } from "../../../../../packages/services/src/bots/zbot-private-mirror/gateway-entry.js";
import { acquireFeishuWebSocketLock } from "../../../../../packages/services/src/bots/channelRuntime.js";
import { setDataBaseDir } from "../../../../../packages/services/src/paths.js";
import type { startFeishuBotWebSocket } from "../../../../../packages/services/src/bots/providers/feishuProvider.js";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startLocalChannel } from "../src/local-channel.js";
import { connectAssistant, connectOrWake } from "../src/client.js";
import { readRuntimeAddress } from "../src/local-access.js";
import {
  createDesktopPrivateRelay,
  forwardPrivateEvent,
} from "../../../../../packages/services/src/bots/zbot-private-mirror/relay.js";
import {
  createFeishuConfig,
  createFeishuCallback,
} from "../../../../../packages/desktop/test/e2e/bots/helpers/bots-service-harness.js";
import { createFeishuBotProvider } from "../../../../../packages/services/src/bots/providers/feishuProvider.js";
import { checkZbotPrivateMirror } from "../../../../../packages/services/src/bots/zbot-private-mirror/index.js";
import { acceptMirror, readMirrorRequest } from "../src/private-mirror.js";

it("本机浏览器票据一次使用，来源校验、变更通知和停用回收", async () => {
  const root = await mkdtemp(join(tmpdir(), "zbot-web-"));
  const server = await startLocalChannel(root, root, { invoke: async (method) => method });
  try {
    const client = await connectAssistant(root),
      address = await readRuntimeAddress(root);
    if (process.platform !== "win32")
      expect((await stat(join(root, "local-runtime.json"))).mode & 0o077).toBe(0);
    const link = new URL(await client.webLink());
    const post = (path: string, body: unknown, extra = {}) =>
      fetch(link.origin + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...extra },
        body: JSON.stringify(body),
      });
    const t = { ticket: link.hash.slice(1) };
    expect((await post("/login", t, { origin: "http://localhost:1" })).status).toBe(403);
    const login = await post("/login", t);
    expect(login.status).toBe(200);
    const { token } = await login.json();
    expect((await post("/login", t)).status).toBe(401);
    expect((await post("/ticket", {}, { authorization: "Bearer " + token })).status).toBe(404);
    expect((await post("/action", { method: "snapshot", args: {} })).status).toBe(401);
    expect(
      (
        await post(
          "/action",
          { method: "snapshot", args: {} },
          { authorization: "Bearer " + token },
        )
      ).status,
    ).toBe(200);
    const before = await client.watch(-1),
      waiting = client.watch(before);
    server.changed();
    expect(await waiting).toBeGreaterThan(before);
    expect(address.port).toBe(Number(link.port));
  } finally {
    await server.close();
    await expect(readFile(join(root, "local-runtime.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await rm(root, { recursive: true, force: true });
  }
});
it("冷启动只为已配对的本人，唤起后再次验证；并发到达只启动一次", async () => {
  const temp = await mkdtemp(join(tmpdir(), "zbot-cold-")),
    root = join(temp, "data", "zbot@zcode-plugins-official"),
    workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const config = createFeishuConfig(),
    bot = config.bots[0]!,
    brain = "sess_brain";
  const actor = {
    provider: "feishu" as const,
    chatType: "private" as const,
    botId: bot.id,
    providerUserId: bot.providerUserId!,
  };
  const scope = {
    botId: bot.id,
    workspacePath,
    activeTaskId: brain,
    privateBindingId: "paired",
    updatedAt: 1,
    mode: "task" as const,
  };
  const parser = createFeishuBotProvider({ loadCredential: async () => null });
  const state = botsStateFileSchema.parse({ version: 3, bots: { [bot.id]: scope } });
  const ports = {
    getBot: async () => bot,
    getState: async () => state,
    directory: async () => root,
    parse: (_p: "feishu" | "lark", payload: unknown) => parser.parseCallback(payload),
  };
  const delivered = vi.fn(async () => ({ ok: true, replies: [] }));
  const relay = createDesktopPrivateRelay(ports, delivered);
  const wake = vi.fn(async () => {
    await relay.listen(root);
  });
  try {
    const message = createFeishuCallback(bot.id, "wake");
    await forwardPrivateEvent(ports, bot.id, "feishu", message, wake);
    expect(wake).not.toHaveBeenCalled();
    await checkZbotPrivateMirror(scope, bot, actor, ports.directory, true);
    await acceptMirror(root, brain, (await readMirrorRequest(root, brain))!.nonce);
    const stranger = structuredClone(message);
    stranger.event.sender.sender_id.open_id = "ou_other";
    await forwardPrivateEvent(ports, bot.id, "feishu", stranger, wake);
    expect(wake).not.toHaveBeenCalled();
    const rebinding = createDesktopPrivateRelay(ports, delivered);
    try {
      await forwardPrivateEvent(ports, bot.id, "feishu", message, async () => {
        state.bots[bot.id]!.privateBindingId = "new-binding";
        await rebinding.listen(root);
      });
      expect(delivered).not.toHaveBeenCalled();
    } finally {
      await rebinding.close();
    }
    await Promise.all([
      forwardPrivateEvent(ports, bot.id, "feishu", message, wake),
      forwardPrivateEvent(ports, bot.id, "feishu", message, wake),
    ]);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledTimes(2);
    const privateClient = await connectOrWake(root, "private-channel");
    await expect(privateClient.webLink()).rejects.toThrow();
    bot.providerUserId = "ou_rebound";
    await forwardPrivateEvent(ports, bot.id, "feishu", message, wake);
    expect(delivered).toHaveBeenCalledTimes(2);
  } finally {
    await relay.close();
    await rm(temp, { recursive: true, force: true });
  }
});

it("桌面离线时接手原长连接，投递后让出，再次离线时恢复；停机取消在途唤起并释放锁", async () => {
  const temp = await mkdtemp(join(tmpdir(), "zbot-gateway-"));
  const dataRoot = join(temp, ".openzwork");
  const root = join(dataRoot, "cli/plugins/data", "zbot@zcode-plugins-official"),
    workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(temp);
  const config = createFeishuConfig("lark"),
    bot = config.bots[0]!,
    brain = "sess_gateway";
  const actor = {
    botId: bot.id,
    provider: bot.provider,
    chatType: "private" as const,
    providerUserId: bot.providerUserId!,
  };
  const state = botsStateFileSchema.parse({
    version: 3,
    bots: {
      [bot.id]: {
        botId: bot.id,
        workspacePath,
        activeTaskId: brain,
        mode: "task",
        updatedAt: 1,
        privateBindingId: "binding",
      },
    },
  });
  const socketClosed = vi.fn(),
    delivered = vi.fn(async () => ({ ok: true, replies: [] }));
  const socket = vi.fn(async (_input: Parameters<typeof startFeishuBotWebSocket>[0]) => ({
    close: socketClosed,
  }));
  const controller = new AbortController();
  let desktop: Awaited<ReturnType<typeof startLocalChannel>> | undefined;
  let pending: Promise<void> | undefined;
  const wake = vi.fn(async () => {});
  wake.mockImplementationOnce(async () => {
    desktop = await startLocalChannel(root, "", { invoke: delivered }, "private-channel");
  });
  const ports = {
    repo: { readConfig: async () => config, readState: async () => state },
    credentialService: { load: async () => "fixture" },
    startWebSocket: socket,
    wake,
    waitForRefresh: async (signal: AbortSignal) => {
      await delay(15, undefined, { signal });
    },
  };
  const message = { ...createFeishuCallback(bot.id, "本人消息"), zcodeProvider: bot.provider };
  const directory = async () => root;
  try {
    await expect(
      runPrivateGateway(
        dataRoot,
        bot.id,
        controller.signal,
        () => {},
        async () => true,
        ports,
      ),
    ).rejects.toThrow("/task");
    await checkZbotPrivateMirror(state.bots[bot.id]!, bot, actor, directory, true);
    await acceptMirror(root, brain, (await readMirrorRequest(root, brain))!.nonce);
    let enabled = true;
    pending = runPrivateGateway(
      dataRoot,
      bot.name,
      controller.signal,
      () => {},
      async () => enabled,
      ports,
    );
    await vi.waitFor(() => expect(socket).toHaveBeenCalledTimes(1));
    expect(await acquireFeishuWebSocketLock(bot)).toBeNull();
    await expect(dataDirectory.exclusive(dataRoot, async () => true)).rejects.toThrow();
    const incoming = socket.mock.calls[0]![0].onPayload;
    const stranger = structuredClone(message);
    stranger.event.sender.sender_id.open_id = "ou_other";
    await incoming(stranger);
    expect(wake).not.toHaveBeenCalled();
    await incoming(message);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(socketClosed).toHaveBeenCalledTimes(1));
    const desktopLock = await acquireFeishuWebSocketLock(bot);
    expect(desktopLock).toBeTruthy();
    await desktopLock!.release();
    await desktop!.close();
    desktop = undefined;
    await vi.waitFor(() => expect(socket).toHaveBeenCalledTimes(2));
    enabled = false;
    await socket.mock.calls[1]![0].onPayload(message);
    expect(wake).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(socketClosed).toHaveBeenCalledTimes(2));
    enabled = true;
    await vi.waitFor(() => expect(socket).toHaveBeenCalledTimes(3));
    const interrupted = socket.mock.calls[2]![0].onPayload(message);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2));
    const cancelled = expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await Promise.all([pending, cancelled]);
    expect(socketClosed).toHaveBeenCalledTimes(3);
    expect(await dataDirectory.exclusive(dataRoot, async () => true)).toBe(true);
    const released = await acquireFeishuWebSocketLock(bot);
    expect(released).toBeTruthy();
    await released!.release();
  } finally {
    controller.abort();
    await pending;
    await desktop?.close();
    setDataBaseDir(null);
    await rm(temp, { recursive: true, force: true });
  }
});

it("桌面已提交的新数据根优先于旧环境，待迁移目标尚未接管", async () => {
  const home = await mkdtemp(join(tmpdir(), "zbot-pointer-")),
    target = join(home, "moved");
  try {
    await mkdir(join(home, ".openzwork/v2"), { recursive: true });
    await writeFile(
      join(home, ".openzwork/v2/setting.json"),
      JSON.stringify({
        dataBaseDir: target,
        pendingDataBaseDirMigration: { targetBaseDir: "pending" },
      }),
    );
    expect(await resolveDesktopDataRoot(home, { ZCODE_DATA_BASE_DIR: home })).toBe(
      join(target, ".openzwork"),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
