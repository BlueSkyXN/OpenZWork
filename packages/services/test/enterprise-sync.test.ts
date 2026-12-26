import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sharedNode from "@zcode/shared/node";
import { NodeProviderRegistryRuntime } from "@zcode/provider-node";
import { exposeWindowHostAttachmentServices } from "../../desktop/src/host/windowHostAttachmentRpcPolicy.js";
import { ServiceCollection } from "../src/collection.js";
import {
  enterpriseCurrentPath,
  enterpriseProviderCredentialKey,
  readEnterpriseResources,
} from "@zcode/shared/enterprise-node";
import { enterpriseResourceKinds, type EnterpriseReport } from "@zcode/shared/enterprise-protocol";
import { IProviderSettingsService } from "../src/model-provider/providerFacadeServices.js";
import { IEnterpriseSyncService } from "../src/enterprise-sync/index.js";
import { createEnterpriseSyncService } from "../src/enterprise-sync/node.js";
import { createBroadcastService } from "../src/broadcast/broadcastService.js";
import { createCredentialService } from "../src/credential/credentialService.js";

const url = "https://org.example/api/manifest.json";
const manifest = {
  schemaVersion: 1,
  id: "org",
  name: "Organization",
  revision: "1",
  syncInterval: 1,
  resources: { prompts: { revision: "1", url: "catalog/prompts.json" } },
};
const prompts = { schemaVersion: 1, items: [{ id: "a", name: "Example", content: "hello" }] };
const json = (value: unknown) => Response.json(value);
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  vi.useRealTimers();
});

async function fixture(fetch: typeof globalThis.fetch) {
  const root = await mkdtemp(join(tmpdir(), "oz-enterprise-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const secrets = new Map<string, string>();
  const credentials = {
    async loadMany(keys: readonly string[]) {
      return Object.fromEntries(keys.map((key) => [key, secrets.get(key) ?? null]));
    },
    async updateMany(changes: Readonly<Record<string, string | null>>) {
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) secrets.delete(key);
        else secrets.set(key, value);
      }
      return true;
    },
  };
  const prepareSkill = vi.fn(async () => {});
  const onApplied = vi.fn(async () => {});
  const start = () => {
    const host = createEnterpriseSyncService({ root, fetch, credentials, prepareSkill, onApplied });
    cleanup.push(host.dispose);
    return host;
  };
  const host = start();
  await host.ready;
  return {
    root,
    start,
    host,
    service: host.service,
    secrets,
    credentials,
    prepareSkill,
    onApplied,
    disk: () => readFile(join(root, "enterprise/current.json"), "utf8"),
  };
}

