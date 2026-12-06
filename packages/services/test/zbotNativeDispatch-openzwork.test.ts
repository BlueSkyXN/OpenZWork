import { expect, it, vi } from "vitest";
import { ZbotInputRejected } from "@zcode/shared";
import { createAppControlService, createAppControlReverseRpc } from "../src/app-control/index.js";
import { createAppExecutionPorts } from "../src/app-control/execution.js";
import { appControlBindingKey } from "../src/app-control/context.js";
import { createZbotDispatchAuthority } from "../src/extensions/zbot-dispatch-authority-openzwork.js";
it("原生授权只匹配本机核心、选定目标和已同意的工作，换代与撤回立即失效", async () => {
  const a = createZbotDispatchAuthority();
  const source = { sessionId: "sess_core", workspacePath: "/local/assistant" };
  const job = {
    action: "sendToSession" as const,
    target: "sess_notes",
    prompt: "按原委托继续整理资料。",
  };
  const binding = { ...source, callId: "one", connectionId: "original" };
  expect(a.issue(binding, job)).toBeNull();
  a.set(source, [job]);
  expect(a.issue({ ...binding, sessionId: "sess_other" }, job)).toBeNull();
  expect(a.issue(binding, { ...job, target: "sess_other" })).toBeNull();
  expect(a.issue(binding, { ...job, prompt: "另一项工作" })).toBeNull();
  const proof = a.issue(binding, job)!;
  expect(a.issue(binding, job)).toBe(proof);
  expect(a.issue({ ...binding, connectionId: "new" }, job)).not.toBe(proof);
  expect(a.issue(binding, { ...job, prompt: "其他内容" })).toBeNull();
  a.set(source, []);
  expect(a.issue(binding, job)).toBeNull();
});

