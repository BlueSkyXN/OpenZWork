import { WebRemoteControlDeviceTransport } from "../src/main/webRemoteControlTransport.js";
import { createNodeWebRemoteControlRelayAuthProvider } from "../src/main/web-remote-relay/index.js";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWebRemoteControlDirectGateway,
  createWebRemoteControlConnectionProvider,
  createScopedWebRemoteControlAuthStorage,
} from "../src/main/web-remote-relay/index.js";
import { DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS, type AppSettings } from "@zcode/shared";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function staticRoot() {
  const root = await mkdtemp(join(tmpdir(), "openzwork-v1-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.html"), "<title>Remote fixture</title>");
  return root;
}
const auth = { deviceSid: "synthetic-device", passHash: "synthetic-pass-hash" };
async function gateway() {
  const controller = new AbortController();
  const root = await staticRoot();
  const server = await createWebRemoteControlDirectGateway({
    listenHost: "127.0.0.1",
    port: 0,
    staticRoot: root,
    signal: controller.signal,
    auth,
  });
  cleanup.push(server.dispose);
  return {
    ...server,
    root,
    controller,
    origin: `http://127.0.0.1:${server.port}`,
    url: `ws://127.0.0.1:${server.port}/ws`,
  };
}
// fetch 会自动解压，验证传输长度和编码协商需要读取实际 HTTP 响应体。
async function readAsset(url: string, acceptEncoding?: string, method = "GET") {
  const headers = acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding };
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { method, headers }, resolve).on("error", reject);
  });
  expect(response.headers["cache-control"]).toBe("no-store");
  return { status: response.statusCode, headers: response.headers, body: await buffer(response) };
}
async function client(url: string) {
  const socket = new WebSocket(`${url}?mid=synthetic-device-mid`);
  const messages: Array<Record<string, unknown>> = [];
  socket.on("message", (raw) => messages.push(JSON.parse(String(raw))));
  cleanup.push(() => socket.terminate());
  await once(socket, "open");
  return {
    socket,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    async next(type: string) {
      await vi.waitFor(() => expect(messages.some((message) => message.type === type)).toBe(true));
      return messages.splice(
        messages.findIndex((message) => message.type === type),
        1,
      )[0]!;
    },
  };
}
async function authenticate(
  peer: Awaited<ReturnType<typeof client>>,
  role: "device" | "terminal",
  proof?: string,
) {
  peer.send({ type: "auth_init", role, device_sid: auth.deviceSid });
  const challenge = await peer.next("auth_challenge");
  peer.send({
    type: "auth_response",
    device_sid: auth.deviceSid,
    proof:
      proof ??
      createHmac("sha256", auth.passHash)
        .update(`${challenge.nonce}|${role}|${auth.deviceSid}`)
        .digest("base64url"),
  });
  return peer.next(proof ? "error" : "auth_ack");
}

