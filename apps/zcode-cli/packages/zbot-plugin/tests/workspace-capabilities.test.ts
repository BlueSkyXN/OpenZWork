import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
  type ModelRequest,
} from "@zcode/contracts";
import { createNodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { resolveProjectMemoryRoot } from "../../core/src/memory/project-root.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { createTestModelFactory } from "../../core/tests/test-runtime-model.js";
import { AutomationRepo } from "../../../../../packages/services/src/session/automationRepo.js";
import { AutomationService } from "../../../../../packages/services/src/session/automationService.js";
import { readProfile, saveProfile } from "../src/profile.js";

import type { AppSessionControl } from "@zcode/session-control/contracts";
import {
  createToolExecutor,
  createToolRegistry,
  registerBuiltInTools,
} from "../../core/src/tool/index.js";
import { PermissionService, defaultPermissionConfig } from "../../core/src/permission/service.js";
import { stringifyToolResultOutput } from "../../core/src/runtime/helpers/tool-result.js";
import { readDispatch } from "../src/operations.js";

const roots: string[] = [];

it("派工新建采用当前首选模型，续办不改目标的模型配置", async () => {
  const { createAppExecutionPorts } =
    await import("../../../../../packages/services/src/app-control/execution.js");
  const { appControlBindingKey } =
    await import("../../../../../packages/services/src/app-control/context.js");
  const { createBotModelSelectionView } =
    await import("../../../../../packages/desktop/test/e2e/bots/helpers/bots-service-harness.js");
  const { workspace } = await directories();
  const modelView = createBotModelSelectionView();
  const { completeNewModelSelection } = await import("@zcode/provider");
  modelView.preferredSelection = completeNewModelSelection(
    modelView,
    modelView.preferredSelection!,
  );
  const models = { getView: vi.fn(async () => modelView) };
  const project = { kind: "app", sourceServerId: "local", projectId: "project" } as const;
  const target = {
    kind: "app",
    sourceServerId: "local",
    workspacePath: workspace,
    project,
    sessionId: "sess_target",
  } as const;
  const grant = { fence: "conn" } as never;
  const context = {
    caller: "session",
    callerId: "core",
    rootSession: { ...target, sessionId: "sess_core" },
    [appControlBindingKey]: {
      connectionId: "conn",
      signal: new AbortController().signal,
      assertCurrent() {},
    },
  } as never;
  const dispatch = vi.fn(async ({ envelope }: { envelope: { type: string; payload: object } }) => ({
    status: "accepted",
    result:
      envelope.type === "createSession"
        ? { type: "createSession", sessionId: target.sessionId }
        : { type: "inputAccepted", delivery: "queue" },
  }));
  const port = createAppExecutionPorts(
    {
      sourceServerId: "local",
      models,
      agent: { sendConversationCommandV4: dispatch },
      prepareCreation: async () => ({
        projectId: project.projectId,
        workspacePath: workspace,
        additionalDirectories: [],
      }),
    } as never,
    async (_context, session) => ({ taskId: session.sessionId, workspacePath: workspace }) as never,
    () => target,
  );
  await port.createSession(context, { project, prompt: "整理资料", requestId: "create" }, grant);
  const preferred = modelView.preferredSelection;
  expect(dispatch.mock.calls[0]?.[0].envelope.payload).toMatchObject({
    config: { modelSelection: preferred },
    firstInput: { modelSelection: preferred },
  });
  await port.sendToSession(
    context,
    { session: target, prompt: "继续整理", requestId: "follow" },
    grant,
  );
  expect(models.getView).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[1]?.[0].envelope).toMatchObject({
    type: "sendText",
    payload: { text: "继续整理" },
  });
  expect(dispatch.mock.calls[1]?.[0].envelope.payload).not.toHaveProperty("modelSelection");
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directories() {
  const root = await mkdtemp(join(tmpdir(), "zbot-capabilities-"));
  roots.push(root);
  const workspace = join(root, "plugin", "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, workspace };
}

it("定时绑定原会话，宿主重新打开数据库后仍能暂停同一计划", async () => {
  const { root, workspace } = await directories();
  const database = join(root, "tasks-index.sqlite");
  const repo = new AutomationRepo(database);
  let id: string;
  try {
    const service = new AutomationService(repo);
    const plan = await service.create({
      workspacePath: workspace,
      targetTaskId: "sess_zbot_probe",
      title: "委托汇总",
      prompt: "汇总委托",
      cronExpr: "* * * * *",
      relativeDelayMinutes: 1,
      recurring: false,
    });
    id = plan.automationId;
    await repo.recordSkippedRun({
      runId: id + ":missed",
      automationId: id,
      workspaceKey: workspace,
      scheduledAt: plan.nextRunAt,
      trigger: "schedule",
      reason: "missed-window",
    });
    expect(plan.nextRunAt).toBeGreaterThan(Date.now());
    expect(
      await service.hasTaskBinding({ workspacePath: workspace, targetTaskId: "sess_zbot_probe" }),
    ).toBe(true);
  } finally {
    repo.close();
  }
  const reopened = new AutomationRepo(database);
  try {
    const service = new AutomationService(reopened);
    await service.pause(id!, { workspacePath: workspace });
    expect(await service.get(id!, { workspacePath: workspace })).toMatchObject({
      targetTaskId: "sess_zbot_probe",
      enabled: false,
      lifecycleStatus: "paused",
    });
    expect(await service.listRuns(id!, { workspacePath: workspace })).toMatchObject([
      {
        runId: id + ":missed",
        dispatchStatus: "skipped",
      },
    ]);
    expect(await service.get(id!, { workspacePath: join(root, "other") })).toBeNull();
  } finally {
    reopened.close();
  }
});

it("CLI 工具记住、更正、忘记短约定，重新打开同一项目能读到变更，用户资料单独保存", async () => {
  const { root, workspace } = await directories();
  const storage = join(root, "cli");
  const profile = await saveProfile(join(root, "plugin"), "", {
    name: "助理",
    role: "核对交付",
    memory: "手填资料",
  });
  const index = join(
    resolveProjectMemoryRoot({ cliStorageRoot: storage, workspacePath: workspace }),
    "MEMORY.md",
  );
  const fs = createNodeFileSystemAdapter();
  let sequence = 0;
  async function turn(
    workspacePath: string,
    prompt: string,
    steps: { name: string; input: Record<string, string> }[] = [],
  ) {
    let call = 0;
    const requests: ModelRequest[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("zbot-memory-" + ++sequence),
      {
        workingDirectory: workspacePath,
        mode: "build",
        modelStreaming: "off",
        memory: { enabled: true, use: true, cliStorageRoot: storage },
        titleGeneration: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort: fs,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            requests.push(request);
            const step = steps[call++];
            return step
              ? {
                  text: "",
                  finishReason: "tool-calls",
                  toolCalls: [{ ...step, id: "memory-" + call }],
                  usage: {},
                }
              : { text: "已核对", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    await runtime.executeTurn(prompt);
    return JSON.stringify(requests[0]?.messages);
  }
  const first = "汇报先列待办",
    revised = "汇报先列结论";
  await turn(workspace, "记住汇报顺序", [
    { name: "Write", input: { file_path: index, content: "# Memory\n- " + first + "\n" } },
  ]);
  expect(await readFile(index, "utf8")).toContain(first);
  expect(await turn(workspace, "核对长期约定")).toContain(first);
  const other = join(root, "isolated");
  await mkdir(other);
  expect(await turn(other, "核对长期约定")).not.toContain(first);
  const read = { name: "Read", input: { file_path: index } };
  await turn(workspace, "更正汇报顺序", [
    read,
    { name: "Edit", input: { file_path: index, old_string: first, new_string: revised } },
  ]);
  expect(await turn(workspace, "核对长期约定")).toContain(revised);
  await turn(workspace, "忘记汇报顺序", [
    read,
    { name: "Edit", input: { file_path: index, old_string: "- " + revised, new_string: "" } },
  ]);
  expect(await readFile(index, "utf8")).not.toContain(revised);
  expect(await turn(workspace, "核对长期约定")).not.toContain(revised);
  expect(await readProfile(join(root, "plugin"))).toEqual(profile);
});

it("定时轮的派工等待本人审批，获准后的工具回执可按目标操作跟进", async () => {
  const { workspace } = await directories();
  const brain = createSessionId("schedule-brain");
  const turnId = createTurnId("schedule-turn");
  const traceContext = createRootTraceContext({ sessionId: brain, turnId });
  const rootSession = { kind: "app" as const, workspacePath: workspace, sessionId: brain };
  const target = { ...rootSession, sessionId: "sess_target" };
  const call = {
    id: createToolCallId("schedule-call"),
    name: "SendToSession",
    input: { sessionId: target.sessionId, prompt: "核对这份清单" },
  };
  const operation = { session: target, sessionId: target.sessionId, commandId: "cmd_scheduled" };
  const port = vi.fn(async () => ({
    requestId: call.id,
    session: target,
    operation,
    admission: "accepted",
    delivery: "queued",
  }));
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<{ decision: "allow" }>();
  const registry = createToolRegistry();
  registerBuiltInTools(registry, { sessionControlKind: "app" });
  const executor = createToolExecutor({
    registry,
    sessionId: brain,
    turnId,
    traceContext,
    mode: "build",
    workingDirectory: workspace,
    workspaceRoot: workspace,
    emitEvent: async () => {},
    permissionService: new PermissionService(defaultPermissionConfig),
    permissionBroker: {
      async requestPermission() {
        asked.resolve();
        return answer.promise;
      },
    },
    sessionControl: {
      kind: "app",
      context: () => ({ callerId: "isolated-test", rootSession, allowedScopes: [] }),
      control: { sendToSession: port } as unknown as AppSessionControl,
    },
  });
  const result = executor.execute(call, { traceContext, automationId: "automation-test" });
  await asked.promise;
  expect(port).not.toHaveBeenCalled();
  answer.resolve({ decision: "allow" });
  const settled = await result;
  expect(settled.success).toBe(true);
  expect(port).toHaveBeenCalledTimes(1);
  const receipt = readDispatch(
    {
      kind: "toolCall",
      toolName: call.name,
      toolCallId: call.id,
      rowId: 1,
      turnId,
      status: "success",
      input: call.input,
      output: { text: stringifyToolResultOutput(settled) },
    },
    brain,
  );
  expect(receipt).toMatchObject({ operation, status: "queued" });
});
