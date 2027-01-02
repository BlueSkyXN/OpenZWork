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
    // OW-P110：重新启用时配置仓分配接收代次。拒绝旧授权后，连同这一次分配的值都应原样保留。
    const restored = await other.writeConfig(config);
    expect(restored).toEqual(
      bots[0]?.enabled === false
        ? { ...config, bots: [{ ...bot, inboundGeneration: expect.stringMatching(/\S/u) }] }
        : config,
    );
    const fresh = await other.prepareBindCode(bot.id);
    expect(fresh.generation).not.toBe(grant.generation);
    const bind = vi.fn();
    expect(await repo.commitBinding(bot.id, grant, bind)).toBeUndefined();
    expect(bind).not.toHaveBeenCalled();
    expect(await repo.readConfig()).toEqual(restored);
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

// 新键沿用原命名空间，后缀隔离同一 Bot 的不同保存。历史固定键仍可读。
const versionedKey = (base: string) => expect.stringMatching(new RegExp(`^${base}:[0-9a-f-]{36}$`));

// OpenZWork(OZ-C005)：在第一次读取和迁移之间让另一 Host 保存，旧凭据可能仅本端可读。
it.each(["replace", "delete", "edit"])("启动迁移不能覆盖另一 Host 的修改（%s）", async (action) => {
  const legacyKey = `bot:${bot.id}:credential`;
  const legacy = { ...bot, enabled: false, provider: "webhook" as const, credentialRef: legacyKey };
  const secrets = new Map([[legacyKey, "earlier"]]);
  await repo.writeConfig({ version: 3, bots: [legacy] });
  const peerSecrets = new Map<string, string>();
  const peer = createHost(new BotsRepo(), peerSecrets);
  const migrating = createHost(repo, secrets);
  try {
    // 另一端无法读取这个来源的旧凭据，仍可编辑或删除该条目。
    await peer.listBots();
    const read = repo.readConfig.bind(repo);
    vi.spyOn(repo, "readConfig").mockImplementationOnce(async () => {
      const snapshot = await read();
      if (action === "delete") await peer.deleteBot(bot.id);
      else
        await peer.saveBot({
          previous: legacy,
          bot: { ...legacy, name: "Updated", allowedWorkspaces: ["B"] },
          credentialValue: action === "replace" ? "new" : undefined,
        });
      return snapshot;
    });
    const result = await migrating.listBots();
    if (action === "delete") {
      expect(result).toEqual([]);
    } else {
      expect(result[0]).toMatchObject({ name: "Updated", allowedWorkspaces: ["B"] });
      if (action === "edit") {
        expect(result[0]?.credentialRef).toEqual(versionedKey(buildBotCredentialKey(bot.id)));
        expect(secrets.get(result[0]!.credentialRef!)).toBe("earlier");
      } else {
        expect(peerSecrets.get(result[0]!.credentialRef!)).toBe("new");
        expect([...secrets.keys()]).toEqual([legacyKey]);
      }
    }
  } finally {
    await Promise.all([peer.disposeAllAndWait(), migrating.disposeAllAndWait()]);
  }
});

it("启动迁移提交凭据引用时保留另一 Host 刚添加的 Bot 和授权", async () => {
  const legacyKey = `bot:${bot.id}:credential`;
  const legacy = { ...bot, credentialRef: legacyKey };
  await repo.writeConfig({ version: 3, bots: [legacy] });
  const migrating = createHost(repo, new Map([[legacyKey, "earlier"]]));
  const peer = new BotsRepo();
  try {
    const update = repo.updateConfig.bind(repo);
    vi.spyOn(repo, "updateConfig").mockImplementationOnce(async (...args) => {
      await peer.updateConfig((current) => ({
        ...current,
        bots: [
          { ...legacy, allowedWorkspaces: ["B"] },
          { ...bot, id: "peer" },
        ],
      }));
      return update(...args);
    });
    const result = await migrating.listBots();
    expect(result).toEqual([
      {
        ...legacy,
        allowedWorkspaces: ["B"],
        credentialRef: versionedKey(buildBotCredentialKey(bot.id)),
      },
      { ...bot, id: "peer" },
    ]);
  } finally {
    await migrating.disposeAllAndWait();
  }
});

