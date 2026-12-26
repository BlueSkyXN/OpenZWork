import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { ZipFile } from "yazl";
import { afterAll, expect, it, vi } from "vitest";
import {
  assertEnterpriseSkillDependencies,
  enterpriseSkillDirectory,
  isEnterpriseSkillInstalled,
  readEnterpriseSkillRoots,
  readEnterpriseResources,
} from "@zcode/shared/enterprise-node";
import type { EnterpriseSkill } from "@zcode/shared/enterprise-protocol";
import { prepareEnterpriseSkill } from "../src/skills/enterpriseSkillInstaller.js";

const home = await mkdtemp(join(tmpdir(), "enterprise-resources-"));
vi.stubEnv("HOME", home);
vi.stubEnv("USERPROFILE", home);
vi.stubEnv("ZCODE_DATA_BASE_DIR", home);
const root = join(home, ".openzwork", "v2");
vi.stubEnv("ZCODE_CREDENTIALS_FILE", join(root, "credentials.json"));
const current = join(root, "enterprise", "current.json");
const binding = {
  id: "org",
  name: "Org",
  revision: "1",
  url: "https://test.invalid/manifest",
  connectionId: randomUUID(),
};
const { createSkillsService } = await import("../src/skills/skillsService.js");
const { createNodeSkillAdapter } =
  await import("../../../apps/zcode-cli/packages/adapters/src/skills/index.js");
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
async function publish(resources: object, installedSkills: string[] = []) {
  await mkdir(join(root, "enterprise"), { recursive: true });
  await writeFile(
    current,
    JSON.stringify({ ...binding, generation: randomUUID(), resources, installedSkills }),
  );
}
function markdown(value: string) {
  return "---\nname: demo\ndescription: A demo\n---\n" + value;
}
async function makeSkill(version: string, file = "SKILL.md", inner = markdown(version)) {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(inner), file);
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const skill: EnterpriseSkill = {
    id: "demo",
    name: "Demo",
    version,
    downloadUrl: "./demo.zip",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return { bytes, skill, root };
}

it("设置和 Agent 共用已安装快照，支持同名、升级、回滚与退出", async () => {
  expect(await readEnterpriseResources(root)).toBeUndefined();
  const user = join(home, ".openzwork", "skills", "demo");
  await mkdir(user, { recursive: true });
  await writeFile(join(user, "SKILL.md"), markdown("personal"));
  const service = createSkillsService({ isDesktopRuntime: true });
  const agent = createNodeSkillAdapter({ homeDirectory: home });
  const load = async (name: string) => agent.loadSkill({ name, workingDirectory: home });
  const list = async () => (await service.list({ workspacePath: home })).skills;
  const first = await makeSkill("v1");
  const second = await makeSkill("v2", "demo/SKILL.md");
  for (const pack of [first, second]) await prepareEnterpriseSkill(pack);
  await publish({ skills: { items: [first.skill] } });
  expect((await list()).map((item) => item.name)).toEqual(["demo"]);
  for (const pack of [first, second, first]) {
    await publish({ skills: { items: [pack.skill] } }, ["demo"]);
    expect((await list()).map((item) => item.name)).toEqual(["demo", "enterprise-demo/demo"]);
    const managed = (await list()).find((item) => item.enterprise);
    expect(managed?.enterprise).toEqual({ id: "demo", version: pack.skill.version });
    for (const method of ["copyToCommon", "removeFromCommon", "deleteSkill"] as const) {
      await expect(service[method]({ workspacePath: home, skillId: managed!.id })).rejects.toThrow(
        "企业技能",
      );
    }
    expect((await load("enterprise-demo/demo")).content.trim()).toBe(pack.skill.version);
    expect((await load("demo")).content.trim()).toBe("personal");
  }
  await rm(current);
  await expect(load("enterprise-demo/demo")).rejects.toThrow();
  expect((await list()).map((item) => item.name)).toEqual(["demo"]);
  expect(await readFile(join(user, "SKILL.md"), "utf8")).toContain("personal");
});

