import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sameOtelTarget, type OtelConfig } from "@zcode/shared/otel-export";
import { postOtlp } from "@zcode/shared/otel-export/node";
import { ServiceCollection } from "../src/collection.js";
import { IOtelExportService } from "../src/otel-export/index.js";
import { createOtelExportService } from "../src/otel-export/node.js";
import { createCredentialService } from "../src/credential/credentialService.js";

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
let root: string;
let endpoint: string;
let service: IOtelExportService;
let close: () => Promise<void>;
const requests: {
  url?: string;
  auth?: string;
  body: unknown;
  contentType?: string;
  project?: string | string[];
  ingestionVersion?: string | string[];
}[] = [];
const config = (): OtelConfig => ({
  endpoint,
  enabled: true,
  serviceName: "agent-test",
  signals: ["traces", "metrics", "logs"],
  includeModel: false,
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oz-otel-service-"));
  requests.length = 0;
  secrets.clear();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      url: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString()),
      auth: req.headers.authorization,
      contentType: req.headers["content-type"],
      project: req.headers["langfuse-project-id"],
      ingestionVersion: req.headers["x-langfuse-ingestion-version"],
    });
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/project-check/")) {
      // v4.105.0 的单项目密钥会忽略冲突的项目头，但会拒绝不一致的 Basic 用户名。
      const auth = req.headers.authorization ?? "";
      if (auth.startsWith("Basic ") && Buffer.from(auth.slice(6), "base64").toString() !== "p1:s1")
        res.statusCode = 403;
      res.end("{}");
    } else if (req.url?.startsWith("/fault/")) {
      if (req.url.endsWith("traces")) res.writeHead(307, { location: endpoint + "/redirected" });
      if (req.url.endsWith("metrics")) res.statusCode = 401;
      res.end(
        JSON.stringify({
          partialSuccess: { rejectedLogRecords: "2", errorMessage: "private-receiver-data" },
        }),
      );
    } else res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback");
  endpoint = "http://127.0.0.1:" + address.port + "/otel";
  close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  service = createOtelExportService({ root, credentials, fetch });
});
afterEach(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

describe("OZ-F018 本机导出设置", () => {
  it.each([
    { address: "http://192.0.2.10:4318/otel", langfuse: undefined },
    { address: "http://monitor.example.invalid/team", langfuse: { projectId: "project-a" } },
  ])("OT-09 非回环 HTTP 须明确允许，关闭后可撤销：$address", async ({ address, langfuse }) => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({}),
    );
    const host = createOtelExportService({ root, credentials, fetch: send });
    const original = await host.getState();
    const target: OtelConfig = { ...config(), endpoint: address, langfuse, signals: ["traces"] };
    const draft = { config: target, revision: original.revision, token: "example-token" };
    await expect(host.save(draft)).rejects.toThrow("otel.invalid");
    await expect(host.testConnection(draft)).rejects.toThrow("otel.invalid");
    await expect(
      host.testConnection({ ...draft, config: { ...target, enabled: false } }),
    ).rejects.toThrow("otel.invalid");
    await expect(
      postOtlp({ fetch: send, config: target, signal: "traces", token: draft.token, body: "{}" }),
    ).rejects.toThrow("otel.invalid");
    expect(send).not.toHaveBeenCalled();
    const approved = { ...draft, config: { ...target, allowInsecureHttp: true } };
    await expect(host.testConnection(approved)).resolves.toEqual([
      { signal: "traces", result: "ok" },
    ]);
    expect(await host.getState()).toEqual(original);
    const saved = await host.save(approved);
    expect(saved.config.allowInsecureHttp).toBe(true);
    const reopened = createOtelExportService({ root, credentials, fetch: send });
    const { config: stored, revision } = await reopened.getState();
    await reopened.testConnection({ config: stored, revision });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe(address + (langfuse ? "/api/public/otel" : "") + "/v1/traces");
      expect(init).toMatchObject({ body: "{}", redirect: "manual" });
      expect(new Headers(init?.headers).get("authorization")).toBe(
        langfuse
          ? "Basic " + Buffer.from("project-a:example-token").toString("base64")
          : "Bearer example-token",
      );
    }
    const unconfirmed = { ...stored, allowInsecureHttp: false };
    await expect(reopened.save({ config: unconfirmed, revision })).rejects.toThrow("otel.invalid");
    const off = await reopened.save({ config: { ...unconfirmed, enabled: false }, revision });
    expect(off.config.allowInsecureHttp).not.toBe(true);
    await expect(
      reopened.testConnection({ config: off.config, revision: off.revision }),
    ).rejects.toThrow("otel.invalid");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("OT-09 HTTPS 和本机回环不保留 HTTP 许可，勾选也不放开无效地址", async () => {
    const initial = await service.getState();
    for (const endpoint of [
      "ftp://example.invalid",
      "http://demo@host.invalid",
      "http://host.invalid?q=1",
      "http://host.invalid#demo",
    ]) {
      await expect(
        service.save({
          revision: initial.revision,
          config: { ...config(), endpoint, allowInsecureHttp: true },
        }),
      ).rejects.toThrow("otel.invalid");
    }
    for (const endpoint of [
      "https://example.invalid",
      "http://127.0.0.1",
      "http://localhost",
      "http://[::1]",
    ]) {
      const state = await service.save({
        revision: (await service.getState()).revision,
        config: { ...config(), endpoint, allowInsecureHttp: true },
      });
      expect(state.config.allowInsecureHttp).toBeUndefined();
      expect(state.config.endpoint).toBe(endpoint);
    }
    expect(requests).toHaveLength(0);
  });

  it("OT-07 直连保留路径前缀，试连不写入，切换模式和项目都不复用旧密钥", async () => {
    const initial = await service.getState();
    const collector = await service.save({
      config: config(),
      revision: initial.revision,
      token: "collector-only",
    });
    const direct = {
      ...config(),
      signals: ["traces"] as ["traces"],
      langfuse: { projectId: "fixture-project" },
    };
    expect(
      sameOtelTarget(direct, { ...direct, langfuse: { projectId: " fixture-project " } }),
    ).toBe(true);
    const draft = { config: direct, revision: collector.revision };
    const expectedAuth = "Basic " + Buffer.from("fixture-project:direct-only").toString("base64");
    await expect(service.testConnection(draft)).rejects.toThrow("otel.credentials");
    await expect(service.save(draft)).rejects.toThrow("otel.credentials");
    expect(requests).toHaveLength(0);
    for (const suffix of ["", "/", "/api/public/otel/", "/api/public/otel/v1/traces"]) {
      const result = await service.testConnection({
        ...draft,
        config: { ...direct, endpoint: endpoint + suffix },
        token: "direct-only",
      });
      expect(result).toEqual([{ signal: "traces", result: "ok" }]);
      expect(requests.at(-1)).toMatchObject({
        url: "/otel/api/public/otel/v1/traces",
        project: "fixture-project",
        auth: expectedAuth,
        ingestionVersion: "4",
        body: {},
      });
    }
    expect(await service.getState()).toEqual(collector);
    expect(secrets.size).toBe(1);
    const saved = await service.save({
      ...draft,
      config: { ...direct, endpoint: endpoint + "/api/public/otel" },
      token: "direct-only",
    });
    expect(saved.config).toEqual(direct);
    expect(saved.hasToken).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("direct-only");
    expect(await readFile(join(root, "otel.json"), "utf8")).not.toContain("direct-only");
    expect(secrets.size).toBe(1);
    const reuse = { config: saved.config, revision: saved.revision };
    await service.testConnection(reuse);
    expect(requests.at(-1)?.auth).toBe(expectedAuth);
    const count = requests.length;
    for (const patch of [{ langfuse: { projectId: "other" } }, { endpoint: endpoint + "/other" }]) {
      const changed = { ...reuse, config: { ...direct, ...patch } };
      await expect(service.testConnection(changed)).rejects.toThrow("otel.credentials");
      await expect(service.save(changed)).rejects.toThrow("otel.credentials");
    }
    expect(requests).toHaveLength(count);
    const back = { ...reuse, config: config() };
    await service.testConnection(back);
    expect(requests.slice(count)).toHaveLength(3);
    for (const row of requests.slice(count)) {
      expect(row.auth).toBeUndefined();
      expect(row.project).toBeUndefined();
      expect(row.ingestionVersion).toBeUndefined();
      expect(row.url).toMatch(/^\/otel\/v1\/(traces|metrics|logs)$/);
    }
    const latest = await service.save(back);
    expect(latest.hasToken).toBe(false);
    expect(latest.config).toEqual(config());
    expect(secrets.size).toBe(0);
  });

  it("OT-07 用项目 ID 认证，项目错配返回 403 时不再尝试其他认证方式", async () => {
    const { revision } = await service.getState();
    for (const projectId of ["p1", "p2"]) {
      const result = await service.testConnection({
        revision,
        config: {
          ...config(),
          endpoint: endpoint.replace("/otel", "/project-check"),
          langfuse: { projectId },
          signals: ["traces"],
        },
        token: "s1",
      });
      expect(result).toEqual([
        projectId === "p1"
          ? { signal: "traces", result: "ok" }
          : { signal: "traces", result: "http", status: 403 },
      ]);
    }
    expect(requests).toHaveLength(2);
    expect(secrets.size).toBe(0);
  });

  it("OT-07 拒绝越界信号、错误项目与改写后的凭据绑定，允许关闭后清除", async () => {
    const { revision } = await service.getState();
    const direct = {
      ...config(),
      signals: ["traces"] as ["traces"],
      langfuse: { projectId: "p1" },
    };
    for (const patch of [
      { signals: ["traces", "metrics"] },
      { signals: ["logs"] },
      { langfuse: { projectId: "" } },
      { langfuse: { projectId: "a\r\nb" } },
      { langfuse: { projectId: "p1", token: "inline" } },
      { endpoint: endpoint + "/api/public/otel/v1/logs" },
    ]) {
      const invalid = {
        revision,
        config: { ...direct, ...patch } as OtelConfig,
        token: "synthetic",
      };
      await expect(service.testConnection(invalid)).rejects.toThrow("otel.invalid");
      await expect(service.save(invalid)).rejects.toThrow("otel.invalid");
    }
    const saved = await service.save({ revision, config: direct, token: "synthetic" });
    const file = join(root, "otel.json");
    const raw = JSON.parse(await readFile(file, "utf8"));
    for (const langfuse of [{ projectId: "p2" }, undefined]) {
      await writeFile(file, JSON.stringify({ ...raw, langfuse }));
      const tampered = await service.getState();
      await expect(
        service.testConnection({ config: tampered.config, revision: tampered.revision }),
      ).rejects.toThrow("otel.credentials");
    }
    await writeFile(file, JSON.stringify(raw));
    const restored = await service.getState();
    await expect(
      service.save({ revision: restored.revision, config: direct, token: null }),
    ).rejects.toThrow("otel.credentials");
    const off = await service.save({
      config: { ...saved.config, enabled: false },
      token: null,
      revision: restored.revision,
    });
    expect(off.hasToken).toBe(false);
    await expect(
      service.testConnection({ config: off.config, revision: off.revision }),
    ).rejects.toThrow("otel.credentials");
    expect(requests).toHaveLength(0);
    expect(secrets.size).toBe(0);
  });

  it("OT-01 默认关闭，阻止无效地址、额外字段、空信号和有控制字符的令牌", async () => {
    const initial = await service.getState();
    expect(initial.config).toMatchObject({ enabled: false, endpoint: "", includeModel: false });
    for (const invalid of [
      "",
      "file:///etc",
      "http://example.org",
      "https://u:p@example.org",
      "https://example.org?a=1",
      endpoint + "#fragment",
      endpoint + "/v1/traces",
      "https://127.0.0.1\\@example.org",
    ]) {
      await expect(
        service.save({ revision: initial.revision, config: { ...config(), endpoint: invalid } }),
      ).rejects.toThrow("otel.invalid");
    }
    await expect(
      service.save({ revision: initial.revision, config: { ...config(), signals: [] } }),
    ).rejects.toThrow("otel.invalid");
    await expect(
      service.testConnection({
        revision: initial.revision,
        config: config(),
        token: "private\r\nheader",
      }),
    ).rejects.toThrow("otel.invalid");
    const injected = { ...config(), headers: { fake: true } };
    await expect(service.save({ revision: initial.revision, config: injected })).rejects.toThrow(
      "otel.invalid",
    );
    expect(await service.getState()).toEqual(initial);
    expect(requests).toHaveLength(0);
    await writeFile(join(root, "otel.json"), "{broken");
    await expect(service.getState()).rejects.toThrow("otel.storage");
    expect(await readFile(join(root, "otel.json"), "utf8")).toBe("{broken");
  });

  it("OT-02 真实落盘不含令牌，跨实例比较版本，地址变化不沿用旧凭据", async () => {
    const initial = await service.getState();
    const other = createOtelExportService({ root, credentials, fetch });
    const draft = { revision: initial.revision, config: config(), token: "synthetic-token" };
    const saved = await service.save(draft);
    expect(saved.hasToken).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(draft.token);
    const file = join(root, "otel.json");
    expect(await readFile(file, "utf8")).not.toContain(draft.token);
    expect(await other.getState()).toEqual(saved);
    expect(secrets.size).toBe(1);
    const [key] = secrets.keys();
    expect(key).toMatch(/^openzwork:host-private:otel:/);
    await expect(createCredentialService().load(key!)).rejects.toThrow();
    await expect(other.save(draft)).rejects.toThrow("otel.conflict");
    const edit = {
      config: { ...config(), signals: ["traces"] as ["traces"] },
      revision: saved.revision,
    };
    await service.testConnection(edit);
    expect(requests.at(-1)?.auth).toBe("Bearer " + draft.token);
    const next = { ...edit, config: { ...edit.config, endpoint: endpoint + "/new" } };
    await service.testConnection(next);
    expect(requests.at(-1)?.auth).toBeUndefined();
    const moved = await service.save(next);
    expect(moved.hasToken).toBe(false);
    expect(secrets.size).toBe(0);
    const replaced = await service.save({ ...draft, revision: moved.revision });
    const cleared = await other.save({ ...edit, revision: replaced.revision, token: null });
    expect(cleared.hasToken).toBe(false);
    expect(secrets.size).toBe(0);
  });

  it("OT-02 并发写入仅一个成功，凭据写失败保留旧版本，文件被换地址时令牌不可用", async () => {
    const { revision } = await service.getState();
    const draft = { revision, config: config(), token: "synthetic-token" };
    const writes = await Promise.allSettled([service.save(draft), service.save(draft)]);
    expect(writes.map((w) => w.status).sort()).toEqual(["fulfilled", "rejected"]);
    const saved = await service.getState();
    const fail = createOtelExportService({
      root,
      credentials: {
        ...credentials,
        updateMany: async () => {
          throw new Error("secret-details");
        },
      },
      fetch,
    });
    await expect(fail.save({ ...draft, revision: saved.revision })).rejects.toThrow(
      /^otel\.credentials$/,
    );
    expect(await service.getState()).toEqual(saved);
    const file = join(root, "otel.json");
    const raw = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...raw, endpoint: endpoint + "/moved" }));
    const moved = await service.getState();
    await expect(
      service.testConnection({ revision: moved.revision, config: moved.config }),
    ).rejects.toThrow("otel.credentials");
    expect(requests).toHaveLength(0);
  });

  it("OT-02 关闭后重开相同目标不能接受旧窗口版本，配置发布失败回收未发布凭据", async () => {
    const { revision } = await service.getState();
    const blocked = createOtelExportService({
      root,
      fetch,
      credentials: {
        ...credentials,
        async updateMany(changes) {
          if (Object.values(changes).some(Boolean)) await mkdir(join(root, "otel.json"));
          return credentials.updateMany(changes);
        },
      },
    });
    await expect(
      blocked.save({ revision, config: config(), token: "fixture-token" }),
    ).rejects.toThrow("otel.storage");
    expect(secrets.size).toBe(0);
    await rm(join(root, "otel.json"), { recursive: true });
    const a = await service.save({ revision, config: config() });
    const b = await service.save({ revision: a.revision, config: { ...config(), enabled: false } });
    const c = await service.save({ revision: b.revision, config: config() });
    expect(c.revision).not.toBe(a.revision);
    await expect(service.save({ revision: a.revision, config: config() })).rejects.toThrow(
      "otel.conflict",
    );
  });

  it("OT-03 试连只发空 OTLP 包，保留前缀，拒绝重定向、鉴权失败与部分拒收", async () => {
    const initial = await service.getState();
    const draft = {
      revision: initial.revision,
      config: { ...config(), enabled: false, endpoint: endpoint + "/" },
    };
    expect((await service.testConnection(draft)).map((item) => item.result)).toEqual([
      "ok",
      "ok",
      "ok",
    ]);
    expect(requests.map((row) => row.url).sort()).toEqual([
      "/otel/v1/logs",
      "/otel/v1/metrics",
      "/otel/v1/traces",
    ]);
    expect(
      requests.every(
        (row) => row.contentType === "application/json" && JSON.stringify(row.body) === "{}",
      ),
    ).toBe(true);
    expect(await service.getState()).toEqual(initial);
    const results = await service.testConnection({
      ...draft,
      config: { ...config(), endpoint: endpoint.replace("/otel", "/fault") },
    });
    expect(results).toMatchObject([
      { signal: "traces", result: "http", status: 307 },
      { signal: "metrics", result: "http", status: 401 },
      { signal: "logs", result: "partial" },
    ]);
    expect(JSON.stringify(results)).not.toContain("private-receiver-data");
    expect(requests).toHaveLength(6);
  });

  it("OT-03 接收器返回网页或阻塞时不报告成功", async () => {
    const draft = { revision: (await service.getState()).revision, config: config() };
    const invalid = createOtelExportService({
      root,
      credentials,
      fetch: async () => new Response("<html>login</html>"),
    });
    expect((await invalid.testConnection(draft)).map((item) => item.result)).toEqual(
      Array(3).fill("invalidResponse"),
    );
    const slow = createOtelExportService({
      root,
      credentials,
      fetch: async () => {
        throw new DOMException("timeout", "TimeoutError");
      },
    });
    expect((await slow.testConnection(draft)).every((item) => item.result === "timeout")).toBe(
      true,
    );
  });

  it("OT-06 远控和非管理连接不发布设置通道", () => {
    const services = new ServiceCollection().register(IOtelExportService, service);
    const registerChannel = vi.fn();
    services.exposeOnChannelServer({ registerChannel });
    services.exposeOnChannelServer({ registerChannel }, undefined, {
      allowedChannels: new Set([IOtelExportService.channelName]),
    });
    expect(registerChannel).not.toHaveBeenCalled();
    services.exposeOnChannelServer({ registerChannel }, undefined, { otelManagement: true });
    expect(registerChannel).toHaveBeenCalledTimes(1);
  });
});
