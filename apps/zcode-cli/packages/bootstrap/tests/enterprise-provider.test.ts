import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AiSdkModelAdapter } from "@zcode/adapters/model";
import { NodeProviderRegistryRuntime } from "@zcode/provider-node";
import { resolveInitialModelSelection } from "@zcode/provider";
import { expect, it, vi } from "vitest";
import { enterpriseProviderCredentialKey } from "@zcode/shared/enterprise-node";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.js";
import { ApiProviderModelRuntime } from "../src/app/provider-registry-model-runtime.js";

it.each(["none", "user-provided"])(
  "企业模型 %s 通过实际 SDK 发送，撤销后旧句柄失效",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "enterprise-provider-"));
    const current = join(root, "enterprise", "current.json");
    const requests: Request[] = [];
    const provider = {
      id: "example",
      name: "Example",
      credentialMode: mode,
      api: { type: "openai-chat-completions", baseUrl: "https://fixture.invalid/v1" },
      models: [{ id: "demo", name: "Demo" }],
    };
    const registry = new NodeProviderRegistryRuntime({
      zcodeBuiltinFilePath: fileURLToPath(
        new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
      ),
      personalFilePath: join(root, "provider_config.json"),
      watch: false,
      personalPollingIntervalMs: false,
      enterpriseCredentials: {
        loadMany: async (keys) => Object.fromEntries(keys.map((key) => [key, "fixture-secret"])),
      },
    });
    const runtime = new ApiProviderModelRuntime({
      registry: registry.registryService,
      modelAdapter: new AiSdkModelAdapter({
        env: {},
        retry: { maxAttempts: 1, baseDelayMs: 0, jitter: false },
        transport: async (input, init) => {
          requests.push(new Request(input, init));
          return Response.json({
            id: "demo",
            created: 1,
            model: "demo",
            choices: [
              { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
            ],
          });
        },
      }),
    });
    try {
      await mkdir(join(root, "enterprise"));
      await writeFile(
        current,
        JSON.stringify({
          connectionId: "connection",
          generation: "gen",
          id: "org",
          name: "Org",
          url: "https://fixture.invalid/manifest",
          revision: "1",
          resources: { providers: { items: [provider] } },
        }),
      );
      await registry.start();
      runtime.start();
      const initial = resolveInitialModelSelection({
        registry: registry.registryService.getView(),
      });
      if (initial.source === "none") throw new Error("企业模型未注册");
      const model = runtime.modelFactory({ selection: initial.selection });
      const request = {
        messages: [{ role: "user" as const, content: "hello" }],
        options: { maxOutputTokens: 128 },
      };
      await expect(model.generateText(request)).resolves.toMatchObject({ text: "ok" });
      expect(requests[0]?.url).toBe("https://fixture.invalid/v1/chat/completions");
      expect(requests[0]?.headers.get("authorization")).toBe(
        mode === "none" ? null : "Bearer fixture-secret",
      );
      await rm(current);
      await expect(model.generateText(request)).rejects.toThrow();
      expect(requests).toHaveLength(1);
    } finally {
      runtime.dispose();
      registry.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(["anthropic-messages", "openai-responses", "google-interactions", "google-generative-ai"])(
  "无需凭据的 %s 请求不带 SDK 认证头",
  async (type) => {
    const root = await mkdtemp(join(tmpdir(), "enterprise-anonymous-"));
    const requests: Request[] = [];
    const provider = {
      id: "open",
      name: "Open",
      api: { type, baseUrl: "https://fixture.invalid/v1" },
      models: [{ id: "demo", name: "Demo" }],
      credentialMode: "none",
    };
    const registry = new NodeProviderRegistryRuntime({
      zcodeBuiltinFilePath: fileURLToPath(
        new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
      ),
      personalFilePath: join(root, "provider_config.json"),
      watch: false,
      personalPollingIntervalMs: false,
      enterpriseCredentials: {
        loadMany: async () => {
          throw new Error("不应取凭据");
        },
      },
    });
    const runtime = new ApiProviderModelRuntime({
      registry: registry.registryService,
      modelAdapter: new AiSdkModelAdapter({
        env: {},
        retry: { maxAttempts: 1, baseDelayMs: 0, jitter: false },
        transport: async (input, init) => {
          requests.push(new Request(input, init));
          return Response.json({ error: { message: "fixture" } }, { status: 400 });
        },
      }),
    });
    try {
      await mkdir(join(root, "enterprise"));
      await writeFile(
        join(root, "enterprise", "current.json"),
        JSON.stringify({
          connectionId: "connection",
          generation: "gen",
          id: "org",
          name: "Org",
          url: "https://fixture.invalid/manifest",
          revision: "1",
          resources: { providers: { items: [provider] } },
        }),
      );
      await registry.start();
      runtime.start();
      const initial = resolveInitialModelSelection({
        registry: registry.registryService.getView(),
      });
      if (initial.source === "none") throw new Error("企业模型未注册");
      const model = runtime.modelFactory({ selection: initial.selection });
      await expect(
        model.generateText({
          messages: [{ role: "user", content: "hello" }],
          options: { maxOutputTokens: 128 },
        }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(1);
      const headers = requests[0]!.headers;
      for (const header of ["authorization", "x-api-key", "x-goog-api-key"])
        expect(headers.has(header)).toBe(false);
    } finally {
      runtime.dispose();
      registry.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("先启动的受管 Worker 经命令前刷新发现企业模型，启动时不要求 Host 解密", async () => {
  const root = await mkdtemp(join(tmpdir(), "enterprise-early-worker-"));
  const current = join(root, "enterprise", "current.json");
  const store = join(root, "credentials.json");
  const provider = {
    id: "test",
    name: "Test",
    api: { type: "openai-chat-completions" as const, baseUrl: "https://provider.invalid/v1" },
    models: [{ id: "demo", name: "Demo" }],
  };
  const snapshot = {
    generation: "one",
    connectionId: "connected",
    revision: "1",
    name: "Org",
    id: "org",
    url: "https://fixture.invalid",
    resources: { providers: { items: [provider] } },
  };
  const key = enterpriseProviderCredentialKey(snapshot, provider);
  const load = vi.fn(async (keys: readonly string[]) =>
    Object.fromEntries(keys.map((item) => [item, "example"])),
  );
  const worker = await startProcessProviderRegistryRuntime(
    {
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(root, "provider_config.json"),
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: fileURLToPath(
        new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
      ),
      ZCODE_CREDENTIALS_FILE: store,
    },
    { loadEnterpriseCredentials: load },
  );
  try {
    const registry = worker.runtime.registryService;
    expect(registry.listProviders()).toEqual([]);
    await mkdir(join(root, "enterprise"));
    await writeFile(current, JSON.stringify(snapshot));
    await writeFile(store, JSON.stringify({ [key]: "opaque-fixture" }));
    await registry.refresh("v4_command");
    const registered = registry.listProviders()[0]?.enterprise;
    expect(registered?.metadata.credentialConfigured).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(await registered?.resolve({ modelId: "demo" })).toEqual({ apiKey: "example" });
    expect(load).toHaveBeenCalledTimes(1);
    await rm(current);
    await registry.refresh("v4_command");
    expect(registry.listProviders()).toEqual([]);
    expect(await registered?.resolve({ modelId: "demo" })).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    worker.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("独立 CLI 的单项解密失败不影响其他模型，批量正常时只读一次", async () => {
  const root = await mkdtemp(join(tmpdir(), "enterprise-partial-"));
  const providers = ["healthy", "broken"].map((id) => ({
    id,
    name: id,
    api: { type: "openai-responses" as const, baseUrl: "https://fixture.invalid/v1" },
    models: [{ id: "demo", name: "Demo" }],
  }));
  const snapshot = {
    generation: "one",
    connectionId: "connected",
    revision: "1",
    name: "Org",
    id: "org",
    url: "https://fixture.invalid",
    resources: { providers: { items: providers } },
  };
  const broken = enterpriseProviderCredentialKey(snapshot, providers[1]!);
  let damaged = true;
  const loadMany = vi.fn(async (keys: readonly string[]) => {
    if (damaged && keys.includes(broken)) throw new Error("fixture");
    return Object.fromEntries(keys.map((key) => [key, "fixture"]));
  });
  const runtime = new NodeProviderRegistryRuntime({
    zcodeBuiltinFilePath: fileURLToPath(
      new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
    ),
    personalFilePath: join(root, "provider_config.json"),
    watch: false,
    personalPollingIntervalMs: false,
    enterpriseCredentials: { loadMany },
  });
  try {
    await mkdir(join(root, "enterprise"));
    await writeFile(join(root, "enterprise", "current.json"), JSON.stringify(snapshot));
    await runtime.start();
    const list = () =>
      runtime.registryService.listProviders().map((item) => item.enterprise?.metadata.id);
    expect(list()).toEqual(["healthy"]);
    damaged = false;
    loadMany.mockClear();
    await runtime.registryService.refresh("repaired");
    expect(list()).toEqual(["healthy", "broken"]);
    expect(loadMany).toHaveBeenCalledTimes(1);
  } finally {
    runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