it("摘要损坏、越界、缺少入口和依赖异常不会得到可发布版本", async () => {
  const valid = await makeSkill("ok");
  await expect(prepareEnterpriseSkill({ ...valid, bytes: Buffer.from("bad") })).rejects.toThrow();
  await expect(prepareEnterpriseSkill(await makeSkill("invalid", "file.txt"))).rejects.toThrow();
  await expect(
    prepareEnterpriseSkill(await makeSkill("invalid", "SKILL.md", "---\nname: missing\n---")),
  ).rejects.toThrow();
  const bad = await makeSkill("invalid", "aa/SKILL.md");
  bad.bytes = Buffer.from(
    bad.bytes.toString("latin1").replaceAll("aa/SKILL.md", "../SKILL.md"),
    "latin1",
  );
  bad.skill.sha256 = createHash("sha256").update(bad.bytes).digest("hex");
  await expect(prepareEnterpriseSkill(bad)).rejects.toThrow();
  for (const dep of ["missing", "demo"]) {
    expect(() =>
      assertEnterpriseSkillDependencies([{ ...valid.skill, dependencies: [dep] }], ["demo"]),
    ).toThrow();
  }
});

it("企业来源与个人同名共存，凭据只绑定原端点，设置和模型选择消费同一注册表", async () => {
  const { createProviderRuntime } = await import("../src/model-provider/providerRuntime.js");
  const { fileURLToPath } = await import("node:url");
  const personalFilePath = join(root, "provider_config.json");
  const credentials = await createHostCredentials();
  const runtime = createProviderRuntime({
    zcodeBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
    ),
    personalFilePath,
    watch: false,
    personalPollingIntervalMs: false,
    enterpriseCredentials: credentials,
  });
  try {
    const settings = runtime.providerSettings;
    const { providerId: personalId } = await settings.createPersonalProvider({
      providerName: "Team",
    });
    const personalBefore = await readFile(personalFilePath, "utf8");
    const provider = {
      id: personalId,
      name: "Team",
      api: { type: "openai-chat-completions", baseUrl: "https://test.invalid/v1" },
      models: [
        { id: "first", name: "First" },
        { id: "recommended", name: "Recommended" },
      ],
      defaultModel: "recommended",
    };
    await publish({ providers: { items: [provider] } });
    const initial = await settings.refresh("enterprise");
    const enterprise = initial.providers.find((item) => item.enterprise);
    expect(enterprise?.executable).toBe(false);
    expect(initial.providers.filter((item) => item.providerName === "Team")).toHaveLength(2);
    const providerId = enterprise!.providerId;
    expect(providerId).not.toBe(personalId);
    expect((await runtime.modelSelection.getView()).providers).toHaveLength(0);
    const updated = await settings.setEnterpriseProviderCredential(
      providerId,
      "fixture-only",
      initial.revision,
    );
    expect(updated.providers.find((item) => item.enterprise)?.executable).toBe(true);
    const selected = await runtime.modelSelection.getView();
    expect(selected.preferredSelection).toMatchObject({ providerId, modelId: "recommended" });
    expect(JSON.stringify([selected, updated])).not.toContain("fixture-only");
    await expect(settings.deletePersonalProvider(providerId)).rejects.toThrow();
    const cleared = await settings.setEnterpriseProviderCredential(
      providerId,
      null,
      updated.revision,
    );
    expect(cleared.providers.find((item) => item.enterprise)?.executable).toBe(false);
    const beforeMove = await settings.setEnterpriseProviderCredential(
      providerId,
      "fixture-only",
      cleared.revision,
    );
    await publish({
      providers: {
        items: [{ ...provider, api: { ...provider.api, baseUrl: "https://elsewhere.invalid/v1" } }],
      },
    });
    await expect(
      settings.setEnterpriseProviderCredential(providerId, "late", beforeMove.revision),
    ).rejects.toThrow();
    expect(
      (await settings.refresh("enterprise")).providers.find((item) => item.enterprise)?.executable,
    ).toBe(false);
    await rm(current);
    expect((await settings.refresh("enterprise")).providers.map((item) => item.providerId)).toEqual(
      [personalId],
    );
    expect(await readFile(personalFilePath, "utf8")).toBe(personalBefore);
  } finally {
    runtime.dispose();
  }
});