it("桌面保存授权后从磁盘恢复，过期原生表单不能覆盖其他窗口的选择", async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { createNativeZbotDispatch } = await import("../src/extensions/node.js");
  const root = await mkdtemp(join(tmpdir(), "zbot-dispatch-"));
  const workspacePath = join(root, "workspace");
  const file = join(root, "control", "policy");
  const sourceId = "sess_core";
  let granted = true;
  const target = "sess_target";
  const tree = {
    tasks: [
      { hostId: "local", taskId: sourceId, workspacePath },
      { hostId: "local", taskId: target, workspacePath: root },
    ],
    projects: [],
  };
  const companionSessions = new Set<string>();
  const options = {
    companionSessions: async () => companionSessions,
    file,
    cipher: {
      encrypt: (s: string) => "sealed/" + s,
      decrypt: (s: string) => (s.startsWith("sealed/") ? s.slice(7) : s),
    },
    readTree: async () => tree as unknown as import("../src/project/contract.js").ProjectTree,
    sourceServerId: () => "local",
    dataDirectory: async () => root,
    granted: () => granted,
  };
  try {
    await mkdir(workspacePath);
    await writeFile(join(root, "state.json"), JSON.stringify({ brainId: sourceId }));
    const manager = createNativeZbotDispatch(options);
    const input = {
      sourceId,
      revision: null,
      jobs: [{ action: "sendToSession" as const, target }],
    };
    const saved = await manager.settings(input);
    expect(saved.jobs).toEqual(input.jobs);
    expect(await createNativeZbotDispatch(options).settings()).toEqual(saved);
    await expect(manager.settings(input)).rejects.toThrow("已变化");
    const binding = {
      sourceServerId: "local",
      connectionId: "connection",
      workspacePath,
      callerSessionId: sourceId,
      callId: "call",
      assertCurrent() {},
      signal: new AbortController().signal,
    };
    const job = { ...input.jobs[0]!, prompt: "整理本周资料" };
    const permit = await manager.permit(binding, job);
    expect(permit).toHaveLength(64);
    expect(await manager.permit({ ...binding, callerSessionId: target }, job)).toBeNull();
    expect(await manager.permit(binding, { ...job, target: "sess_elsewhere" })).toBeNull();
    expect(await createNativeZbotDispatch(options).permit(binding, job)).not.toBe(permit);
    companionSessions.add(target);
    expect((await manager.settings()).sessions.some((s) => s.id === target)).toBe(false);
    expect(await manager.permit(binding, job)).toBeNull();
    companionSessions.clear();
    granted = false;
    expect(await manager.permit(binding, job)).toBeNull();
    granted = true;
    const archived = ["sess_a", "sess_b"].map((taskId) => ({
      hostId: "local",
      taskId,
      workspacePath: root,
      archived: false,
    }));
    tree.tasks.push(...archived);
    const expanded = await manager.settings({
      ...input,
      revision: saved.revision,
      jobs: [
        ...input.jobs,
        ...archived.map(({ taskId }) => ({
          action: "sendToSession" as const,
          target: taskId,
          prompt: "已同意",
        })),
      ],
    });
    for (const row of archived) row.archived = true;
    const remaining = expanded.jobs.filter((job) => job.target !== target);
    const revoked = await manager.settings({
      ...input,
      jobs: remaining,
      revision: expanded.revision,
    });
    expect(await manager.permit(binding, job)).toBeNull();
    await expect(
      manager.settings({
        ...input,
        revision: revoked.revision,
        jobs: [{ ...remaining[0]!, prompt: undefined }],
      }),
    ).rejects.toThrow("本机");
    await manager.settings({ ...input, jobs: remaining.slice(1), revision: revoked.revision });
    await writeFile(file, (await readFile(file, "utf8")).slice(7));
    await expect(manager.settings()).rejects.toThrow("重新保存");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("定时转交的明确拒绝可结案，失联仍保留待核对命令身份", async () => {
  const session = {
    kind: "app" as const,
    sourceServerId: "local",
    workspacePath: "/fixture",
    sessionId: "sess_peer",
  };
  const context = {
    caller: "session",
    callerId: "core",
    rootSession: { ...session, sessionId: "sess_core" },
    [appControlBindingKey]: {
      callerSessionId: "sess_core",
      automationRunId: "run",
      connectionId: "connection",
      signal: new AbortController().signal,
      assertCurrent() {},
    },
  } as never;
  const refund = vi.fn(async () => {});
  const reserve = vi.fn(async () => refund);
  const send = vi.fn(async () => {
    throw new ZbotInputRejected("小 bot 已暂停");
  });
  const port = createAppExecutionPorts(
    {
      agent: { sendConversationCommandV4: send },
      reserveHandoff: reserve,
      sourceServerId: "local",
    } as never,
    async (_context, target) =>
      ({ taskId: target.sessionId, workspacePath: target.workspacePath }) as never,
    () => session,
  );
  const input = { session, prompt: "核对资料", requestId: "from-schedule" };
  reserve.mockRejectedValueOnce(new ZbotInputRejected("今日自动运行已达上限。"));
  expect(await port.sendToSession(context, input, {} as never)).toMatchObject({
    admission: "rejected",
    delivery: "none",
    reason: "今日自动运行已达上限。",
  });
  expect(send).not.toHaveBeenCalled();
  expect(await port.sendToSession(context, input, {} as never)).toMatchObject({
    admission: "rejected",
    delivery: "none",
  });
  expect(refund).toHaveBeenCalledTimes(1);
  send.mockRejectedValueOnce(new Error("transport disconnected"));
  expect(await port.sendToSession(context, input, {} as never)).toMatchObject({
    admission: "unknown",
    delivery: "unknown",
    operation: { sessionId: session.sessionId },
  });
  expect(refund).toHaveBeenCalledTimes(1);
});

it("新建会话在许可失效或项目已删时进入明确拒绝且不产生目录副作用，失联仍保持 unknown", async () => {
  const permit = "a".repeat(64);
  let validPermit: string | null = null;
  let projectDeleted = false;
  const prepareCreation = vi.fn(async ({ projectId }: { projectId: string }) => {
    if (projectDeleted) throw new Error("project.deleted");
    return { projectId, workspacePath: "/fixture/new-project", additionalDirectories: [] };
  });
  const send = vi.fn(async () => ({
    status: "accepted",
    result: { type: "createSession", sessionId: "sess_created", input: { delivery: "start_now" } },
  }));
  const service = createAppControlService({
    sourceServerId: "local",
    projects: {
      readTree: async () => ({
        projects: [{ id: "proj_target", hostId: "local", deleted: false }],
        tasks: [{ taskId: "sess_core", hostId: "local", workspacePath: "/fixture" }],
      }),
      readProjects: async () => [{ id: "proj_target", hostId: "local", deleted: false }],
    } as never,
    tasks: {} as never,
    prepareCreation: prepareCreation as never,
    models: {
      getView: async () => ({
        preferredSelection: {
          providerId: "openai",
          modelId: "gpt-5",
          options: { reasoningLevel: "medium" },
        },
        providers: [
          {
            providerId: "openai",
            config: { visibility: "visible" },
            models: [
              {
                modelId: "gpt-5",
                config: { optionSpecs: { reasoningLevel: { values: ["medium"] } } },
              },
            ],
          },
        ],
      }),
    } as never,
    agent: { sendConversationCommandV4: send } as never,
    nativeDispatchPermit: async () => validPermit,
  });
  const responses: Array<{ id: unknown; value: unknown }> = [];
  const rpc = createAppControlReverseRpc({
    client: {
      respond: async (id, value) => {
        responses.push({ id, value });
      },
      respondError: async (id, error) => {
        responses.push({ id, value: error });
      },
    },
    service: () => service,
    bind: async (req) => ({
      sourceServerId: "local",
      connectionId: "conn-1",
      workspacePath: "/fixture",
      callerSessionId: req.callerSessionId,
      callId: req.callId,
      signal: req.signal,
      assertCurrent() {},
    }),
    onResponseError: () => {},
  });
  const sendRequest = async (id: string, withPermit?: string) => {
    responses.length = 0;
    expect(
      rpc.handle({
        jsonrpc: "2.0",
        id,
        method: "appControl/createSession",
        params: {
          callerSessionId: "sess_core",
          callId: id,
          ...(withPermit ? { dispatchPermit: withPermit } : {}),
          input: {
            requestId: id,
            project: { kind: "app", projectId: "proj_target", sourceServerId: "local" },
            prompt: "建立本周跟进任务",
          },
        },
      } as never),
    ).toBe(true);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    return responses[0]!.value;
  };

  // 1. 创建前原生派工许可已撤回：直接返回结构化 rejected，不调用 prepareCreation（零目录副作用）或发命令。
  expect(await sendRequest("call-revoked-before", permit)).toEqual({
    ok: true,
    result: {
      requestId: "call-revoked-before",
      creation: "rejected",
      firstInput: "rejected",
      delivery: "none",
      reason: "桌面派工授权已变化，请重新发起。",
    },
  });
  expect(prepareCreation).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  // 2. prepareCreation 期间项目刚被删除或主目录缺失：分别返回 forbidden / invalid_input，不退化为 unavailable/unknown。
  projectDeleted = true;
  expect(await sendRequest("call-project-deleted")).toEqual({
    ok: false,
    error: { code: "forbidden", message: "Project is unavailable" },
  });
  expect(send).not.toHaveBeenCalled();
  projectDeleted = false;

  prepareCreation.mockRejectedValueOnce(new Error("project.primaryRootMissing"));
  expect(await sendRequest("call-primary-missing")).toEqual({
    ok: false,
    error: { code: "invalid_input", message: "Project primary directory is unavailable" },
  });
  expect(send).not.toHaveBeenCalled();

  // 3. 创建前验权通过，但发命令前一刻许可被撤回：仍在 command 入口拦截并返回结构化 rejected。
  let checks = 0;
  validPermit = permit;
  prepareCreation.mockImplementationOnce(async ({ projectId }: { projectId: string }) => {
    validPermit = null;
    checks += 1;
    return { projectId, workspacePath: "/fixture/new-project", additionalDirectories: [] };
  });
  expect(await sendRequest("call-revoked-midflight", permit)).toEqual({
    ok: true,
    result: {
      requestId: "call-revoked-midflight",
      creation: "rejected",
      firstInput: "rejected",
      delivery: "none",
      reason: "桌面派工授权已变化，请重新发起。",
    },
  });
  expect(checks).toBe(1);
  expect(send).not.toHaveBeenCalled();

  // 4. 真实发送阶段连接中断：保持 unknown 待原 requestId 对账，不误标为 rejected。
  send.mockRejectedValueOnce(new Error("transport disconnected"));
  expect(await sendRequest("call-disconnected")).toEqual({
    ok: true,
    result: {
      requestId: "call-disconnected",
      creation: "unknown",
      firstInput: "unknown",
      delivery: "unknown",
      reason: "Creation result unavailable",
    },
  });
});
