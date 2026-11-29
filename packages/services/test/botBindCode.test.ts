import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotConfig, BotsConfigFile } from "@zcode/shared";
import { createDefaultBotCommands } from "../src/bots/config.js";
import { createBotsService } from "../src/bots/botsService.js";
import { BotsRepo } from "../src/bots/repo.js";
import { setDataBaseDir } from "../src/paths.js";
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
let repo: BotsRepo;
let service: ReturnType<typeof createBotsService>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "openzwork-bot-bind-"));
  setDataBaseDir(root);
  repo = new BotsRepo();
  await repo.writeConfig(config);
  service = createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: { load: vi.fn(), save: vi.fn(), delete: vi.fn() },
    projectService: { readProjects: vi.fn(), readTree: vi.fn(), prepareSession: vi.fn() },
    modelSelectionService: { getView: vi.fn() },
    zcodeTaskService: {} as IZCodeTaskService,
  });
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