it("单项缓存损坏只影响它和依赖者，同一版本可并发修复", async () => {
  const pack = await makeSkill("recover");
  const items = ["base", "client", "consumer", "independent"].map((id, index) => ({
    ...pack.skill,
    id,
    dependencies: index === 1 ? ["base"] : index === 2 ? ["client"] : [],
  }));
  for (const skill of items) await prepareEnterpriseSkill({ ...pack, skill });
  await publish(
    { skills: { items } },
    items.map((item) => item.id),
  );
  const directory = enterpriseSkillDirectory(root, items[0]!);
  await writeFile(join(directory, "stale.txt"), "old");
  await rm(join(directory, "SKILL.md"));
  const available = async () => (await readEnterpriseSkillRoots(root)).map((skill) => skill.id);
  expect(await available()).toEqual(["independent"]);
  expect(await isEnterpriseSkillInstalled(root, items[0]!)).toBe(false);
  await Promise.all([0, 1].map(() => prepareEnterpriseSkill({ ...pack, skill: items[0]! })));
  expect(await available()).toEqual(items.map((item) => item.id));
  await expect(readFile(join(directory, "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await rm(current);
});

it("退出先于凭据保存进入发布锁时，迟到的保存不得留下已撤回的 Key", async () => {
  const { withFileLock } = await import("@zcode/shared/node");
  const { createProviderRuntime } = await import("../src/model-provider/providerRuntime.js");
  const { fileURLToPath } = await import("node:url");
  const updateMany = vi.fn(async () => true);
  await publish({
    providers: {
      items: [
        {
          id: "race",
          name: "Race",
          api: { type: "openai-responses", baseUrl: "https://test.invalid/v1" },
          models: [{ id: "x", name: "X" }],
        },
      ],
    },
  });
  const runtime = createProviderRuntime({
    zcodeBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
    ),
    personalFilePath: join(root, "race.json"),
    watch: false,
    personalPollingIntervalMs: false,
    enterpriseCredentials: { ...(await createHostCredentials()), updateMany },
  });
  try {
    const settings = runtime.providerSettings;
    const view = await settings.getView();
    const save = () =>
      settings.setEnterpriseProviderCredential(
        view.providers[0]!.providerId,
        "fixture-key",
        view.revision,
      );
    updateMany.mockRejectedValueOnce(new Error("backend revealed fixture-key"));
    await expect(save()).rejects.toThrow("企业模型凭据保存失败");
    updateMany.mockClear();
    let pending: ReturnType<typeof save>;
    await withFileLock(current, async () => {
      pending = save();
      void pending.catch(() => {});
      await rm(current);
    });
    await expect(pending!).rejects.toThrow("刷新");
    expect(updateMany).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});

const enterpriseModel = {
  id: "rotation",
  name: "Rotation",
  api: { type: "openai-responses" as const, baseUrl: "https://test.invalid/v1" },
  models: [{ id: "demo", name: "Demo" }],
};

async function createHostCredentials() {
  const { createCredentialService } = await import("../src/credential/credentialService.js");
  const { createCredentialCipherProvider } =
    await import("../src/credential/providers/credentialCipherProvider.js");
  return createCredentialService({ cipherProvider: createCredentialCipherProvider({ env: {} }) });
}

async function createHostWindow() {
  const { createProviderRuntime } = await import("../src/model-provider/providerRuntime.js");
  const { fileURLToPath } = await import("node:url");
  const credentials = await createHostCredentials();
  const runtime = createProviderRuntime({
    zcodeBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
    ),
    personalFilePath: join(root, "host-window.json"),
    watch: false,
    personalPollingIntervalMs: false,
    enterpriseCredentials: credentials,
  });
  return { runtime, credentials, settings: runtime.providerSettings };
}

it("已配置的凭据被另一窗口替换，刷新前后都拒绝旧表单，竞争只允许一方提交", async () => {
  const { enterpriseProviderCredentialKey } = await import("@zcode/shared/enterprise-node");
  const key = enterpriseProviderCredentialKey(binding, enterpriseModel);
  await publish({ providers: { items: [enterpriseModel] } });
  const a = await createHostWindow();
  const b = await createHostWindow();
  try {
    const first = await a.settings.getView();
    const id = first.providers.find((provider) => provider.enterprise)!.providerId;
    const before = await a.settings.setEnterpriseProviderCredential(
      id,
      "fixture-first",
      first.revision,
    );
    const other = await b.settings.getView();
    const after = await a.settings.setEnterpriseProviderCredential(
      id,
      "fixture-second",
      before.revision,
    );
    expect(after.revision).not.toBe(before.revision);
    await expect(
      b.settings.setEnterpriseProviderCredential(id, null, other.revision),
    ).rejects.toMatchObject({
      code: "enterprise.stale",
      message: "企业模型设置已变化，请刷新后重试",
    });
    const fresh = await b.settings.refresh("enterprise");
    expect(fresh.revision).not.toBe(other.revision);
    expect((await b.settings.refresh("enterprise")).revision).toBe(fresh.revision);
    await expect(
      b.settings.setEnterpriseProviderCredential(id, "fixture-late", other.revision),
    ).rejects.toMatchObject({
      code: "enterprise.stale",
      message: "企业模型设置已变化，请刷新后重试",
    });
    expect((await a.credentials.loadMany([key]))[key]).toBe("fixture-second");
    const persisted = JSON.parse(await readFile(join(root, "credentials.json"), "utf8"));
    const visible = JSON.stringify([
      after,
      fresh,
      a.runtime.registryService.getSnapshot()?.sourceRevisions,
    ]);
    expect(visible).not.toContain("fixture-second");
    expect(visible).not.toContain(persisted[key]);

    const results = await Promise.allSettled([
      a.settings.setEnterpriseProviderCredential(id, "fixture-a", after.revision),
      b.settings.setEnterpriseProviderCredential(id, "fixture-b", fresh.revision),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await a.credentials.loadMany([key]))[key]).toBe(
      results[0]!.status === "fulfilled" ? "fixture-a" : "fixture-b",
    );
  } finally {
    a.runtime.dispose();
    b.runtime.dispose();
    await rm(current);
  }
});

it("另一进程在取得发布锁后替换凭据，凭据文件锁内拒绝迟到写入", async () => {
  const { enterpriseProviderCredentialKey } = await import("@zcode/shared/enterprise-node");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  const key = enterpriseProviderCredentialKey(binding, enterpriseModel);
  await publish({ providers: { items: [enterpriseModel] } });
  const host = await createHostWindow();
  try {
    await host.credentials.updateMany({ [key]: "fixture-before" });
    const view = await host.settings.getView();
    const original = host.credentials.updateMany.bind(host.credentials);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    host.credentials.updateMany = async (...args) => {
      started.resolve();
      await resume.promise;
      return original(...args);
    };
    const pending = host.settings.setEnterpriseProviderCredential(
      view.providers[0]!.providerId,
      "fixture-late",
      view.revision,
    );
    await started.promise;
    try {
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `
        import { createCredentialService } from "./packages/services/src/credential/credentialService.ts";
        import { createCredentialCipherProvider } from "./packages/services/src/credential/providers/credentialCipherProvider.ts";
        const service = createCredentialService({ cipherProvider: createCredentialCipherProvider({ env: {} }) });
        await service.updateMany({ [process.argv[1]]: "fixture-child" });
      `,
          key,
        ],
        {
          cwd: fileURLToPath(new URL("../../../", import.meta.url)),
          env: { ...process.env, ZCODE_CREDENTIALS_FILE: join(root, "credentials.json") },
        },
      );
    } finally {
      resume.resolve();
    }
    await expect(pending).rejects.toThrow("刷新");
    expect((await host.credentials.loadMany([key]))[key]).toBe("fixture-child");
  } finally {
    host.runtime.dispose();
    await rm(current);
  }
}, 15000);