describe("direct V1 gateway", () => {
  it("V1-13：压缩大脚本，HEAD 使用相同编码和长度，替换同名文件后返回新内容", async () => {
    const { origin, root } = await gateway();
    await mkdir(join(root, "assets"));
    const path = join(root, "assets", "app.js");
    const url = origin + "/remote/assets/app.js";
    for (const revision of ["一", "二"]) {
      const source = Buffer.from(`const label = "${revision.repeat(4096)}";`);
      await writeFile(path, source);
      const { status, headers, body } = await readAsset(url, "br, GZip;q=0.8");
      expect(status).toBe(200);
      expect(headers["content-encoding"]).toBe("gzip");
      expect(headers["content-type"]).toContain("javascript");
      expect(headers.vary).toBe("Accept-Encoding");
      expect(Number(headers["content-length"])).toBe(body.length);
      expect(body.length).toBeLessThan(source.length);
      expect(gunzipSync(body).equals(source)).toBe(true);
      const head = await readAsset(url, "gzip", "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers["content-encoding"]).toBe("gzip");
      expect(head.headers["content-length"]).toBe(headers["content-length"]);
      expect(head.body.length).toBe(0);
    }
  });
  it("V1-13：样式按显式权重和通配符协商，不支持压缩时回退原文", async () => {
    const { origin, root } = await gateway();
    await mkdir(join(root, "assets"));
    const css = "p { color: red; }\n".repeat(256);
    await writeFile(join(root, "assets", "app.css"), css);
    const url = origin + "/remote/assets/app.css";
    for (const header of [
      undefined,
      "",
      "br",
      "gzip;q=0, *",
      "gzip;q=0.1, identity;q=1",
      "*;q=0, identity;q=0.5",
      "gzip;q=invalid",
    ]) {
      const { status, headers, body } = await readAsset(url, header);
      expect(status).toBe(200);
      expect(headers["content-encoding"]).toBeUndefined();
      expect(headers.vary).toBe("Accept-Encoding");
      expect(Number(headers["content-length"])).toBe(body.length);
      expect(body.toString()).toBe(css);
    }
    const wildcard = await readAsset(url, "br, *;q=0.5");
    expect(gunzipSync(wildcard.body).toString()).toBe(css);
    expect((await readAsset(url, "gzip;q=0, identity;q=0")).status).toBe(406);
    await writeFile(join(root, "assets", "tiny.mjs"), "export {};");
    const gzipOnly = await readAsset(origin + "/remote/assets/tiny.mjs", "gzip, *;q=0");
    expect(gzipOnly.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gzipOnly.body).toString()).toBe("export {};");
  });
  it("V1-13：入口、非目标资源和错误响应不压缩也不缓存", async () => {
    const { origin, root } = await gateway();
    await mkdir(join(root, "assets"));
    const large = Buffer.alloc(4096, "a");
    for (const [name, bytes] of [
      ["index.html", large],
      ["outside.js", large],
      ["assets/icon.png", large],
      ["assets/tiny.js", large.subarray(0, 100)],
      ["assets/no-gain.mjs", randomBytes(4096)],
    ] as const) {
      await writeFile(join(root, name), bytes);
      const route = name === "index.html" ? "?sid=example" : name;
      const { headers, body } = await readAsset(origin + "/remote/" + route, "gzip");
      expect(headers["content-encoding"]).toBeUndefined();
      expect(body.equals(bytes)).toBe(true);
    }
    for (const route of ["/remote/assets/missing.js", "/ws", "/api/server-info"]) {
      expect((await readAsset(origin + route, "gzip")).status).toBe(404);
    }
  });
  it("拒绝无法解析的 Upgrade 地址后仍可提供页面", async () => {
    const server = await gateway();
    const socket = createConnection(server.port, "127.0.0.1");
    cleanup.push(() => socket.destroy());
    await once(socket, "connect");
    const closed = once(socket, "close");
    socket.write(
      `GET http://% HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`,
    );
    await closed;
    expect((await fetch(`${server.origin}/remote/`)).status).toBe(200);
  });
  it("pairs the real desktop transport including its mid query and HMAC provider", async () => {
    const server = await gateway();
    const onStateChange = vi.fn();
    const onPayload = vi.fn();
    const transport = new WebRemoteControlDeviceTransport({
      relayWsUrl: server.url,
      deviceMid: "synthetic-mid",
      auth: { mode: "persisted", ...auth },
      meta: { platform: "test", version: "3.16.1", name: "synthetic" },
      authProvider: createNodeWebRemoteControlRelayAuthProvider(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onRegisteredAuth: vi.fn(),
      onInvalidPersistedAuth: async () => {},
      onStateChange,
      onPayload,
      onError: vi.fn(),
    });
    cleanup.push(() => transport.dispose());
    transport.start();
    await vi.waitFor(() => expect(onStateChange).toHaveBeenCalledWith("waiting_terminal"));
    const terminal = await client(server.url);
    await authenticate(terminal, "terminal");
    await vi.waitFor(() => expect(onStateChange).toHaveBeenCalledWith("paired"));
    terminal.send({
      type: "data",
      payload: { zcode_type: "bootstrap-request", requestId: "synthetic-request" },
    });
    await vi.waitFor(() =>
      expect(onPayload).toHaveBeenCalledWith(
        expect.objectContaining({ zcode_type: "bootstrap-request" }),
      ),
    );
  });
  it("serves only phone assets, pairs both roles and forwards both directions", async () => {
    const server = await gateway();
    expect(await (await fetch(`${server.origin}/remote/`)).text()).toContain("Remote fixture");
    expect((await fetch(`${server.origin}/remote/%2e%2e/secret`)).status).toBe(404);
    expect((await fetch(`${server.origin}/`, { redirect: "manual" })).headers.get("location")).toBe(
      "/remote/",
    );
    const device = await client(server.url);
    expect(await authenticate(device, "device")).toMatchObject({ pair_status: "waiting" });
    const terminal = await client(server.url);
    expect(await authenticate(terminal, "terminal")).toMatchObject({ pair_status: "matched" });
    terminal.send({ type: "data", payload: { request: "synthetic" } });
    expect(await device.next("data")).toMatchObject({ payload: { request: "synthetic" } });
    device.send({ type: "data", payload: { response: "synthetic" } });
    expect(await terminal.next("data")).toMatchObject({ payload: { response: "synthetic" } });
    server.controller.abort();
    await server.dispose();
    await expect(fetch(`${server.origin}/remote/`)).rejects.toThrow();
  });
  it.each(["wrong-proof", "register", "unauthenticated-data", "replayed-proof"])(
    "rejects %s",
    async (scenario) => {
      const server = await gateway();
      const peer = await client(server.url);
      const closed = once(peer.socket, "close");
      if (scenario === "wrong-proof")
        expect(await authenticate(peer, "terminal", "invalid")).toMatchObject({
          code: "AUTH_FAILED",
        });
      else if (scenario === "replayed-proof") {
        await authenticate(peer, "terminal");
        peer.send({ type: "auth_response", device_sid: auth.deviceSid, proof: "unused" });
      } else
        peer.send(
          scenario === "register"
            ? { type: "device_register_init", pass_hash: "new" }
            : { type: "data", payload: "unauthorized" },
        );
      expect((await closed)[0]).toBe(1008);
    },
  );
  it("a replaced terminal cannot forward payloads to the current device", async () => {
    const server = await gateway();
    const device = await client(server.url);
    await authenticate(device, "device");
    const previous = await client(server.url);
    await authenticate(previous, "terminal");
    const closed = once(previous.socket, "close");
    const current = await client(server.url);
    await authenticate(current, "terminal");
    await closed;
    current.send({ type: "data", payload: "current" });
    expect(await device.next("data")).toMatchObject({ payload: "current" });
  });
});

describe("connection configuration and credential ownership", () => {
  function credentials() {
    const values = new Map<string, string>();
    return {
      values,
      service: {
        load: vi.fn(async (key: string) => values.get(key)),
        save: vi.fn(async (key: string, value: string) => {
          values.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          values.delete(key);
        }),
      },
    };
  }
  it("isolates credentials by normalized endpoint and window, without touching legacy", async () => {
    const { service, values } = credentials();
    values.set("web-remote-control:external-relay:pass_hash", "legacy");
    const a = createScopedWebRemoteControlAuthStorage(service, "wss://a.example/ws\nwindow:1");
    await a.save(auth);
    for (const scope of ["wss://b.example/ws\nwindow:1", "wss://a.example/ws\nwindow:2"])
      expect(await createScopedWebRemoteControlAuthStorage(service, scope).load()).toBeUndefined();
    expect(await a.load()).toEqual(auth);
    expect(values.get("web-remote-control:external-relay:pass_hash")).toBe("legacy");
  });
  it("loads env defaults, rejects the retired mode and commits only on success", async () => {
    const { service } = credentials();
    let settings: AppSettings = { recentProjects: [], locale: "zh-CN" };
    const patchSettings = vi.fn(async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    });
    const provider = createWebRemoteControlConnectionProvider({
      credentialService: service,
      loadSettings: async () => settings,
      patchSettings,
      staticRoot: await staticRoot(),
      relayWsEnv: "wss://self.example/ws",
      pageUrlEnv: "https://self.example/remote/",
    });
    expect((await provider.getSettings()).mode).toBe("self-hosted");
    const retired = { ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS, mode: "official" };
    const signal = new AbortController().signal;
    await expect(provider.prepare(1, retired as never, signal)).rejects.toThrow();
    expect(() =>
      provider.updateConnectionProfile({ kind: "upsert", profile: retired as never }),
    ).toThrow();
    const connection = await provider.prepare(1, undefined, signal);
    expect(connection.relayWsUrl).toBe("wss://self.example/ws");
    expect(patchSettings).not.toHaveBeenCalled();
    await connection.commit();
    expect((await provider.getSettings()).mode).toBe("self-hosted");
  });

  it("isolates relay credentials by profile even at the same endpoint and window", async () => {
    const { service } = credentials();
    const provider = createWebRemoteControlConnectionProvider({
      credentialService: service,
      loadSettings: async () => ({ recentProjects: [], locale: "zh-CN" }),
      patchSettings: async () => {},
      staticRoot: await staticRoot(),
    });
    const profile = (profileId: string) => ({
      ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS,
      profileId,
      mode: "self-hosted" as const,
      relay: {
        wsUrl: "wss://same.example/ws",
        pageUrl: "https://same.example/remote/",
      },
    });
    const a = await provider.prepare(1, profile("lan"), new AbortController().signal);
    const b = await provider.prepare(1, profile("relay-b"), new AbortController().signal);
    cleanup.push(a.dispose, b.dispose);
    await a.authStorageProvider.save({ deviceSid: "device-a", passHash: "hash-a" });
    await b.authStorageProvider.save({ deviceSid: "device-b", passHash: "hash-b" });
    expect(await a.authStorageProvider.load()).toEqual({
      deviceSid: "device-a",
      passHash: "hash-a",
    });
    expect(await b.authStorageProvider.load()).toEqual({
      deviceSid: "device-b",
      passHash: "hash-b",
    });
  });

  it("saves and commits an ordered profile list while retaining a legacy mirror", async () => {
    const { service } = credentials();
    let settings: AppSettings = {
      recentProjects: [],
      locale: "zh-CN",
      webRemoteControlConnection: {
        ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS,
        mode: "direct",
      },
    };
    const patchSettings = vi.fn(async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    });
    const provider = createWebRemoteControlConnectionProvider({
      credentialService: service,
      loadSettings: async () => settings,
      patchSettings,
      staticRoot: await staticRoot(),
    });
    const lan = {
      ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS,
      profileId: "lan",
      name: "LAN",
    };
    const relay = {
      ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS,
      profileId: "relay-b",
      name: "Relay B",
      mode: "self-hosted" as const,
      relay: {
        wsUrl: "wss://relay.example/ws",
        pageUrl: "https://relay.example/remote/",
      },
    };
    await (await provider.prepare(1, lan, new AbortController().signal)).commit();
    await (await provider.prepare(1, relay, new AbortController().signal)).commit();
    expect((await provider.getConnectionProfiles()).map((item) => item.profileId)).toEqual([
      "default",
      "lan",
      "relay-b",
    ]);

    const saved = await provider.updateConnectionProfile({ kind: "remove", profileId: "default" });
    expect(saved.map((item) => item.profileId)).toEqual(["lan", "relay-b"]);
    expect(settings.webRemoteControlConnection?.profileId).toBe("lan");
    expect(settings.webRemoteControlConnections?.map((item) => item.profileId)).toEqual([
      "lan",
      "relay-b",
    ]);
  });
  it("keeps direct windows independent and abort closes only its own listener", async () => {
    const { service } = credentials();
    const provider = createWebRemoteControlConnectionProvider({
      credentialService: service,
      loadSettings: async () => ({ recentProjects: [], locale: "zh-CN" }),
      patchSettings: async () => {},
      staticRoot: await staticRoot(),
    });
    const settings = {
      ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS,
      direct: { listenHost: "127.0.0.1", port: 0, publicUrl: "" },
    };
    const controller = new AbortController();
    const a = await provider.prepare(1, settings, controller.signal);
    cleanup.push(a.dispose);
    const b = await provider.prepare(2, settings, new AbortController().signal);
    cleanup.push(b.dispose);
    expect((await a.authStorageProvider.load())?.deviceSid).not.toBe(
      (await b.authStorageProvider.load())?.deviceSid,
    );
    controller.abort();
    await a.dispose();
    await expect(fetch(a.mobileRemoteControlUrl)).rejects.toThrow();
    expect((await fetch(b.mobileRemoteControlUrl)).status).toBe(200);
    expect(service.save).not.toHaveBeenCalled();
  });
});

