// OZ-F015：真实 SQLite/工作区，不启动用户模型或操作用户项目。
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelSelectionView } from "@zcode/provider";
import { createZbotCompanions } from "../src/zbot-openzwork/companions.js";
import { clearCompanionWorkspace } from "../src/zbot-openzwork/companion-workspace.js";
import { createZbotWorkspace } from "../src/zbot-openzwork/workspace.js";
import { ZbotStore } from "../src/zbot-openzwork/store.js";
import {
  DEFAULT_ZBOT_MODEL_SETTINGS,
  type ZbotSessionRef,
} from "../src/zbot-openzwork/contract.js";
import type { CompanionRecord } from "../src/zbot-openzwork/companion-store.js";
import { createZbotSchedulePort } from "../src/zbot-openzwork/schedules.js";

let root: string, assistantRoot: string, pluginRoot: string, project: string;
let a: ZbotStore, b: ZbotStore;
let failOnce: boolean;
const coreModel = { providerId: "p", modelId: "a", options: { reasoningLevel: "high" } };
const otherModel = { providerId: "p", modelId: "b", options: { reasoningLevel: "low" } };
const view = {
  providers: [
    {
      providerId: "p",
      models: [
        { modelId: "a", config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } } },
        { modelId: "b", config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } } },
      ],
    },
  ],
  preferredSelection: coreModel,
} as ModelSelectionView;
const sessions = new Map<string, string>();
const createSession = vi.fn(
  async (row: CompanionRecord, _project: string, _dirs: string[], _model: unknown) => {
    const session = sessions.get(row.id) ?? row.reservedSession;
    sessions.set(row.id, session);
    if (failOnce) {
      failOnce = false;
      throw new Error("lost receipt");
    }
    return { sourceServerId: "local", workspacePath: row.workspacePath, sessionId: session };
  },
);
const pause = vi.fn(async (_session: ZbotSessionRef) => {});
function app(store: ZbotStore) {
  return createZbotCompanions({
    root: assistantRoot,
    store: async () => store,
    plugin: async () => ({ enabled: true, rootPath: pluginRoot }),
    host: () => "local",
    workspace: createZbotWorkspace(),
    projects: { ensure: async (path) => "p:" + path },
    directories: async () => [project],
    models: async () => view,
    createSession,
    pause,
    clearWorkspace: (r, id, remove) => clearCompanionWorkspace(r, id, remove, pluginRoot),
    changed() {},
  });
}
function input() {
  return {
    requestId: randomUUID(),
    name: "Notes",
    role: "整理资料",
    directories: [project],
    chat: { mode: "inherit-core" as const },
  };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-companions-"));
  assistantRoot = join(root, "assistants");
  pluginRoot = join(root, "plugin");
  project = join(root, "project");
  await mkdir(join(pluginRoot, "templates"), { recursive: true });
  await writeFile(join(pluginRoot, "templates", "COMPANION.md"), "岗位模板");
  await mkdir(project);
  a = await ZbotStore.open(join(root, "db"), join(root, "backup"));
  b = await ZbotStore.open(join(root, "db"), join(root, "backup"));
  a.saveCore({ workspacePath: join(assistantRoot, "core"), projectId: "core", now: 1 });
  a.saveModelSettings(
    "core",
    { ...DEFAULT_ZBOT_MODEL_SETTINGS, chat: { mode: "custom", selection: otherModel } },
    1,
  );
  createSession.mockClear();
  pause.mockClear();
  sessions.clear();
  failOnce = false;
});
afterEach(async () => {
  a.close();
  b.close();
  await rm(root, { recursive: true, force: true });
});

it("两窗口同一创建身份只建立一个会话，附加目录、岗位和继承的模型档位属于该助理", async () => {
  const form = input();
  const [first, same] = await Promise.all([app(a).create(form), app(b).create(form)]);
  expect(first.session).toEqual(same.session);
  expect(createSession).toHaveBeenCalledTimes(1);
  expect(createSession.mock.calls[0]?.slice(2)).toEqual([[project], otherModel]);
  const second = await app(b).create({
    ...input(),
    name: "Other",
    chat: { mode: "custom", selection: coreModel },
  });
  expect(createSession.mock.calls[1]?.[3]).toEqual(coreModel);
  expect(second.session?.sessionId).not.toBe(first.session?.sessionId);
  expect(
    await readFile(join(first.session!.workspacePath, ".zbot", "profile.md"), "utf8"),
  ).toContain("整理资料");
  expect((await app(a).list()).companions).toHaveLength(2);
});