it("单个密文损坏不影响其他企业模型，修复仍需校验记录版本", async () => {
  const { enterpriseProviderCredentialKey } = await import("@zcode/shared/enterprise-node");
  const broken = { ...enterpriseModel, id: "damaged" };
  const anonymous = { ...enterpriseModel, id: "anonymous", credentialMode: "none" };
  const key = enterpriseProviderCredentialKey(binding, enterpriseModel);
  const brokenKey = enterpriseProviderCredentialKey(binding, broken);
  await publish({ providers: { items: [enterpriseModel, broken, anonymous] } });
  const host = await createHostWindow();
  try {
    await host.credentials.updateMany({ [key]: "fixture-valid" });
    const file = join(root, "credentials.json");
    const disk = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...disk, [brokenKey]: "enc:invalid-fixture" }));
    const view = await host.settings.getView();
    const providers = view.providers.filter((item) => item.enterprise);
    expect(providers.map((item) => item.executable)).toEqual([true, false, true]);
    const healthy = host.runtime.registryService.getProvider(providers[0]!.providerId)?.enterprise;
    expect(await healthy?.resolve({ modelId: "demo" })).toEqual({ apiKey: "fixture-valid" });
    const fixed = await host.settings.setEnterpriseProviderCredential(
      providers[1]!.providerId,
      "fixture-repaired",
      view.revision,
    );
    expect(fixed.providers.filter((item) => item.enterprise && item.executable)).toHaveLength(3);
    expect((await host.credentials.loadMany([key]))[key]).toBe("fixture-valid");
  } finally {
    host.runtime.dispose();
    await rm(current);
  }
});

