import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotConfig, BotsConfigFile } from "@zcode/shared";
import {
  buildBotCredentialKey,
  buildBotWebhookSecretKey,
  createDefaultBotCommands,
} from "../src/bots/config.js";
import { createBotsService } from "../src/bots/botsService.js";
import { BotsRepo } from "../src/bots/repo.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

const bot: BotConfig = {
  id: "example",
  name: "Example",
  provider: "feishu",
  enabled: true,
  credentialRef: "example-ref",
  allowedWorkspaces: ["A", "B"],
  allowedCommands: createDefaultBotCommands(),
  currentOptions: {},
  replyMode: "streaming_card",
};
const config: BotsConfigFile = { version: 3, bots: [bot] };
let root: string;
const saveCredential = vi.fn(async (_key: string, _value: string) => {});
let repo: BotsRepo;
let service: ReturnType<typeof createBotsService>;

function createHost(repo: BotsRepo, secrets?: Map<string, string>) {
  return createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: {
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
      load: async (key) => secrets?.get(key) ?? null,
      save: secrets
        ? async (key, value) => {
            secrets.set(key, value);
          }
        : saveCredential,
      delete: async (key) => {
        secrets?.delete(key);
      },
    },
    projectService: { readProjects: vi.fn(), readTree: vi.fn(), prepareSession: vi.fn() },
    modelSelectionService: { getView: vi.fn() },
    zcodeTaskService: {} as IZCodeTaskService,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "openzwork-bot-bind-"));
  setDataBaseDir(root);
  repo = new BotsRepo();
  await repo.writeConfig(config);
  service = createHost(repo);
});

