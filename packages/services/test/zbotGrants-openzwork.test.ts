// OZ-F015：使用独立 SQLite、可控本机目录与凭据端口验证授权和撤销。
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ProjectTree } from "../src/project/contract.js";
import type { AppControlBinding } from "../src/app-control/contract.js";
import { ZbotStore } from "../src/zbot-openzwork/index.js";
import { createZbotDispatch } from "../src/zbot-openzwork/dispatch.js";
import { CREDENTIAL_DECRYPT_ERROR_CODE, zbotDispatchJob } from "@zcode/shared";
import { ServiceCollection } from "../src/collection.js";
import { IZbotGrantService } from "../src/zbot-openzwork/contract.js";
import { createCredentialService } from "../src/credential/credentialService.js";
import { ZBOT_SIGNING_KEY_PREFIX } from "../src/credential/credential.js";
import { createAppControlReverseRpc } from "../src/app-control/reverseRpc.js";
import { createAppExecutionPorts } from "../src/app-control/execution.js";
import { appControlBindingKey } from "../src/app-control/context.js";
import type {
  AppControlService,
  AppControlServiceDependencies,
} from "../src/app-control/contract.js";
import type { AppTrustedContext, AppSessionRef } from "@zcode/session-control/contracts";
import { appControlProtocol, zbotDispatchCheckMethod } from "@zcode/shared";

let root: string;
let store: ZbotStore;
let tree: ProjectTree;
let enabled: boolean;
let now: number;
const secrets = new Map<string, string>();
const source = { workspacePath: "/core", sessionId: "sess_core", sourceServerId: "local" };
const binding = {
  ...source,
  callerSessionId: source.sessionId,
  connectionId: "cli1",
  callId: "call1",
  turnId: "t1",
  signal: new AbortController().signal,
  assertCurrent() {},
} as AppControlBinding;
const projectGrant = {
  sourceSessionId: source.sessionId,
  kind: "project" as const,
  targetId: "p",
  expiresAt: null,
};
const create = { action: "createSession" as const, target: "p", prompt: "整理一份文档" };
const send = { action: "sendToSession" as const, target: "sess_doc", prompt: "补充摘要" };

function dispatch(unreadable?: string, errorCode = String(CREDENTIAL_DECRYPT_ERROR_CODE)) {
  return createZbotDispatch({
    storeIfPresent: async () => store,
    source: () => "local",
    readTree: async () => tree,
    enabled: async () => enabled,
    now: () => now,
    credentials: {
      loadMany: async (keys) => {
        if (unreadable && keys.includes(unreadable))
          throw Object.assign(new Error("unreadable"), { code: errorCode });
        return Object.fromEntries(keys.map((k) => [k, secrets.get(k) ?? null]));
      },
      updateMany: async (changes) => {
        for (const [k, v] of Object.entries(changes)) {
          if (v === null) secrets.delete(k);
          else secrets.set(k, v);
        }
        return true;
      },
      saveIfAbsent: async (k, v) => {
        if (!secrets.has(k)) secrets.set(k, v);
        return secrets.get(k)!;
      },
    },
  });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-grants-"));
  store = await ZbotStore.open(join(root, "db"), join(root, "backup"));
  now = 123_000;
  enabled = true;
  secrets.clear();
  store.saveCore({ workspacePath: "/core", projectId: "core-project", now });
  store.adoptSession("core", source, now);
  tree = {
    projects: [
      { id: "p", name: "文档", hostId: "local", deleted: false },
      { id: "q", name: "其他", hostId: "local", deleted: false },
      { id: "remote", name: "远程", hostId: "remote", deleted: false },
    ],
    tasks: [
      {
        taskId: "sess_doc",
        workspacePath: "/doc",
        hostId: "local",
        projectId: "p",
        archived: false,
      },
    ],
  } as ProjectTree;
});
afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