it("迁移复制后引用被整份配置替换，保留现有引用和旧键供重试", async () => {
  const legacyKey = `bot:${bot.id}:webhook-secret`;
  const secrets = new Map([[legacyKey, "earlier"]]);
  await repo.writeConfig({ version: 3, bots: [{ ...bot, webhookSecretRef: legacyKey }] });
  const migrating = createHost(repo, secrets);
  const replacement = { ...bot, webhookSecretRef: "replacement" };
  try {
    const update = repo.updateConfig.bind(repo);
    vi.spyOn(repo, "updateConfig").mockImplementationOnce(async (...args) => {
      expect([...secrets]).toContainEqual([
        versionedKey(buildBotWebhookSecretKey(bot.id)),
        "earlier",
      ]);
      await new BotsRepo().writeConfig({ version: 3, bots: [replacement] });
      return update(...args);
    });
    await expect(migrating.listBots()).rejects.toThrow(/changed/i);
    expect([...secrets]).toEqual([[legacyKey, "earlier"]]);
    expect(await migrating.listBots()).toEqual([replacement]);
  } finally {
    await migrating.disposeAllAndWait();
  }
});

// OW-P076：配置已提交，上下文还未失效时，另一 Host 可先更新游标或完成损坏恢复。
it.each(["progress", "recovery"])("更新绑定时保留另一 Host 的状态（%s）", async (action) => {
  const peer = new BotsRepo();
  const context = {
    botId: bot.id,
    workspacePath: "/fixture",
    mode: "draft" as const,
    activeTaskId: null,
    privateBindingId: "before",
    updatedAt: 1,
  };
  await repo.writeState({ version: 3, bots: { [bot.id]: context } });
  const update = repo.updateConfig.bind(repo);
  vi.spyOn(repo, "updateConfig").mockImplementationOnce(async (...args) => {
    const change = await update(...args);
    if (action === "recovery") {
      await writeFile(join(getAppConfigDir(), "bot-state.v3.json"), "{invalid");
      await peer.recoverStorage(await peer.getStorageIssues());
    } else {
      await peer.updateContext(bot.id, () => ({ ...context, telegramOffset: 42 }));
    }
    await peer.updateContext("peer", () => ({ ...context, botId: "peer", telegramOffset: 100 }));
    return change;
  });
  await service.saveBot({ previous: bot, bot: { ...bot, enabled: false } });
  const { bots } = await peer.readState();
  if (action === "recovery") expect(bots[bot.id]).toBeUndefined();
  else {
    expect(bots[bot.id]?.privateBindingId).not.toBe("before");
    expect(bots[bot.id]?.telegramOffset).toBe(42);
  }
  expect(bots.peer?.telegramOffset).toBe(100);
});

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

it("OW-P076 保留已更新的群授权，同时撤销仍属于旧用户的群授权", async () => {
  const peer = new BotsRepo();
  const context = {
    botId: bot.id,
    workspacePath: "/fixture",
    mode: "draft" as const,
    activeTaskId: null,
    updatedAt: 1,
    group: {
      chatId: "old",
      name: "Fixture",
      enabled: true,
      ownerId: "former",
      authorizationId: "previous",
      taskIds: [],
      currentOptions: {},
    },
  };
  const bound = { ...bot, providerUserId: "current" };
  await repo.writeConfig({ version: 3, bots: [bound] });
  await repo.writeState({
    version: 3,
    bots: { old: context, renewed: { ...context, group: { ...context.group, chatId: "renewed" } } },
  });
  const update = repo.updateConfig.bind(repo);
  vi.spyOn(repo, "updateConfig").mockImplementationOnce(async (...args) => {
    const change = await update(...args);
    await peer.updateContext("renewed", (latest) => ({
      ...latest!,
      group: { ...latest!.group!, ownerId: "current", authorizationId: "new" },
    }));
    return change;
  });
  await service.saveBot({ previous: bound, bot: { ...bound, name: "renamed" } });
  const { bots } = await peer.readState();
  expect(bots.old?.group?.enabled).toBe(false);
  expect(bots.renewed?.group).toMatchObject({ enabled: true, authorizationId: "new" });
});

it.each(["deleteBot", "removeBotSecret"] as const)(
  "OW-P076 %s 的迟到清理不删除另一 Host 重建后的上下文",
  async (action) => {
    const peer = new BotsRepo();
    const update = repo.updateContext.bind(repo);
    vi.spyOn(repo, "updateContext").mockImplementationOnce(async (...args) => {
      await writeFile(join(getAppConfigDir(), "bot-state.v3.json"), "{invalid");
      await peer.recoverStorage(await peer.getStorageIssues());
      await peer.updateContext(bot.id, () => ({
        botId: bot.id,
        workspacePath: "/fixture",
        mode: "draft",
        activeTaskId: null,
        privateBindingId: "new",
        updatedAt: 2,
      }));
      return update(...args);
    });
    await service[action](bot.id);
    expect((await peer.readState()).bots[bot.id]?.privateBindingId).toBe("new");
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
        expect(saved?.credentialRef).toEqual(versionedKey(buildBotCredentialKey(bot.id)));
        expect(saved?.webhookSecretRef).toEqual(versionedKey(buildBotWebhookSecretKey(bot.id)));
        expect(secrets.get(saved!.credentialRef!)).toBe(value);
        expect(secrets.get(saved!.webhookSecretRef!)).toBe(value);
      } finally {
        resume.resolve();
        await Promise.all([first.disposeAllAndWait(), peer.disposeAllAndWait()]);
      }
    },
  );
}