afterEach(async () => {
  await service?.disposeAllAndWait();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

const actor = {
  botId: bot.id,
  provider: bot.provider,
  chatType: "private",
  providerUserId: "fixture-user",
} as const;

// OW-P060：用两个 Repo 访问同一个临时数据根，覆盖窗口间的撤销与配置锁。
it.each([
  ["停用", [{ ...bot, enabled: false }]],
  ["删除", []],
  ["更换渠道", [{ ...bot, provider: "lark" }]],
  ["更换 App ID", [{ ...bot, feishuAppId: "other-app" }]],
  ["更换凭据引用", [{ ...bot, credentialRef: "other-ref" }]],
  ["变更绑定用户", [{ ...bot, providerUserId: "other-user" }]],
  ["收紧工作区", [{ ...bot, allowedWorkspaces: ["A"] }]],
] satisfies [string, BotConfig[]][])(
  "另一个窗口%s后再恢复，旧授权仍然失效",
  async (_name, bots) => {
    const grant = await repo.prepareBindCode(bot.id);
    const other = new BotsRepo();
    await other.writeConfig({ ...config, bots });
    await other.writeConfig(config);
    const fresh = await other.prepareBindCode(bot.id);
    expect(fresh.generation).not.toBe(grant.generation);
    const bind = vi.fn();
    expect(await repo.commitBinding(bot.id, grant, bind)).toBeUndefined();
    expect(bind).not.toHaveBeenCalled();
    expect(await repo.readConfig()).toEqual(config);
  },
);

it("确认绑定只写此机器人的当前配置，保留改名、另一个机器人和显式子集", async () => {
  const { code } = await service.createBindCode({ botId: bot.id, allowedWorkspaces: ["B"] });
  const peer = { ...bot, id: "peer", credentialRef: "peer-ref" };
  const renamed = { ...bot, name: "Renamed", allowedWorkspaces: ["B", "A"] };
  await new BotsRepo().writeConfig({ version: 3, bots: [renamed, peer] });
  await service.handleInboundMessage({ botId: bot.id, actor, text: `/bind ${code}` });
  expect((await repo.readConfig()).bots).toEqual([
    {
      ...renamed,
      providerUserId: actor.providerUserId,
      allowedWorkspaces: ["B"],
    },
    peer,
  ]);
});

it("省略范围时沿用已保存的权限，过宽的请求和停用状态不能签发", async () => {
  await expect(service.createBindCode({ botId: bot.id, allowedWorkspaces: ["*"] })).rejects.toThrow(
    /workspace/i,
  );
  await expect(service.createBindCode({ botId: bot.id, allowedWorkspaces: [] })).rejects.toThrow(
    /workspace/i,
  );
  const { code } = await service.createBindCode({ botId: bot.id });
  await service.handleInboundMessage({ botId: bot.id, actor, text: `/bind ${code}` });
  expect((await repo.readConfig()).bots[0]).toMatchObject({
    providerUserId: actor.providerUserId,
    allowedWorkspaces: ["A", "B"],
  });
  await repo.writeConfig({ ...config, bots: [{ ...bot, enabled: false }] });
  await expect(service.createBindCode({ botId: bot.id })).rejects.toThrow(/enable/i);
});

it("收窄范围后由签发 Host 拒绝原码，用户可按当前范围重新绑定", async () => {
  const first = await service.createBindCode({ botId: bot.id });
  const restricted = { ...config, bots: [{ ...bot, allowedWorkspaces: ["A"] }] };
  await new BotsRepo().writeConfig(restricted);
  const request = (code: string) =>
    service.handleInboundMessage({ botId: bot.id, actor, text: `/bind ${code}` });
  expect((await request(first.code))[0]?.text).toMatch(/无效|invalid/i);
  expect(await repo.readConfig()).toEqual(restricted);
  const fresh = await service.createBindCode({ botId: bot.id });
  await request(fresh.code);
  expect((await repo.readConfig()).bots[0]).toMatchObject({
    providerUserId: actor.providerUserId,
    allowedWorkspaces: ["A"],
  });
});

it("两个窗口并发确认同一代授权，配置只提交一次", async () => {
  const other = new BotsRepo();
  const first = await repo.prepareBindCode(bot.id);
  const second = await other.prepareBindCode(bot.id);
  const bind = vi.fn((_config: BotsConfigFile, current: BotConfig) => ({
    ...current,
    providerUserId: actor.providerUserId,
  }));
  const changes = await Promise.all([
    repo.commitBinding(bot.id, first, bind),
    other.commitBinding(bot.id, second, bind),
  ]);
  expect(changes.filter(Boolean)).toHaveLength(1);
  expect(bind).toHaveBeenCalledOnce();
});

// OW-P076：在凭据写入处暂停一个保存，确定性地让另一个修改先提交。
function pauseCredentialSave() {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  saveCredential.mockImplementationOnce(async () => {
    paused.resolve();
    await resume.promise;
  });
  return { paused, resume };
}

it("并发保存只更新目标机器人，旧授权按实际变更撤销", async () => {
  const first = await repo.prepareBindCode(bot.id);
  const { paused, resume } = pauseCredentialSave();
  const peer = { ...bot, id: "peer", enabled: false, credentialRef: "peer-ref" };
  const saving = service.saveBot({ bot: peer, webhookSecretValue: "fixture" });
  await paused.promise;
  try {
    await service.saveBot({ bot: { ...bot, allowedWorkspaces: ["A"] } });
  } finally {
    resume.resolve();
  }
  await saving;
  const saved = await new BotsRepo().readConfig();
  expect(saved.bots.map((item) => item.id).sort()).toEqual([bot.id, peer.id]);
  expect(saved.bots.find((item) => item.id === bot.id)?.allowedWorkspaces).toEqual(["A"]);
  expect((await repo.prepareBindCode(bot.id)).generation).not.toBe(first.generation);
});

it("恢复过程中拒绝保存，恢复结束后允许保存", async () => {
  const pending = Promise.withResolvers<void>();
  vi.spyOn(repo, "recoverStorage").mockReturnValueOnce(pending.promise);
  const recovery = service.recoverStorage([]);
  const saving = expect(
    service.saveBot({ bot: { ...bot, id: "peer", enabled: false } }),
  ).rejects.toThrow(/recover/i);
  pending.resolve();
  await recovery;
  await saving;
  expect(await repo.readConfig()).toEqual(config);
  await service.saveBot({ bot: { ...bot, id: "peer", enabled: false } });
  expect((await repo.readConfig()).bots).toHaveLength(2);
});

it("回调失败日志保留渠道和机器人，不记录用户 ID 和异常中的私聊正文", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    vi.spyOn(service, "handleInboundMessage").mockRejectedValueOnce(
      new Error("fixture-user /bind PRIVATE"),
    );
    await service.handleProviderCallback("webhook", {
      botId: "absent",
      userId: "fixture-user",
      text: "/bind PRIVATE",
    });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("provider callback failed provider=webhook bot=absent");
    expect(logged).not.toMatch(/fixture-user|PRIVATE/);
  } finally {
    warn.mockRestore();
  }
});