describe("企业同步服务", () => {
  it("未连接无请求或写入，连接后按分类复用并保留失败的旧版本，撤销不留投影", async () => {
    let revision = "1";
    let fail = false;
    const calls: string[] = [];
    const { service, root, disk, secrets } = await fixture(async (input, init) => {
      const href = String(input);
      calls.push(href);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token");
      expect(init?.redirect).toBe("error");
      if (href === url)
        return json({
          ...manifest,
          revision,
          resources: {
            prompts: { revision, url: "catalog/prompts.json" },
            settings: { revision, url: "settings" },
          },
        });
      if (href.endsWith("/settings"))
        return json({ schemaVersion: 1, items: [{ id: "page", value: revision }] });
      if (fail) throw new Error("contains private URL and test-token");
      return json(prompts);
    });
    expect((await service.getState()).enabled).toBe(false);
    expect(await readdir(root)).toEqual([]);
    expect(calls).toEqual([]);
    const initial = await service.connect({ url, token: "test-token" });
    expect(initial.current?.syncInterval).toBe(60);
    expect(initial).toMatchObject({
      osPlatform: process.platform,
      osArch: process.arch,
      appVersion: expect.any(String),
    });
    expect(initial.current?.resources.prompts?.items).toEqual(prompts.items);
    expect(JSON.stringify(initial) + (await disk())).not.toContain("test-token");
    expect(calls).toContain("https://org.example/api/catalog/prompts.json");
    await service.sync();
    expect(calls).toHaveLength(4);
    revision = "2";
    fail = true;
    const partial = await service.sync();
    expect(partial.categoryErrors.prompts).toBe("enterprise.network");
    expect(partial.current?.resources.prompts?.revision).toBe("1");
    expect(partial.current?.resources.settings?.revision).toBe("2");
    expect(await disk()).not.toContain("test-token");
    fail = false;
    expect((await service.sync()).current?.resources.prompts?.revision).toBe("2");
    await service.disconnect(initial.current!.connectionId);
    expect(secrets.size).toBe(0);
    await expect(disk()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("只读取已发布的分类，拒绝访问时保留模型，权限恢复后同步撤下", async () => {
    const provider = {
      id: "work",
      name: "Work",
      api: { type: "openai-responses", baseUrl: "https://models.example.org/v1" },
      models: [{ id: "chat", name: "Chat" }],
    };
    const calls: string[] = [];
    let revision = "";
    let denied = "";
    const { service, disk } = await fixture(async (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === denied) return new Response(null, { status: 403 });
      if (String(input) === url) {
        const resources = revision
          ? { providers: { revision, url: "./providers?revision=" + revision } }
          : {};
        return json({ ...manifest, revision: revision || "blank", resources });
      }
      return json({ schemaVersion: 1, items: revision === "live" ? [provider] : [] });
    });

    const entry = new URL(url).pathname;
    const category = "/api/providers";
    expect((await service.connect({ url })).current?.resources).toEqual({});
    expect(calls.splice(0)).toEqual([entry]);
    revision = "live";
    expect((await service.sync()).current?.resources.providers?.items).toEqual([provider]);
    expect(calls.splice(0)).toEqual([entry, category]);
    await service.sync();
    expect(calls.splice(0)).toEqual([entry]);

    revision = "withdrawn";
    denied = entry;
    const offline = await service.sync();
    expect(offline.lastError).toBe("enterprise.auth");
    expect(offline.current?.resources.providers?.items).toEqual([provider]);
    denied = category;
    const partial = await service.sync();
    expect(partial.categoryErrors).toEqual({ providers: "enterprise.auth" });
    expect(partial.current?.resources.providers?.revision).toBe("live");
    denied = "";
    const withdrawn = await service.sync();
    expect(withdrawn.categoryErrors).toEqual({});
    expect(withdrawn.current?.resources.providers).toEqual({ revision, items: [] });
    expect(JSON.parse(await disk()).resources.providers.items).toEqual([]);

    revision = "live";
    expect((await service.sync()).current?.resources.providers?.items).toEqual([provider]);
    revision = "";
    expect((await service.sync()).current?.resources).toEqual({});
  });

  it.each(["撤下", "停用", "改址", "匿名"] as const)(
    "模型%s后，即使旧凭据清理失败也不能在同一连接内复用",
    async (change) => {
      const provider = {
        id: "work",
        name: "Work",
        api: { type: "openai-responses", baseUrl: "https://models.example.org/v1" },
        models: [{ id: "chat", name: "Chat" }],
      } as const;
      let revision = "1";
      const { service, root, credentials, secrets, disk, start } = await fixture(async (input) => {
        if (String(input) === url)
          return json({ ...manifest, resources: { providers: { revision, url: "providers" } } });
        const replacements = {
          撤下: [],
          停用: [{ ...provider, enabled: false }],
          改址: [{ ...provider, api: { ...provider.api, baseUrl: "https://new.example.org" } }],
          匿名: [{ ...provider, credentialMode: "none" }],
        };
        return json({
          schemaVersion: 1,
          items: revision === "2" ? replacements[change] : [provider],
        });
      });
      await service.connect({ url });
      const key = async () => {
        const current = (await readEnterpriseResources(root))!;
        return enterpriseProviderCredentialKey(current, current.providers[0]!);
      };
      const initial = await key();
      await service.sync();
      expect(await key()).toBe(initial);
      // 旧版本已经写入的密钥，升级后应继续可用，直到这一轮授权中断。
      const legacy = JSON.parse(await disk());
      delete legacy.providerCredentialIds;
      await writeFile(enterpriseCurrentPath(root), JSON.stringify(legacy));
      const old = await key();
      secrets.set(old, "synthetic-key");
      await service.sync();
      expect(await key()).toBe(old);
      expect(secrets.get(old)).toBe("synthetic-key");
      const runtime = new NodeProviderRegistryRuntime({
        zcodeBuiltinFilePath: fileURLToPath(
          new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
        ),
        personalFilePath: join(root, "provider_config.json"),
        enterpriseCredentials: { loadMany: credentials.loadMany },
        personalPollingIntervalMs: false,
        watch: false,
      });
      cleanup.push(() => runtime.dispose());
      await runtime.start();
      const handle = () =>
        runtime.registryService.listProviders().find((entry) => entry.enterprise)?.enterprise;
      const previous = handle()!;
      const request = { modelId: "chat" };
      await expect(previous.resolve(request)).resolves.toEqual({ apiKey: "synthetic-key" });
      vi.spyOn(credentials, "updateMany").mockResolvedValueOnce(false);
      revision = "2";
      await expect(service.sync()).rejects.toThrow("enterprise.credentials");
      expect((await service.getState()).current!.resources.providers!.revision).toBe("2");
      expect(secrets.has(old)).toBe(true);
      revision = "3";
      const other = start();
      await other.ready;
      const state = await other.service.sync();
      const replacement = await key();
      expect(replacement).not.toBe(old);
      expect(secrets.has(replacement)).toBe(false);
      expect(secrets.has(old)).toBe(true);
      expect(JSON.stringify(state)).not.toContain("providerCredentialIds");
      expect(await disk()).not.toContain("synthetic-key");
      secrets.set(replacement, "replacement");
      // 旧句柄与新句柄指向相同模型和地址，只有连续的授权身份能区分这两次发布。
      await expect(previous.resolve(request)).resolves.toBeUndefined();
      await runtime.registryService.refresh("republished");
      await expect(handle()!.resolve(request)).resolves.toEqual({ apiKey: "replacement" });
      await expect(previous.resolve(request)).resolves.toBeUndefined();
      await service.sync();
      expect(await key()).toBe(replacement);
      expect(secrets.get(replacement)).toBe("replacement");
      expect(secrets.has(old)).toBe(false);
    },
  );

  it("设置视图按注册能力区分整库不可读、单项损坏和匿名来源，恢复后可重新填写", async () => {
    const { createProviderRuntime } = await import("../src/model-provider/providerRuntime.js");
    const { createCredentialCipherProvider } =
      await import("../src/credential/providers/credentialCipherProvider.js");
    const provider = {
      id: "work",
      name: "Work",
      api: { type: "openai-responses", baseUrl: "https://models.example.org/v1" },
      models: [{ id: "chat", name: "Chat" }],
    };
    const { service, root } = await fixture(async (input) =>
      String(input) === url
        ? json({ ...manifest, resources: { providers: { revision: "1", url: "providers" } } })
        : json({
            schemaVersion: 1,
            items: [provider, { ...provider, id: "public", credentialMode: "none" }],
          }),
    );
    await service.connect({ url });
    const current = (await readEnterpriseResources(root))!;
    const key = enterpriseProviderCredentialKey(current, current.providers[0]!);
    const file = join(root, "credentials.json");
    // 只操作临时目录。与桌面夹具一样，用同名目录触发读取错误，避开系统钥匙串。
    vi.stubEnv("ZCODE_CREDENTIALS_FILE", file);
    cleanup.push(() => {
      vi.unstubAllEnvs();
    });
    await mkdir(file);
    const credentials = createCredentialService({
      cipherProvider: createCredentialCipherProvider({ env: {} }),
    });
    const runtime = createProviderRuntime({
      zcodeBuiltinFilePath: fileURLToPath(
        new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
      ),
      personalFilePath: join(root, "provider_config.json"),
      enterpriseCredentials: credentials,
      personalPollingIntervalMs: false,
      watch: false,
    });
    cleanup.push(() => runtime.dispose());
    const settings = runtime.providerSettings;
    const blocked = await settings.getView();
    const id = blocked.providers.find((item) => item.enterprise?.id === "work")!.providerId;
    const entry = (view: typeof blocked) => view.providers.find((item) => item.providerId === id)!;
    expect(entry(blocked).enterprise).toMatchObject({
      credentialConfigured: false,
      credentialWritable: false,
    });
    expect(blocked.providers.find((item) => item.enterprise?.id === "public")).toMatchObject({
      executable: true,
      enterprise: { credentialMode: "none", credentialWritable: false },
    });
    await rmdir(file);
    await writeFile(file, JSON.stringify({ [key]: "enc:invalid-fixture" }));
    const restored = await settings.refresh("enterprise-credential");
    expect(entry(restored).enterprise).toMatchObject({
      credentialConfigured: false,
      credentialWritable: true,
    });
    expect(JSON.stringify(restored)).not.toContain("enc:invalid-fixture");
    const saved = await settings.setEnterpriseProviderCredential(
      id,
      "fixture-repaired",
      restored.revision,
    );
    expect(entry(saved).enterprise).toMatchObject({
      credentialConfigured: true,
      credentialWritable: true,
    });
    const selection = await runtime.modelSelection.getView();
    const metadata = selection.providers.find((item) => item.providerId === id)?.enterprise;
    expect(metadata).not.toHaveProperty("credentialWritable");
    expect(entry(saved).enterprise).toEqual({ ...metadata, credentialWritable: true });
    expect(JSON.stringify([selection, saved])).not.toContain("fixture-repaired");
    await expect(
      settings.setEnterpriseProviderCredential(id, null, blocked.revision),
    ).rejects.toMatchObject({ code: "enterprise.stale" });
    expect((await credentials.loadMany([key]))[key]).toBe("fixture-repaired");
  });

  it("小型静态服务同时只能承接三类请求时完整读取所有目录", async () => {
    const resources = Object.fromEntries(
      enterpriseResourceKinds.map((kind) => [kind, { revision: "1", url: kind }]),
    );
    let pending = 0;
    const { service } = await fixture(async (input) => {
      if (String(input) === url) return json({ ...manifest, resources });
      pending++;
      try {
        if (pending > 3) throw new Error("ECONNRESET");
        await new Promise<void>((resolve) => setImmediate(resolve));
        return json({ schemaVersion: 1, items: [] });
      } finally {
        pending--;
      }
    });
    const state = await service.connect({ url });
    expect(state.categoryErrors).toEqual({});
    expect(Object.keys(state.current!.resources).sort()).toEqual(
      [...enterpriseResourceKinds].sort(),
    );
  });

  it("真实回环请求使用 Bearer，拒绝重定向，失败保留最近可用目录", async () => {
    let redirect = false;
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(req.url + " " + req.headers.authorization);
      if (redirect) return res.writeHead(302, { location: "/forbidden" }).end();
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(req.url === "/manifest" ? manifest : prompts));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => {
      server.close();
      server.closeAllConnections();
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("loopback");
    const { service } = await fixture(fetch);
    await service.connect({ url: `http://127.0.0.1:${addr.port}/manifest`, token: "synthetic" });
    redirect = true;
    const state = await service.sync();
    expect(state.lastError).toBe("enterprise.network");
    expect(state.current?.resources.prompts?.items).toEqual(prompts.items);
    expect(received).toEqual([
      "/manifest Bearer synthetic",
      "/catalog/prompts.json Bearer synthetic",
      "/manifest Bearer synthetic",
    ]);
  });

  it("不能把令牌转发到异域下载；回报默认关闭，独立处理回报失败及投稿", async () => {
    const posts: { url: string; body: unknown }[] = [];
    let broken = true;
    const { service } = await fixture(async (input, init) => {
      const href = String(input);
      if (href === url)
        return json({
          ...manifest,
          endpoints: { report: "events", contribute: "submit" },
          resources: { prompts: { revision: "1", url: "https://cdn.example/list" } },
        });
      if (href === "https://cdn.example/list") {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return json(prompts);
      }
      posts.push({ url: href, body: JSON.parse(String(init?.body)) });
      if (broken) return new Response("not public", { status: 503 });
      return json({ accepted: true, id: "receipt" });
    });
    const connected = await service.connect({ url, token: "test-token" });
    expect(posts).toHaveLength(0);
    await service.setReporting(true, connected.current!.connectionId);
    expect((await service.sync()).reportError).toBe("enterprise.http");
    expect(posts[0]?.url).toBe("https://org.example/api/events");
    expect(JSON.stringify(posts)).not.toMatch(/hello|test-token|prompts.json/);
    broken = false;
    await service.setReporting(false, connected.current!.connectionId);
    await service.sync();
    expect(posts).toHaveLength(1);
    const body = {
      schemaVersion: 1,
      category: "prompts",
      name: "Publish",
      content: "explicit",
    } as const;
    expect(await service.contribute(body, (await service.getState()).current!.generation)).toEqual({
      accepted: true,
      id: "receipt",
    });
    expect(posts[1]).toEqual({ url: "https://org.example/api/submit", body });
  });

  it("回报同时按条数和整份 JSON 字节数分批，每个资源只发送一次", async () => {
    const small = Array.from({ length: 2200 }, (_, i) => ({ id: "f" + i, enabled: false }));
    const large = Array.from({ length: 1400 }, (_, i) => ({
      id: "u" + i,
      product: "app",
      version: "版本".repeat(120),
      platform: "darwin",
      arch: "arm64",
      downloadUrl: "./app",
    }));
    const bodies: string[] = [];
    const { service } = await fixture(async (input, init) => {
      if (init?.method === "POST") {
        bodies.push(String(init.body));
        return json({ accepted: true, id: "ok" });
      }
      if (String(input) === url)
        return json({
          ...manifest,
          revision: "更新".repeat(120),
          endpoints: { report: "events" },
          resources: {
            features: { url: "features", revision: "f" },
            updates: { url: "updates", revision: "u" },
          },
        });
      return json({ schemaVersion: 1, items: String(input).endsWith("features") ? small : large });
    });
    const result = await service.connect({ url, reportEnabled: true });
    expect(result.reportError).toBeUndefined();
    const batches: EnterpriseReport[] = bodies.map((body) => JSON.parse(body));
    expect(batches).toHaveLength(3);
    expect(batches[0]!.results).toHaveLength(2000);
    expect(new Set(batches.map((batch) => batch.reportId)).size).toBe(batches.length);
    expect(bodies.every((body) => Buffer.byteLength(body) <= 900 * 1024)).toBe(true);
    expect(batches.flatMap((batch) => batch.results.map((item) => item.id))).toEqual(
      [...small, ...large].map((item) => item.id),
    );
  });

  it("首批回报失败或用户中途关闭时停止后续批次", async () => {
    let sent = 0;
    const features = Array.from({ length: 2001 }, (_, i) => ({
      id: "feature-" + i,
      enabled: true,
    }));
    const { service } = await fixture(async (input, init) => {
      if (init?.method === "POST") {
        sent++;
        if (sent === 1) return new Response("reject", { status: 503 });
        await service.setReporting(false, (await service.getState()).current!.connectionId);
        return json({ accepted: true, id: "ok" });
      }
      return String(input) === url
        ? json({
            ...manifest,
            endpoints: { report: "events" },
            resources: { features: { url: "features", revision: "1" } },
          })
        : json({ schemaVersion: 1, items: features });
    });
    expect((await service.connect({ url, reportEnabled: true })).reportError).toBe(
      "enterprise.http",
    );
    expect(sent).toBe(1);
    expect((await service.sync()).reportEnabled).toBe(false);
    expect(sent).toBe(2);
  });

  it("仅凭原连接标识调整回报和退出，旧窗口对同地址重连无权操作", async () => {
    const { service, root, start, disk } = await fixture(async () =>
      json({ ...manifest, resources: {} }),
    );
    await expect(service.disconnect("missing")).rejects.toThrow("enterprise.disconnected");
    await expect(service.setReporting(true, "missing")).rejects.toThrow("enterprise.disconnected");
    expect(await readdir(root)).toEqual([]);
    const first = (await service.connect({ url })).current!;
    const other = start();
    await other.ready;
    const updated = (await other.service.sync()).current!;
    expect(updated.generation).not.toBe(first.generation);
    expect(updated.connectionId).toBe(first.connectionId);
    expect((await service.setReporting(true, first.connectionId)).reportEnabled).toBe(true);
    await other.service.disconnect(first.connectionId);
    const newConnection = (await other.service.connect({ url })).current!;
    expect(newConnection.connectionId).not.toBe(first.connectionId);
    const before = await disk();
    await expect(service.setReporting(true, first.connectionId)).rejects.toThrow(
      "enterprise.stale",
    );
    await expect(service.disconnect(first.connectionId)).rejects.toThrow("enterprise.stale");
    expect(await disk()).toBe(before);
    expect((await other.service.getState()).reportEnabled).toBe(false);
    await other.service.disconnect(newConnection.connectionId);
  });

  it("同地址重连后，旧窗口不能采用新连接中的相同 MCP、子智能体或命令", async () => {
    const mcp = { id: "web", name: "Docs", type: "http", url: "https://docs.example/mcp" } as const;
    const { service, start, disk } = await fixture(async (input) => {
      if (String(input) === url)
        return json({
          ...manifest,
          resources: {
            mcp: { url: "mcp", revision: "1" },
            agents: { url: "agents", revision: "1" },
            commands: { url: "commands", revision: "1" },
          },
        });
      return json(String(input).endsWith("/mcp") ? { schemaVersion: 1, items: [mcp] } : prompts);
    });
    const { connectionId } = (await service.connect({ url })).current!;
    const other = start();
    await other.ready;
    const bound = { source: url, connectionId };
    const apply = () => [
      service.setMcpEnabled(mcp.id, true, { ...mcp, ...bound }),
      ...(["agents", "commands"] as const).map((kind) =>
        service.setTextResourceEnabled(kind, "a", true, { ...prompts.items[0]!, ...bound }),
      ),
    ];
    await other.service.sync();
    await service.setMcpEnabled(mcp.id, true, { ...mcp, ...bound });
    await other.service.disconnect(connectionId);
    await other.service.connect({ url });
    const before = await disk();
    await Promise.all(apply().map((op) => expect(op).rejects.toThrow("enterprise.stale")));
    expect(await disk()).toBe(before);
  });

  it("旧页面的投稿与安装不能提交到新企业，即使资源 ID 未变", async () => {
    const requests: string[] = [];
    const { service } = await fixture(async (input) => {
      const href = String(input);
      requests.push(href);
      if (href.endsWith("manifest.json"))
        return json({
          ...manifest,
          endpoints: { contribute: "submit" },
          resources: { skills: { url: "skills", revision: "1" } },
        });
      return json({
        schemaVersion: 1,
        items: [
          {
            id: "demo",
            name: "Demo",
            version: "1",
            sha256: "0".repeat(64),
            downloadUrl: "skill.zip",
          },
        ],
      });
    });
    const old = (await service.connect({ url })).current!.generation;
    await service.connect({ url: "https://new.example/manifest.json" });
    await expect(service.install("skills", "demo", old)).rejects.toThrow("enterprise.stale");
    await expect(
      service.contribute(
        { schemaVersion: 1, category: "prompts", name: "Demo", content: "private" },
        old,
      ),
    ).rejects.toThrow("enterprise.stale");
    expect(requests).toHaveLength(4);
  });

  it("采用 MCP 和文本后回报，关闭的功能推荐仍在目录内", async () => {
    const posts: { results: { id: string; status: string }[] }[] = [];
    const { service } = await fixture(async (input, init) => {
      const href = String(input);
      if (href === url)
        return json({
          ...manifest,
          endpoints: { report: "report" },
          resources: {
            mcp: { url: "mcp", revision: "1" },
            commands: { url: "commands", revision: "1" },
            features: { url: "features", revision: "1" },
          },
        });
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return json({ accepted: true, id: "ok" });
      }
      if (href.endsWith("/commands")) return json(prompts);
      if (href.endsWith("/features"))
        return json({ schemaVersion: 1, items: [{ id: "dynamicWorkflow", enabled: false }] });
      return json({
        schemaVersion: 1,
        items: [{ id: "docs", name: "Docs", type: "http", url: "https://docs.example/mcp" }],
      });
    });
    const { connectionId } = (await service.connect({ url, reportEnabled: true })).current!;
    await service.setMcpEnabled("docs", true, {
      connectionId,
      source: url,
      type: "http",
      url: "https://docs.example/mcp",
    });
    await service.setTextResourceEnabled("commands", "a", true, {
      connectionId,
      source: url,
      name: "Example",
      content: "hello",
    });
    expect(posts).toHaveLength(3);
    expect(posts[0]?.results.find((item) => item.id === "dynamicWorkflow")?.status).toBe(
      "available",
    );
    expect(posts[1]?.results.find((item) => item.id === "docs")?.status).toBe("applied");
    expect(posts[2]?.results.find((item) => item.id === "a")?.status).toBe("applied");
  });

  it("本机窗口在没有企业目录时启动，也能观察独立写入和退出", async () => {
    const home = await mkdtemp(join(tmpdir(), "oz-enterprise-cli-observer-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const root = join(home, ".openzwork", "v2");
    const server = createServer((_req, res) =>
      res.end(JSON.stringify({ ...manifest, resources: {} })),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => {
      server.close();
      server.closeAllConnections();
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("loopback");
    const cli = new URL("../src/enterprise-sync/cli.ts", import.meta.url).href;
    const run = async (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `import {runEnterpriseCli} from ${JSON.stringify(cli)}; process.exitCode=await runEnterpriseCli(process.argv.slice(1));`,
          "--",
          ...args,
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            ZCODE_DATA_BASE_DIR: home,
            ZCODE_DESKTOP_HOME_DIR: home,
          },
          timeout: 15000,
        },
      );
    const applied = vi.fn(async () => {});
    const observer = createEnterpriseSyncService({
      root,
      credentials: { loadMany: async () => ({}), updateMany: async () => true },
      fetch: vi.fn(),
      prepareSkill: async () => {},
      onApplied: applied,
      broadcast: createBroadcastService(null),
    });
    cleanup.push(observer.dispose);
    await observer.ready;
    expect(await readdir(home)).toEqual([]);
    const first = await run("connect", `http://127.0.0.1:${addr.port}/manifest`);
    await vi.waitFor(() => expect(applied).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect((await observer.service.getState()).current?.generation).toBe(
      JSON.parse(first.stdout).current.generation,
    );
    await run("disconnect");
    await vi.waitFor(() => expect(applied).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect((await observer.service.getState()).enabled).toBe(false);
  });

  it("只允许单个试点或稳定渠道，恢复、同步和切换均按来源隔离", async () => {
    const pilot = url + "?channel=pilot";
    const stable = url + "?channel=stable";
    let source = pilot;
    const calls: string[] = [];
    const { service, start, secrets, disk } = await fixture(async (input, init) => {
      const target = String(input);
      calls.push(target);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        source === pilot ? "Bearer test-token" : null,
      );
      if (target === source)
        return json({
          ...manifest,
          resources: { commands: { revision: "same", url: "commands" } },
        });
      return json({ schemaVersion: 1, items: [{ id: "item", name: "Command", content: "same" }] });
    });
    for (const query of [
      "?",
      "?channel=",
      "?channel=other",
      "?channel=stable&channel=pilot",
      "?channel=pilot&token=x",
      "?x=1&channel=stable",
      "?channel=stable&",
      "?%63hannel=pilot",
    ]) {
      await expect(service.connect({ url: url + query })).rejects.toThrow("enterprise.url");
    }
    expect(calls).toEqual([]);
    const { connectionId } = (await service.connect({ url: pilot, token: "test-token" })).current!;
    const second = start();
    await second.ready;
    expect((await second.service.getState()).url).toBe(pilot);
    expect((await second.service.sync()).url).toBe(pilot);
    const expected = { connectionId, source: pilot, name: "Command", content: "same" };
    expect(
      (await second.service.setTextResourceEnabled("commands", "item", true, expected)).current
        ?.enabledCommandIds,
    ).toEqual(["item"]);
    source = stable;
    const switched = await service.connect({ url: stable });
    expect(switched).toMatchObject({
      url: stable,
      hasToken: false,
      current: { enabledCommandIds: [] },
    });
    expect(secrets.size).toBe(0);
    expect(calls).toEqual([
      pilot,
      "https://org.example/api/commands",
      pilot,
      stable,
      "https://org.example/api/commands",
    ]);
    await expect(
      second.service.setTextResourceEnabled("commands", "item", true, expected),
    ).rejects.toThrow("enterprise.stale");
    await second.service.disconnect(switched.current!.connectionId);
    expect((await service.getState()).enabled).toBe(false);
    await expect(disk()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("规范化后超长的入口不发请求，分类和条目只保留上次有效版本", async () => {
    const encoded = "文".repeat(460);
    const relative = "a".repeat(4096);
    let revision = "1";
    const requests: string[] = [];
    const { service, disk } = await fixture(async (input) => {
      requests.push(String(input));
      if (String(input) === url)
        return json({
          ...manifest,
          resources: {
            marketplaces: { revision, url: "markets" },
            updates: { revision, url: "updates" },
            prompts: { revision, url: revision === "1" ? "prompts" : relative },
          },
        });
      if (String(input).endsWith("/prompts")) return json(prompts);
      const item = String(input).endsWith("/markets")
        ? { id: "market", name: "Market", source: revision === "1" ? "ok" : encoded }
        : {
            id: "desktop",
            product: "desktop",
            platform: "darwin",
            arch: "arm64",
            version: "1",
            downloadUrl: revision === "1" ? "ok" : relative,
          };
      return json({ schemaVersion: 1, items: [item] });
    });
    await expect(service.connect({ url: url + encoded })).rejects.toThrow("enterprise.url");
    expect(requests).toEqual([]);
    const first = await service.connect({ url });
    expect(first.categoryErrors).toEqual({});
    revision = "2";
    const next = await service.sync();
    expect(next.categoryErrors).toEqual({
      marketplaces: "enterprise.url",
      updates: "enterprise.url",
      prompts: "enterprise.url",
    });
    expect(next.current!.resources).toEqual(first.current!.resources);
    expect(requests.every((value) => value.length <= 4096)).toBe(true);
    expect(await disk()).not.toContain(relative);
    await service.disconnect(first.current!.connectionId);
  });

  it("旧快照仅隔离规范化后超长的更新和市场链接，同版本可重取，其他损坏仍被拒绝", async () => {
    const long = new URL("文".repeat(460), url).href;
    const { service, root, disk, start } = await fixture(async (input) => {
      if (String(input) === url)
        return json({
          ...manifest,
          resources: {
            ...manifest.resources,
            marketplaces: { revision: "1", url: "markets" },
            updates: { revision: "1", url: "updates" },
          },
        });
      if (String(input).endsWith("/markets"))
        return json({ schemaVersion: 1, items: [{ id: "demo", name: "Demo", source: "./ok" }] });
      if (String(input).endsWith("/updates"))
        return json({
          schemaVersion: 1,
          items: [
            {
              id: "desktop",
              product: "desktop",
              platform: "darwin",
              arch: "arm64",
              version: "1",
              downloadUrl: "./ok",
            },
          ],
        });
      return json(prompts);
    });
    const first = await service.connect({ url });
    const path = enterpriseCurrentPath(root);
    const data = JSON.parse(await disk());
    data.resources.marketplaces.items[0].source = long;
    data.resources.updates.items[0].downloadUrl = long;
    const legacy = JSON.stringify(data);
    await writeFile(path, legacy);
    const other = start();
    await other.ready;
    const state = await other.service.getState();
    expect(state.categoryErrors).toEqual({
      marketplaces: "enterprise.url",
      updates: "enterprise.url",
    });
    expect(state.lastError).toBe("enterprise.partial");
    expect(state.current!.resources).toEqual({ prompts: first.current!.resources.prompts });
    expect((await readEnterpriseResources(root))?.id).toBe(manifest.id);
    expect(await disk()).toBe(legacy);
    expect((await other.service.sync()).current!.resources).toEqual(first.current!.resources);
    expect(await disk()).not.toContain(long);
    data.resources.updates.items[0].platform = "invalid";
    await writeFile(path, JSON.stringify(data));
    await expect(service.getState()).rejects.toThrow("enterprise.storage");
    await expect(service.disconnect(first.current!.connectionId)).rejects.toThrow(
      "enterprise.storage",
    );
    expect(await disk()).toBe(JSON.stringify(data));
  });

  it.each(["入口", "目录"])("旧%s地址编码后超长时只能管理原连接，不再发送请求", async (field) => {
    const request = vi.fn(async (input) => json(String(input) === url ? manifest : prompts));
    const { service, root, secrets, disk } = await fixture(request);
    const { connectionId } = (await service.connect({ url, token: "test-only" })).current!;
    const data = JSON.parse(await disk());
    expect((await readEnterpriseResources(root))?.connectionId).toBe(connectionId);
    const target = field === "入口" ? data : data.resources.prompts;
    target.url = new URL("文".repeat(460), url).href;
    await writeFile(enterpriseCurrentPath(root), JSON.stringify(data));
    const state = await service.getState();
    expect(state).toMatchObject({
      lastError: "enterprise.url",
      current: { connectionId, resources: {} },
    });
    expect(Object.keys(state.current!.resources)).toEqual([]);
    expect(await readEnterpriseResources(root)).toBeUndefined();
    await expect(service.sync()).rejects.toThrow("enterprise.url");
    await expect(service.disconnect("other")).rejects.toThrow("enterprise.stale");
    expect(request).toHaveBeenCalledTimes(2);
    if (field === "入口") await service.disconnect(connectionId);
    else {
      const next = (await service.connect({ url })).current!;
      expect(next.connectionId).not.toBe(connectionId);
      expect((await readEnterpriseResources(root))?.connectionId).toBe(next.connectionId);
    }
    expect(secrets.size).toBe(0);
  });

  it("拒绝不可信入口和跨域写入，切换失败保留原来源", async () => {
    const request = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) !== url) return new Response("secret", { status: 401 });
      return json({
        ...manifest,
        resources: {},
        endpoints: {
          report: "https://other.example/report",
          contribute: "https://other.example/submit",
        },
      });
    });
    const { service } = await fixture(request);
    for (const target of [
      "http://org.example/insecure",
      "https://key@example.org/",
      url + "?token=x",
      url + "#t",
    ]) {
      await expect(service.connect({ url: target })).rejects.toThrow("enterprise.url");
    }
    expect(request).not.toHaveBeenCalled();
    const state = await service.connect({ url, reportEnabled: true });
    expect(state.current).toMatchObject({ canReport: false, canContribute: false });
    await expect(service.connect({ url: "https://new.example/" })).rejects.toThrow(
      "enterprise.auth",
    );
    expect((await service.getState()).url).toBe(url);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(["本地采用", "成功", "失败", "同址重连"] as const)(
    "同步排队期间发生%s，仅复用同一连接完整发布的同步结果",
    async (scenario) => {
      let calls = 0;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const mcp = {
        id: "web",
        name: "Docs",
        type: "http",
        url: "https://docs.example/mcp",
      } as const;
      const { service, start } = await fixture(async (input) => {
        if (String(input) !== url) return json({ schemaVersion: 1, items: [mcp] });
        const attempt = ++calls;
        if (attempt === 2) {
          entered.resolve();
          await release.promise;
          if (scenario === "失败") return new Response(null, { status: 503 });
        }
        return json({
          ...manifest,
          revision: String(attempt),
          resources: { mcp: { url: "mcp", revision: "1" } },
        });
      });
      const { connectionId } = (await service.connect({ url })).current!;
      const other = start();
      await other.ready;
      const first = service.sync();
      await entered.promise;
      // 观察队列入口，确保第二个窗口已读到旧快照，再触发并发写入。
      const lock = vi.spyOn(sharedNode, "withFileLock");
      const second = other.service.sync();
      try {
        await vi.waitFor(() =>
          expect(lock.mock.calls.some(([path]) => path.endsWith("sync-" + connectionId))).toBe(
            true,
          ),
        );
        if (scenario === "本地采用")
          await service.setMcpEnabled(mcp.id, true, { ...mcp, source: url, connectionId });
        if (scenario === "同址重连") await start().service.connect({ url });
      } finally {
        lock.mockRestore();
        release.resolve();
      }
      const [a, b] = await Promise.allSettled([first, second]);
      if (scenario === "同址重连" || scenario === "本地采用")
        expect(a).toMatchObject({ status: "rejected", reason: { message: "enterprise.stale" } });
      if (scenario === "同址重连") {
        expect(b).toMatchObject({ status: "rejected", reason: { message: "enterprise.stale" } });
      } else {
        expect(b).toMatchObject({
          status: "fulfilled",
          value: {
            current: {
              connectionId,
              revision: scenario === "成功" ? "2" : "3",
              enabledMcpIds: scenario === "本地采用" ? ["web"] : [],
            },
          },
        });
      }
      expect(calls).toBe(scenario === "成功" ? 2 : 3);
    },
  );

  it("同时同步只请求一次，另一窗口断开后迟到响应不能恢复连接", async () => {
    let count = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, start } = await fixture(async () => {
      count++;
      if (count > 1) {
        entered.resolve();
        await release.promise;
      }
      return json({ ...manifest, resources: {} });
    });
    await service.connect({ url });
    const second = start();
    await second.ready;
    const pending = service.sync();
    await entered.promise;
    const duplicate = second.service.sync();
    await second.service.disconnect((await second.service.getState()).current!.connectionId);
    release.resolve();
    await Promise.allSettled([pending, duplicate]);
    expect(count).toBe(2);
    expect((await service.getState()).enabled).toBe(false);
  });

  it("较早连接的请求最后返回，仍保留后接入的企业", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, start } = await fixture(async (input) => {
      if (String(input) === url) {
        entered.resolve();
        await release.promise;
      }
      return json({ ...manifest, id: String(input) === url ? "first" : "second", resources: {} });
    });
    const other = start();
    const pending = service.connect({ url });
    await entered.promise;
    await other.service.connect({ url: "https://second.example/manifest" });
    release.resolve();
    await Promise.allSettled([pending]);
    expect((await service.getState()).current?.id).toBe("second");
  });

  it("按目录地址获取可选技能，激活成功才发布；损坏的新版本保留旧安装", async () => {
    let version = "v1";
    const downloads: string[] = [];
    const { service, prepareSkill } = await fixture(async (input) => {
      const href = String(input);
      if (href === url)
        return json({
          ...manifest,
          resources: { skills: { revision: version, url: "assets/skills.json" } },
        });
      if (href.endsWith("skills.json"))
        return json({
          schemaVersion: 1,
          items: [
            {
              id: "skill",
              name: "Skill",
              version,
              sha256: "0".repeat(64),
              downloadUrl: "pkg.zip",
              installMode: "optional",
            },
          ],
        });
      downloads.push(href);
      return new Response("fake zip");
    });
    expect((await service.connect({ url })).current?.installedSkills).toEqual([]);
    expect(
      (await service.install("skills", "skill", (await service.getState()).current!.generation))
        .current?.installedSkills,
    ).toEqual(["skill"]);
    expect(downloads).toEqual(["https://org.example/api/assets/pkg.zip"]);
    version = "v2";
    prepareSkill.mockRejectedValueOnce(new Error("raw error"));
    const after = await service.sync();
    expect(after.current?.resources.skills?.revision).toBe("v1");
    expect(after.categoryErrors.skills).toBe("enterprise.skill");
  });

  it("恢复后依据上次同步时间调度，释放 Host 停止请求", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const request = vi.fn(async () => json({ ...manifest, resources: {} }));
    const { service, host, start, onApplied } = await fixture(request);
    expect(vi.getTimerCount()).toBe(0);
    await service.connect({ url });
    host.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    const another = start();
    await another.ready;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(request).toHaveBeenCalledTimes(1);
    const applied = Promise.withResolvers<void>();
    onApplied.mockImplementationOnce(async () => applied.resolve());
    await vi.advanceTimersByTimeAsync(1);
    await applied.promise;
    expect(request).toHaveBeenCalledTimes(2);
    another.dispose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("企业子智能体与命令同名时独立采用，变更正文或撤回立即失效", async () => {
    let revision = "1";
    const source = { id: "demo", name: "Demo", description: "Tools", content: "Review" };
    const { service } = await fixture(async (input) => {
      if (String(input) === url)
        return json({
          ...manifest,
          resources: {
            agents: { url: "agents", revision },
            commands: { url: "commands", revision },
          },
        });
      const items =
        revision === "1"
          ? [source]
          : String(input).endsWith("agents")
            ? [{ ...source, content: "New" }]
            : [];
      return json({ schemaVersion: 1, items });
    });
    const current = (await service.connect({ url })).current!;
    const expected = { ...source, source: url, connectionId: current.connectionId };
    expect(current).toMatchObject({
      enabledAgentIds: [],
      enabledCommandIds: [],
    });
    await service.setTextResourceEnabled("agents", "demo", true, expected);
    expect((await service.sync()).current).toMatchObject({
      enabledAgentIds: ["demo"],
      enabledCommandIds: [],
    });
    expect(
      (await service.setTextResourceEnabled("commands", "demo", true, expected)).current
        ?.enabledCommandIds,
    ).toEqual(["demo"]);
    revision = "2";
    expect((await service.sync()).current).toMatchObject({
      enabledAgentIds: [],
      enabledCommandIds: [],
    });
    await expect(service.setTextResourceEnabled("agents", "demo", true, expected)).rejects.toThrow(
      "enterprise.stale",
    );
  });

  it("MCP 按完整地址授权，拒绝自动启用、stdio 与改址继承", async () => {
    let version = "1";
    const { service } = await fixture(async (input) =>
      String(input) === url
        ? json({ ...manifest, resources: { mcp: { revision: version, url: "mcp" } } })
        : json({
            schemaVersion: 1,
            items: [
              { id: "docs", type: "http", name: "Docs", url: "https://mcp.example/" + version },
              { id: "run", type: "stdio", name: "Local", command: "example" },
            ],
          }),
    );
    const current = (await service.connect({ url })).current!;
    expect(current.enabledMcpIds).toEqual([]);
    const expected = {
      connectionId: current.connectionId,
      type: "http",
      source: url,
      url: "https://mcp.example/1",
    } as const;
    await expect(service.setMcpEnabled("run", true, expected)).rejects.toThrow(
      "enterprise.unsupported",
    );
    expect((await service.setMcpEnabled("docs", true, expected)).current?.enabledMcpIds).toEqual([
      "docs",
    ]);
    expect((await service.sync()).current?.enabledMcpIds).toEqual(["docs"]);
    version = "2";
    expect((await service.sync()).current?.enabledMcpIds).toEqual([]);
    await expect(service.setMcpEnabled("docs", true, expected)).rejects.toThrow("enterprise.stale");
  });

  it("只向本机桌面连接发布管理接口，通用凭据接口不能访问企业键", async () => {
    const { service } = await fixture(fetch);
    const services = new ServiceCollection().register(IEnterpriseSyncService, service);
    const setCredential = vi.fn(async () => true);
    services.register(IProviderSettingsService, {
      setEnterpriseProviderCredential: setCredential,
      getView: async () => "ok",
    } as unknown as IProviderSettingsService);
    for (const local of [true, false]) {
      const registerChannel = vi.fn();
      exposeWindowHostAttachmentServices({
        server: { registerChannel },
        services,
        attachmentScope: { kind: "local" },
        clientMode: local ? "desktop-continuous" : "web-remote-replayable",
      });
      expect(
        registerChannel.mock.calls.some(([name]) => name === IEnterpriseSyncService.channelName),
      ).toBe(local);
      const providerChannel = registerChannel.mock.calls.find(
        ([name]) => name === IProviderSettingsService.channelName,
      )?.[1];
      expect(await providerChannel.call(null, "getView", [])).toBe("ok");
      if (local) await providerChannel.call(null, "setEnterpriseProviderCredential", []);
      else
        expect(() => providerChannel.call(null, "setEnterpriseProviderCredential", [])).toThrow();
      expect(setCredential).toHaveBeenCalledTimes(1);
    }
    const credentials = createCredentialService();
    await expect(credentials.load("openzwork:host-private:enterprise:token")).rejects.toThrow(
      "Host-private",
    );
  });
});