// OW-P076：旧配置或整份导入可让多个停用的 Bot 引用同一键，删除单项不应影响其他配置。
it.each(["deleteBot", "removeBotSecret"] as const)(
  "OW-P076 %s 保留仍在使用的凭据和 Webhook 密钥，最后一个引用移除后才清理",
  async (action) => {
    const secrets = new Map<string, string>();
    const first = createHost(repo, secrets);
    const peer = createHost(new BotsRepo(), secrets);
    try {
      const initial = await first.saveBot({
        previous: null,
        bot: {
          ...bot,
          id: "primary",
          provider: "webhook",
          enabled: false,
          credentialRef: undefined,
        },
        credentialValue: "fixture",
        webhookSecretValue: "hook",
      });
      const sibling = { ...initial, id: "sibling" };
      await first.saveConfig({ version: 3, bots: [initial, sibling] });
      await peer[action](initial.id);
      expect((await first.listBots()).find((item) => item.id === sibling.id)).toEqual(sibling);
      expect(secrets.get(sibling.credentialRef!)).toBe("fixture");
      expect(secrets.get(sibling.webhookSecretRef!)).toBe("hook");
      await first[action](sibling.id);
      expect(secrets.size).toBe(0);
    } finally {
      await Promise.all([first.disposeAllAndWait(), peer.disposeAllAndWait()]);
    }
  },
);

// OpenZWork(OZ-C005)：迁移所用的旧键和目标键都可能仍有其他使用者。
it("旧键迁移避开已占用的目标，保留其他 Bot 仍在使用的旧键", async () => {
  const old = {
    ...bot,
    enabled: false,
    credentialRef: `bot:${bot.id}:credential`,
    webhookSecretRef: `bot:${bot.id}:webhook-secret`,
  };
  const shared = { ...old, id: "shared" };
  const occupied = {
    ...old,
    id: "other",
    credentialRef: buildBotCredentialKey(bot.id),
    webhookSecretRef: buildBotWebhookSecretKey(bot.id),
  };
  const original = new Map([
    [old.credentialRef, "first"],
    [old.webhookSecretRef, "hook"],
    [occupied.credentialRef, "other"],
    [occupied.webhookSecretRef, "other-hook"],
  ]);
  const secrets = new Map(original);
  const host = createHost(repo, secrets);
  try {
    await repo.writeConfig({ version: 3, bots: [old, shared, occupied] });
    const [updated, second, third] = await host.listBots();
    expect(second).toEqual(shared);
    expect(third).toEqual(occupied);
    for (const [key, value] of original) expect(secrets.get(key)).toBe(value);
    expect(updated?.credentialRef).not.toBe(old.credentialRef);
    expect(updated?.webhookSecretRef).not.toBe(old.webhookSecretRef);
    expect(secrets.get(updated!.credentialRef!)).toBe("first");
    expect(secrets.get(updated!.webhookSecretRef!)).toBe("hook");
  } finally {
    await host.disposeAllAndWait();
  }
});

// OW-P076：最后一位使用旧键的 Bot 清理期间，原 Bot 可以独立重存，不能复用待删键。
it("删除最后一个共享引用时，另一 Host 刚重存的凭据仍可使用", async () => {
  const original = {
    ...bot,
    enabled: false,
    provider: "webhook" as const,
    credentialRef: buildBotCredentialKey(bot.id),
    webhookSecretRef: buildBotWebhookSecretKey(bot.id),
  };
  const secrets = new Map([
    [original.credentialRef, "before"],
    [original.webhookSecretRef, "old-hook"],
  ]);
  const peerRepo = new BotsRepo();
  const first = createHost(repo, secrets);
  const peer = createHost(peerRepo, secrets);
  try {
    await repo.writeConfig({ version: 3, bots: [original, { ...original, id: "sibling" }] });
    const cleared = await first.removeBotSecret(original.id);
    const update = peerRepo.updateContext.bind(peerRepo);
    vi.spyOn(peerRepo, "updateContext").mockImplementationOnce(async (...args) => {
      await first.saveBot({
        previous: cleared,
        bot: cleared,
        credentialValue: "after",
        webhookSecretValue: "new-hook",
      });
      return update(...args);
    });
    await peer.deleteBot("sibling");
    const [latest] = await first.listBots();
    expect(secrets.get(latest!.credentialRef!)).toBe("after");
    expect(secrets.get(latest!.webhookSecretRef!)).toBe("new-hook");
    expect(secrets.has(original.credentialRef)).toBe(false);
    expect(secrets.has(original.webhookSecretRef)).toBe(false);
    await expect(
      first.saveBot({ previous: original, bot: original, credentialValue: "stale" }),
    ).rejects.toThrow(/changed/i);
  } finally {
    await Promise.all([first.disposeAllAndWait(), peer.disposeAllAndWait()]);
  }
});