it("只有本机桌面选定的项目及其当前会话能使用授权，调用凭证绑定本次输入、连接和身份", async () => {
  const a = dispatch();
  expect(await a.permit(binding, send)).toBeNull();
  expect((await a.settings.list()).targets.map((t) => t.id)).toEqual(["p", "q"]);
  await a.settings.allow(projectGrant);
  const permit = await a.permit(binding, create);
  expect(permit).toMatch(/^[a-f0-9]{64}$/);
  expect(await dispatch().permit(binding, create)).toBe(permit);
  expect(await a.permit({ ...binding, connectionId: "new" }, create)).not.toBe(permit);
  expect(await a.permit(binding, { ...create, prompt: "另一份文档" })).not.toBe(permit);
  expect(await a.permit(binding, { ...create, model: "chosen" })).not.toBe(permit);
  expect(await a.permit(binding, send)).toBeTruthy();
  for (const variant of [
    { remoteSessionId: "remote" },
    { sourceServerId: "remote" },
    { workspaceIdentity: "another" },
    { callerSessionId: "sess_other" },
  ])
    expect(await a.permit({ ...binding, ...variant }, send)).toBeNull();
  tree.tasks[0]!.projectId = "q";
  expect(await a.permit(binding, send)).toBeNull();
  tree.tasks[0]!.projectId = "p";
  tree.tasks[0]!.archived = true;
  expect(await a.permit(binding, send)).toBeNull();
  enabled = false;
  expect(await a.permit(binding, create)).toBeNull();
});

it("过期、行编辑和撤销立即使凭证失效，撤销后恢复旧行也无效", async () => {
  const a = dispatch();
  const saved = await a.settings.allow({ ...projectGrant, expiresAt: now + 100 });
  const id = saved.grants[0]!.id;
  const original = store.grants.get(id)!;
  expect(await a.permit(binding, create)).toBeTruthy();
  now += 101;
  expect(await a.permit(binding, create)).toBeNull();
  const db = new DatabaseSync(join(root, "db"));
  try {
    db.prepare("UPDATE zbot_dispatch_grants SET expires_at=NULL WHERE id=?").run(id);
  } finally {
    db.close();
  }
  expect(await a.permit(binding, create)).toBeNull();
  expect((await a.settings.list()).grants).toEqual([]);
  now -= 101;
  store.grants.remove(id);
  store.grants.add(original);
  await a.settings.revoke({ sourceSessionId: source.sessionId, id });
  expect(await a.permit(binding, create)).toBeNull();
  store.grants.add(original);
  expect(await dispatch().permit(binding, create)).toBeNull();
  expect(secrets.size).toBe(0);
  const fresh = await a.settings.allow(projectGrant);
  expect(fresh.grants[0]?.id).not.toBe(id);
  expect(await a.permit(binding, create)).toBeTruthy();
});