it("创建回执未知后恢复同一根会话，名册上限含待完成记录，目录必须来自本机项目", async () => {
  const form = input();
  failOnce = true;
  await expect(app(a).create(form)).rejects.toThrow("lost receipt");
  const pending = (await app(b).list()).companions[0]!;
  expect(pending.status).toBe("creating");
  expect(a.getAssistant(pending.id)).toBeUndefined();
  const resumed = await app(b).resume(pending.id);
  expect(resumed?.session?.sessionId).toBe(sessions.get(pending.id));
  await expect(app(a).create({ ...form, name: "different" })).rejects.toThrow();
  await expect(
    app(a).create({ ...input(), directories: [join(root, "outside")] }),
  ).rejects.toThrow();
  await expect(
    app(a).create({ ...input(), directories: Array(9).fill(project) }),
  ).rejects.toThrow();
  for (let i = 1; i < 10; i++) await app(a).create(input());
  await expect(app(b).create(input())).rejects.toThrow("limit");
  expect((await app(a).list()).companions).toHaveLength(10);
});

it("移除期间复核在途定时，暂停失败可恢复；保留普通会话的目录和用户修改的说明", async () => {
  const bot = await app(a).create(input());
  const session = bot.session!;
  const target = { workspacePath: session.workspacePath, targetTaskId: session.sessionId };
  const port = createZbotSchedulePort({
    storeIfPresent: async () => b,
    source: () => "local",
    enabled: async () => true,
    changed() {},
    now: Date.now,
  });
  const claimTime = Date.now() - 1000;
  const admitted = await port.prepare(target, claimTime);
  await writeFile(join(session.workspacePath, "AGENTS.md"), "自定义说明");
  pause.mockRejectedValueOnce(new Error("no reply"));
  await expect(app(a).remove({ id: bot.id, deleteWorkspace: false })).rejects.toThrow("no reply");
  expect(b.findAssistantBySession("local", session.sessionId)).toBeUndefined();
  await expect(
    admitted!.submit(
      { automationId: "x", runId: "x:1", title: "t", trigger: "manual", scheduledAt: null },
      async () => {},
    ),
  ).rejects.toThrow("unbound");
  await expect(port.prepare(target, claimTime)).rejects.toThrow("unbound");
  await app(b).resume(bot.id);
  expect(pause).toHaveBeenCalledWith(session);
  await expect(port.prepare(target, claimTime)).rejects.toThrow("unbound");
  expect(await port.prepare(target, Date.now() + 1000)).toBeUndefined();
  expect((await app(a).list()).companions).toEqual([]);
  expect(await readFile(join(session.workspacePath, "AGENTS.md"), "utf8")).toBe("自定义说明");
  await expect(
    access(join(session.workspacePath, ".zbot", "assistant.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("确认清除仅删除专属目录，附加项目和其中的文件保留", async () => {
  const bot = await app(a).create(input());
  await writeFile(join(project, "keep"), "keep");
  await app(b).remove({ id: bot.id, deleteWorkspace: true });
  await expect(access(bot.session!.workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(project, "keep"), "utf8")).toBe("keep");
  await app(a).remove({ id: bot.id, deleteWorkspace: true });
  await expect(app(a).remove({ id: "../project", deleteWorkspace: true })).rejects.toThrow();
});

it("专属目录被替换后拒绝递归删除", async () => {
  const bot = await app(a).create(input());
  const path = bot.session!.workspacePath;
  await rm(path, { recursive: true });
  await symlink(project, path, process.platform === "win32" ? "junction" : "dir");
  await expect(app(a).remove({ id: bot.id, deleteWorkspace: true })).rejects.toThrow(
    "directoryChanged",
  );
  await app(a).remove({ id: bot.id, deleteWorkspace: false });
  expect((await app(a).list()).companions).toEqual([]);
  expect(await access(project)).toBeUndefined();
});

it("移除期间其他窗口已认领的定时，在清理结束后抵达仍跳过", async () => {
  const bot = await app(a).create(input());
  const target = {
    workspacePath: bot.session!.workspacePath,
    targetTaskId: bot.session!.sessionId,
  };
  a.companions.retiring(bot.id, false, 100);
  a.companions.removed(bot.id, 200);
  expect(b.companions.blocksClaim("local", target, 150)).toBe(true);
  expect(b.companions.blocksClaim("local", target, 201)).toBe(false);
});