it("两个 Host 同时保存相同绑定用户时仅允许一个成功", async () => {
  const peer = createHost(new BotsRepo());
  try {
    const candidate = {
      ...bot,
      provider: "webhook" as const,
      providerUserId: actor.providerUserId,
    };
    const outcomes = await Promise.allSettled([
      service.saveBot({ bot: { ...candidate, id: "first" } }),
      peer.saveBot({ bot: { ...candidate, id: "second" } }),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((result) => result.status === "rejected")?.reason.message).toMatch(
      /provider user already exists/,
    );
    expect((await repo.readConfig()).bots).toHaveLength(2);
  } finally {
    await peer.disposeAllAndWait();
  }
});

it("恢复前开始的保存迟到时，不能把旧草稿写入已恢复的配置", async () => {
  const { paused, resume } = pauseCredentialSave();
  const saving = service.saveBot({
    bot: { ...bot, id: "stale", enabled: false },
    webhookSecretValue: "fixture",
  });
  await paused.promise;
  vi.spyOn(repo, "recoverStorage").mockResolvedValueOnce();
  try {
    await service.recoverStorage([]);
  } finally {
    resume.resolve();
  }
  await expect(saving).rejects.toThrow(/recover/i);
  expect(await repo.readConfig()).toEqual(config);
});

it.each(["deleteBot", "removeBotSecret"] as const)(
  "OW-P076 %s 不覆盖另一窗口刚保存的独立 Bot",
  async (action) => {
    const other = new BotsRepo();
    const sibling = {
      ...bot,
      id: "sibling",
      name: "before",
      enabled: false,
      credentialRef: undefined,
    };
    await repo.writeConfig({ ...config, bots: [bot, sibling] });
    await service.listBots();
    const update = repo.updateConfig.bind(repo);
    vi.spyOn(repo, "updateConfig").mockImplementationOnce(async (mutate) => {
      await other.updateConfig((current) => ({
        ...current,
        bots: current.bots.map((item) =>
          item.id === sibling.id ? { ...item, name: "after" } : item,
        ),
      }));
      return update(mutate);
    });
    await service[action](bot.id);
    expect((await other.readConfig()).bots.find((item) => item.id === sibling.id)?.name).toBe(
      "after",
    );
  },
);

it("OW-P076 旧表单改名只合并名称，不能恢复已清除的凭据或已删除的机器人", async () => {
  const other = createHost(new BotsRepo());
  try {
    const previous = (await other.listBots())[0]!;
    await service.removeBotSecret(bot.id);
    const renamed = await other.saveBot({ previous, bot: { ...previous, name: "renamed" } });
    expect(renamed.credentialRef).toBeUndefined();
    expect(renamed.name).toBe("renamed");
    await expect(
      other.saveBot({ previous, bot: { ...previous, name: "conflict" } }),
    ).rejects.toThrow(/changed/i);
    await service.deleteBot(bot.id);
    await expect(
      other.saveBot({ previous: renamed, bot: { ...renamed, name: "late" } }),
    ).rejects.toThrow(/changed/i);
    expect((await repo.readConfig()).bots).toEqual([]);
  } finally {
    await other.disposeAllAndWait();
  }
});

it("OW-P076 另一窗口改名保留新授权，重复创建不能覆盖现有条目", async () => {
  const previous = (await service.listBots())[0]!;
  await repo.writeConfig({ version: 3, bots: [{ ...previous, allowedWorkspaces: ["A"] }] });
  const saved = await service.saveBot({ previous, bot: { ...previous, name: "updated" } });
  expect(saved.allowedWorkspaces).toEqual(["A"]);
  await expect(service.saveBot({ previous: null, bot: previous })).rejects.toThrow(/changed/i);
});

it.each(["invalid", "write", "second-key", "success"])(
  "OW-P076 更换凭据与配置保持一致（%s）",
  async (scenario) => {
    const secrets = new Map<string, string>();
    const api = createHost(repo, secrets);
    try {
      const previous = await api.saveBot({
        previous: null,
        bot: {
          ...bot,
          id: "local",
          provider: "webhook",
          enabled: false,
          credentialRef: undefined,
        },
        credentialValue: "original",
        webhookSecretValue: "first",
      });
      const original = new Map(secrets);
      const candidate = { ...previous, name: "changed" };
      if (scenario === "invalid") {
        candidate.enabled = true;
        candidate.providerUserId = "existing";
        await repo.writeConfig({
          version: 3,
          bots: [
            previous,
            { ...candidate, id: "other", credentialRef: undefined, webhookSecretRef: undefined },
          ],
        });
      }
      if (scenario === "write")
        vi.spyOn(repo, "updateConfig").mockRejectedValueOnce(new Error("write failed"));
      if (scenario === "second-key") {
        const set = secrets.set.bind(secrets);
        vi.spyOn(secrets, "set").mockImplementation((key, value) => {
          if (value === "second") throw new Error("key failed");
          return set(key, value);
        });
      }
      const save = api.saveBot({
        previous,
        bot: candidate,
        credentialValue: "replacement",
        webhookSecretValue: "second",
      });
      if (scenario === "success") {
        const updated = await save;
        expect(secrets.get(updated.credentialRef!)).toBe("replacement");
        expect(secrets.get(updated.webhookSecretRef!)).toBe("second");
        expect(secrets.size).toBe(2);
        expect(
          (await repo.readConfig()).bots.find((item) => item.id === previous.id),
        ).toMatchObject({ name: "changed", credentialRef: updated.credentialRef });
      } else {
        await expect(save).rejects.toThrow(/already exists|write failed|key failed/);
        expect(new Map(secrets)).toEqual(original);
        expect((await repo.readConfig()).bots.find((item) => item.id === previous.id)).toEqual(
          previous,
        );
      }
    } finally {
      await api.disposeAllAndWait();
    }
  },
);

it.each(["bot-config.v3.json", "bot-state.v3.json"])(
  "OW-P076 另一 Host 重建 %s 后拒绝旧保存",
  async (file) => {
    const peer = createHost(new BotsRepo());
    const previous = (await service.listBots())[0]!;
    const { paused, resume } = pauseCredentialSave();
    const saving = service.saveBot({
      previous,
      bot: { ...previous, name: "stale" },
      webhookSecretValue: "fixture",
    });
    try {
      await paused.promise;
      await writeFile(join(getAppConfigDir(), file), "{invalid");
      const issues = await peer.getStorageIssues();
      expect(issues).toHaveLength(1);
      await peer.recoverStorage(issues);
      resume.resolve();
      await expect(saving).rejects.toThrow(/recover|changed/i);
      const restored = await repo.readConfig();
      expect(restored.bots.map((item) => item.name)).toEqual(
        file.includes("config") ? [] : [bot.name],
      );
      await peer.saveBot({
        previous: null,
        bot: { ...bot, id: "fresh", enabled: false, credentialRef: undefined },
      });
    } finally {
      resume.resolve();
      await peer.disposeAllAndWait();
    }
  },
);

// OW-P076：先暂停清理，在另一 Host 重新写入同一 Bot。
for (const action of ["removeBotSecret", "deleteBot"] as const) {
  it.each(["original", "replacement"])(
    `OW-P076 ${action} 的旧清理不能删除另一窗口保存的凭据（%s）`,
    async (value) => {
      const secrets = new Map<string, string>();
      const first = createHost(repo, secrets);
      const peer = createHost(new BotsRepo(), secrets);
      const target = {
        ...bot,
        provider: "weixin" as const,
        enabled: false,
        credentialRef: undefined,
      };
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      try {
        await first.saveBot({
          bot: target,
          credentialValue: "original",
          webhookSecretValue: "original",
        });
        await peer.listBots();
        const update = repo.updateContext.bind(repo);
        vi.spyOn(repo, "updateContext").mockImplementationOnce(async (...args) => {
          paused.resolve();
          await resume.promise;
          return update(...args);
        });
        const clearing = first[action](bot.id);
        await paused.promise;
        const saving = peer.saveBot({
          bot: target,
          credentialValue: value,
          webhookSecretValue: value,
        });
        // 独立 Bot 可以在清理暂停时完成，不能用全局串行队列或延迟掩盖交错。
        await peer.saveBot({ bot: { ...target, id: "another", name: "Another" } });
        resume.resolve();
        await Promise.all([clearing, saving]);
        const saved = (await repo.readConfig()).bots.find((item) => item.id === bot.id);
        expect(saved?.credentialRef).toBe(buildBotCredentialKey(bot.id));
        expect(saved?.webhookSecretRef).toBe(buildBotWebhookSecretKey(bot.id));
        expect(secrets.get(saved!.credentialRef!)).toBe(value);
        expect(secrets.get(saved!.webhookSecretRef!)).toBe(value);
      } finally {
        resume.resolve();
        await Promise.all([first.disposeAllAndWait(), peer.disposeAllAndWait()]);
      }
    },
  );
}