it("本机停用只暂停依赖链，恢复、升级及回滚沿用每个版本的独立选择", async () => {
  const pack = await makeSkill("local-v1");
  const items = ["base", "client", "consumer", "manual", "independent"].map((id) => ({
    ...pack.skill,
    id,
    dependencies:
      id === "client" ? ["base", "base"] : ["consumer", "manual"].includes(id) ? ["client"] : [],
  }));
  for (const skill of items) await prepareEnterpriseSkill({ ...pack, skill });
  const publishItems = (selected: EnterpriseSkill[]) =>
    publish(
      { skills: { items: selected } },
      selected.map((item) => item.id),
    );
  await publishItems(items);
  const service = createSkillsService({ isDesktopRuntime: true });
  const list = async () => (await service.list({ workspacePath: home })).skills;
  const find = async (id: string) => (await list()).find((item) => item.enterprise?.id === id);
  const toggle = async (id: string, enabled: boolean) =>
    service.setEnabled({ workspacePath: home, skillId: (await find(id))!.id, enabled });
  const active = async () =>
    (await list())
      .filter((item) => item.enterprise && item.enabled)
      .map((item) => item.enterprise!.id);
  const configPath = join(home, ".openzwork", "cli", "config.json");
  const before = await readFile(current, "utf8");
  await toggle("base", false);
  expect(await active()).toEqual(["independent"]);
  expect((await find("client"))?.enterprise?.dependencyBlocked).toBe(true);
  expect((await find("consumer"))?.enterprise?.dependencyBlocked).toBe(true);
  expect((await find("base"))?.enterprise?.dependencyBlocked).toBeUndefined();
  expect(Object.keys(JSON.parse(await readFile(configPath, "utf8")).skills)).toHaveLength(1);
  await toggle("manual", false);
  await toggle("base", true);
  expect(await active()).toEqual(["base", "client", "consumer", "independent"]);
  expect(await readFile(current, "utf8")).toBe(before);
  await toggle("base", false);
  const next = await makeSkill("local-v2");
  const updated = { ...next.skill, id: "base" };
  await prepareEnterpriseSkill({ ...next, skill: updated });
  await publishItems([updated, ...items.slice(1)]);
  expect(await active()).toEqual(["base", "client", "consumer", "independent"]);
  await publishItems(items);
  expect(await active()).toEqual(["independent"]);
  await toggle("base", true);
  await publishItems([{ ...items[0]!, enabled: false }, ...items.slice(1)]);
  expect(await active()).toEqual(["independent"]);
  expect(await find("base")).toBeUndefined();
  await publishItems(items);
  await rm(join(enterpriseSkillDirectory(root, items[0]!), "SKILL.md"));
  expect(await active()).toEqual(["independent"]);
  await prepareEnterpriseSkill({ ...pack, skill: items[0]! });
  expect(await active()).toEqual(["base", "client", "consumer", "independent"]);
  await rm(current);
});