// 两个窗口读到的旧列表不能再作为全局写入值；真实 prepare/commit 只提交所选档案。
it("不同窗口交错新增、启动和删除只更新指定档案", async () => {
  let settings: AppSettings = { recentProjects: [], locale: "zh-CN" };
  const provider = createWebRemoteControlConnectionProvider({
    credentialService: {
      load: async () => undefined,
      save: async () => {},
      delete: async () => {},
    },
    loadSettings: async () => structuredClone(settings),
    patchSettings: async (patch) => {
      settings = { ...settings, ...patch };
    },
    staticRoot: await staticRoot(),
  });
  const [oldWindowProfile] = await provider.getConnectionProfiles();
  const added = { ...DEFAULT_WEB_REMOTE_CONTROL_CONNECTION_SETTINGS, profileId: "window-a" };
  await provider.updateConnectionProfile({ kind: "upsert", profile: added });
  const prepared = await provider.prepare(
    2,
    {
      ...oldWindowProfile!,
      mode: "self-hosted",
      relay: { wsUrl: "wss://self.example/ws", pageUrl: "https://self.example/remote/" },
    },
    new AbortController().signal,
  );
  await prepared.commit();
  expect((await provider.getConnectionProfiles()).map((p) => p.profileId)).toEqual([
    "default",
    "window-a",
  ]);
  await Promise.all([
    provider.updateConnectionProfile({
      kind: "upsert",
      profile: { ...added, profileId: "window-b" },
    }),
    provider.updateConnectionProfile({ kind: "remove", profileId: "window-a" }),
  ]);
  expect((await provider.getConnectionProfiles()).map((p) => p.profileId)).toEqual([
    "default",
    "window-b",
  ]);
  await provider.updateConnectionProfile({ kind: "remove", profileId: "window-b" });
  await expect(
    provider.updateConnectionProfile({ kind: "remove", profileId: "default" }),
  ).rejects.toThrow();
  expect((await provider.getConnectionProfiles()).map((p) => p.profileId)).toEqual(["default"]);
});