// OW-P132：webhook 密钥不可读时失败关闭、外部 JSON 不可传入宿主机 localPath、桌面端启用 bindingBridge 时可签发绑定码。
it("OW-P132：桌面端启用 bindingBridge 时 webhook 机器人仍可本机签发并完成绑定", async () => {
  const { createBotBindingBridge } = await import("../src/bot-bind-routing/index.js");
  const webhookBot: BotConfig = {
    ...bot,
    id: "hook-1",
    provider: "webhook",
    credentialRef: undefined,
    providerUserId: undefined,
    allowedWorkspaces: ["A"],
  };
  await repo.writeConfig({ version: 3, bots: [webhookBot] });
  const bridge = createBotBindingBridge(() => {});
  const desktopHost = createBotsService({
    repo,
    bindingBridge: bridge,
    runStartupBackgroundTasks: false,
    credentialService: {
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
      load: async () => null,
      save: saveCredential,
      delete: async () => {},
    },
    projectService: { readProjects: vi.fn(), readTree: vi.fn(), prepareSession: vi.fn() },
    modelSelectionService: { getView: vi.fn() },
    zcodeTaskService: {} as IZCodeTaskService,
  });
  try {
    const { code } = await desktopHost.createBindCode({ botId: webhookBot.id });
    expect(code).toMatch(/\S/u);
    await desktopHost.handleInboundMessage({
      botId: webhookBot.id,
      actor: {
        botId: webhookBot.id,
        provider: "webhook",
        chatType: "private",
        providerUserId: "hook-user",
      },
      text: `/bind ${code}`,
    });
    expect((await repo.readConfig()).bots[0]).toMatchObject({
      id: webhookBot.id,
      providerUserId: "hook-user",
    });
  } finally {
    await desktopHost.disposeAllAndWait();
  }
});

it("OW-P132：webhook 与飞书配置 webhookSecretRef 但凭据不可读时失败关闭", async () => {
  const webhookBot: BotConfig = {
    ...bot,
    id: "hook-secret",
    provider: "webhook",
    credentialRef: undefined,
    webhookSecretRef: "missing-webhook-secret",
  };
  const feishuBot: BotConfig = {
    ...bot,
    id: "feishu-secret",
    provider: "feishu",
    credentialRef: undefined,
    webhookSecretRef: "missing-feishu-token",
  };
  await repo.writeConfig({ version: 3, bots: [webhookBot, feishuBot] });
  const secretHost = createHost(repo, new Map());
  try {
    const handleInbound = vi.spyOn(secretHost, "handleInboundMessage");
    const hookReplies = await secretHost.handleProviderCallback("webhook", {
      botId: webhookBot.id,
      userId: "u1",
      text: "/help",
      webhookSecret: "anything",
    });
    expect(hookReplies).toHaveLength(1);
    expect(hookReplies[0]?.text).toMatch(/密钥|secret/i);

    const feishuResponse = await secretHost.handleProviderCallbackResponse("feishu", {
      header: { event_type: "im.message.receive_v1", token: "anything" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "om_1",
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "/help" }),
        },
      },
      botId: feishuBot.id,
    });
    expect(feishuResponse.ok).toBe(false);
    expect(feishuResponse.status).toBe(401);
    expect(handleInbound).not.toHaveBeenCalled();
  } finally {
    await secretHost.disposeAllAndWait();
  }
});

it("OW-P132：webhook JSON 附件忽略外部传入的宿主机 localPath", async () => {
  const { createWebhookBotProvider } = await import("../src/bots/providers/webhookProvider.js");
  const adapter = createWebhookBotProvider({ loadCredential: async () => null });
  const parsed = adapter.parseCallback({
    botId: "hook-1",
    userId: "u1",
    text: "inspect",
    attachments: [
      {
        id: "att-1",
        kind: "file",
        filename: "passwd",
        localPath: "/etc/passwd",
        dataBase64: Buffer.from("safe").toString("base64"),
      },
    ],
  });
  expect(parsed).toHaveLength(1);
  expect(parsed[0]?.attachments).toHaveLength(1);
  expect(parsed[0]?.attachments?.[0]?.localPath).toBeUndefined();
  expect(parsed[0]?.attachments?.[0]?.dataBase64).toBe(Buffer.from("safe").toString("base64"));
});