it("并发添加只保留一个生效的授权，旧会话表单不能给新助理授予权限", async () => {
  const a = dispatch();
  const results = await Promise.allSettled([
    a.settings.allow(projectGrant),
    dispatch().settings.allow(projectGrant),
  ]);
  expect(results.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  expect(secrets.size).toBe(1);
  store.releaseSession("core", source.sessionId, now);
  store.adoptSession("core", { ...source, sessionId: "sess_new" }, now);
  await expect(a.settings.allow(projectGrant)).rejects.toThrow();
  expect(await a.permit(binding, create)).toBeNull();
  expect((await a.settings.list()).grants).toEqual([]);
});

it("工作范围按目标判断，中断及远端创建走原审批", () => {
  expect(zbotDispatchJob("InterruptSession", { sessionId: "sess_doc" }, "local")).toBeNull();
  expect(
    zbotDispatchJob(
      "CreateSession",
      {
        project: { kind: "app", scope: "project", projectId: "p", sourceServerId: "remote" },
        prompt: "记录",
      },
      "local",
    ),
  ).toBeNull();
  expect(
    zbotDispatchJob("SendToSession", { sessionId: "sess_doc", prompt: send.prompt }, "local"),
  ).toMatchObject(send);
});

it("桌面原生通道显式发布才可修改授权，普通凭据 RPC 拒绝签名键", async () => {
  const channels: string[] = [];
  const server = {
    registerChannel: (name: string) => channels.push(name),
  } as unknown as Parameters<ServiceCollection["exposeOnChannelServer"]>[0];
  const directory = new ServiceCollection().register(IZbotGrantService, dispatch().settings);
  directory.exposeOnChannelServer(server);
  directory.exposeOnChannelServer(server, undefined, {
    allowedChannels: new Set([IZbotGrantService.channelName]),
  });
  expect(channels).toEqual([]);
  directory.exposeOnChannelServer(server, undefined, { zbotGrantManagement: "local-desktop" });
  expect(channels).toEqual([IZbotGrantService.channelName]);
  const service = createCredentialService();
  const name = ZBOT_SIGNING_KEY_PREFIX + "test";
  await expect(service.load(name)).rejects.toThrow("Host-private");
  await expect(service.save(name, "fixture")).rejects.toThrow("Host-private");
  await expect(service.delete(name)).rejects.toThrow("Host-private");
});

it("OW-P091 会话代建和续办向同一项目提交时都保留来源会话", async () => {
  const sent: unknown[] = [];
  const task = tree.tasks[0]!;
  const model = { providerId: "test", modelId: "model", options: { reasoningLevel: "low" } };
  const exec = createAppExecutionPorts(
    {
      sourceServerId: "local",
      prepareCreation: async () => ({ projectId: "p", workspacePath: task.workspacePath }),
      models: {
        getView: async () => ({
          preferredSelection: model,
          providers: [
            {
              providerId: "test",
              config: {},
              models: [
                {
                  modelId: "model",
                  config: { optionSpecs: { reasoningLevel: { values: ["low"] } } },
                },
              ],
            },
          ],
        }),
      },
      agent: {
        sendConversationCommandV4: async ({ envelope }: { envelope: { payload: unknown } }) => {
          sent.push(envelope.payload);
          return { status: "accepted", result: { type: "createSession", sessionId: task.taskId } };
        },
      },
    } as unknown as AppControlServiceDependencies,
    async (_ctx, session) => ({ ...task, taskId: session.sessionId }),
    (item) => ({
      kind: "app",
      sourceServerId: "local",
      workspacePath: item.workspacePath,
      sessionId: item.taskId,
    }),
  );
  const ctx = {
    caller: "session",
    callerId: "origin",
    rootSession: { ...source, kind: "app" },
    [appControlBindingKey]: binding,
  } as unknown as AppTrustedContext;
  const grant = { fence: binding.connectionId } as never;
  const prompt = "以后周报都按人分组";
  await exec.createSession(
    ctx,
    {
      project: { kind: "app", sourceServerId: "local", projectId: "p" },
      requestId: "create",
      prompt,
    },
    grant,
  );
  await exec.sendToSession(
    ctx,
    {
      session: {
        kind: "app",
        sourceServerId: "local",
        workspacePath: task.workspacePath,
        sessionId: task.taskId,
      },
      requestId: "continue",
      prompt,
    },
    grant,
  );
  const expected = { text: prompt, source: { kind: "session", sessionId: source.sessionId } };
  expect(sent).toMatchObject([{ firstInput: expected }, expected]);
});

it("反向 RPC 发出许可后，Host 在准备目标期间撤销，sendText 不会提交", async () => {
  const a = dispatch();
  const row = (await a.settings.allow(projectGrant)).grants[0]!;
  const output = new Map<number, (result: unknown) => void>();
  const target = tree.tasks[0]!;
  const ref = (sessionId: string, workspacePath: string): AppSessionRef => ({
    kind: "app",
    sourceServerId: "local",
    workspacePath,
    sessionId,
  });
  let submitted = false;
  let revokedDuringPreparation = false;
  const exec = createAppExecutionPorts(
    {
      sourceServerId: "local",
      agent: {
        sendConversationCommandV4: async () => {
          submitted = true;
          return { status: "accepted" };
        },
      },
    } as unknown as AppControlServiceDependencies,
    async (_context, session) => {
      if (session.sessionId === source.sessionId)
        return { ...target, taskId: source.sessionId, workspacePath: source.workspacePath };
      if (!revokedDuringPreparation) {
        await a.settings.revoke({ id: row.id, sourceSessionId: source.sessionId });
        revokedDuringPreparation = true;
      }
      return target;
    },
    (t) => ref(t.taskId, t.workspacePath),
  );
  const service = {
    nativeDispatchPermit: a.permit,
    bind: async (b: AppControlBinding) => ({
      caller: "session",
      callerId: "bound",
      rootSession: ref(source.sessionId, source.workspacePath),
      [appControlBindingKey]: b,
    }),
    control: {
      sendToSession: (
        ctx: AppTrustedContext,
        input: { requestId: string; sessionId: string; prompt: string },
      ) =>
        exec.sendToSession(
          ctx,
          {
            requestId: input.requestId,
            session: ref(input.sessionId, target.workspacePath),
            prompt: input.prompt,
          },
          { fence: binding.connectionId } as never,
        ),
    },
  } as unknown as AppControlService;
  const rpc = createAppControlReverseRpc({
    bind: async () => ({ ...binding }),
    service: () => service,
    onResponseError: () => {},
    client: {
      respond: async (id, value) => {
        output.get(Number(id))!(value);
      },
      respondError: async (id, error) => {
        output.get(Number(id))!(error);
      },
    },
  });
  async function request(id: number, method: string, params: unknown) {
    const result = new Promise((resolve) => output.set(id, resolve));
    expect(
      rpc.handle({ jsonrpc: "2.0", id, method, params } as Parameters<typeof rpc.handle>[0]),
    ).toBe(true);
    return result;
  }
  try {
    const identity = {
      callerSessionId: source.sessionId,
      callId: binding.callId,
      turnId: binding.turnId,
    };
    const before = (await request(1, zbotDispatchCheckMethod, { ...identity, job: send })) as {
      permit: string;
    };
    expect(before.permit).toBeTruthy();
    const result = await request(2, appControlProtocol.sendToSession.method, {
      ...identity,
      dispatchPermit: before.permit,
      input: { requestId: "req1", sessionId: send.target, prompt: send.prompt },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(submitted).toBe(false);
    expect(revokedDuringPreparation).toBe(true);
    await a.settings.allow(projectGrant);
    const fresh = (await request(3, zbotDispatchCheckMethod, { ...identity, job: send })) as {
      permit: string;
    };
    expect(fresh.permit).not.toBe(before.permit);
    await request(4, appControlProtocol.sendToSession.method, {
      ...identity,
      dispatchPermit: fresh.permit,
      input: { requestId: "req2", sessionId: send.target, prompt: send.prompt },
    });
    expect(submitted).toBe(true);
  } finally {
    rpc.dispose();
  }
});

it("名册小 bot 单独授权，移出有效名册后原许可立即失效", async () => {
  const path = "/worker";
  const session = { sourceServerId: "local", workspacePath: path, sessionId: "sess_worker" };
  const form = {
    requestId: "fixture",
    name: "资料",
    role: "整理",
    directories: [],
    chat: { mode: "inherit-core" as const },
  };
  store.companions.reserve("worker", form, path, "local", "fixture", now);
  store.companions.project("worker", "q");
  store.companions.activate("worker", session, now);
  tree.tasks.push({
    ...tree.tasks[0]!,
    workspacePath: path,
    taskId: session.sessionId,
    projectId: "q",
  });
  const a = dispatch();
  const job = { ...send, target: session.sessionId };
  await expect(a.settings.allow({ ...projectGrant, targetId: "q" })).rejects.toThrow();
  expect(await a.permit(binding, job)).toBeNull();
  await a.settings.allow({ ...projectGrant, kind: "assistant", targetId: session.sessionId });
  expect(await a.permit(binding, job)).toBeTruthy();
  store.companions.retiring("worker", false, now);
  expect(await a.permit(binding, job)).toBeNull();
});

it("小 bot 改名后，授权列表的目标与已授权限同步展示新名字", async () => {
  const path = "/worker-rename";
  const session = { sourceServerId: "local", workspacePath: path, sessionId: "sess_worker_rename" };
  const form = {
    requestId: "fixture-rename",
    name: "资料",
    role: "整理",
    directories: [],
    chat: { mode: "inherit-core" as const },
  };
  store.companions.reserve("worker_rename", form, path, "local", "fixture-rename", now);
  store.companions.project("worker_rename", "q");
  store.companions.activate("worker_rename", session, now);
  tree.tasks.push({
    ...tree.tasks[0]!,
    workspacePath: path,
    taskId: session.sessionId,
    projectId: "q",
  });

  const a = dispatch();
  await a.settings.allow({ ...projectGrant, kind: "assistant", targetId: session.sessionId });
  store.setProfileName("worker_rename", "新名字", now + 1);

  const listed = await a.settings.list();
  expect(listed.targets.find((t) => t.kind === "assistant" && t.id === session.sessionId)).toEqual({
    kind: "assistant",
    id: session.sessionId,
    name: "新名字",
  });
  expect(listed.grants).toEqual([
    expect.objectContaining({
      target: { kind: "assistant", id: session.sessionId, name: "新名字" },
    }),
  ]);
});

it("单条密钥损坏只让对应授权失效，可重新授权；凭据库整体失败仍上报", async () => {
  const initial = dispatch();
  const broken = (await initial.settings.allow(projectGrant)).grants[0]!;
  await initial.settings.allow({ ...projectGrant, targetId: "q" });
  const name = ZBOT_SIGNING_KEY_PREFIX + broken.id;
  const current = dispatch(name);
  expect((await current.settings.list()).grants.map((g) => g.target.id)).toEqual(["q"]);
  expect(await current.permit(binding, create)).toBeNull();
  await expect(dispatch(name, "STORE_UNAVAILABLE").settings.list()).rejects.toThrow("unreadable");
  const refreshed = await current.settings.allow(projectGrant);
  expect(refreshed.grants.map((g) => g.target.id).sort()).toEqual(["p", "q"]);
  expect(await current.permit(binding, create)).toBeTruthy();
});
