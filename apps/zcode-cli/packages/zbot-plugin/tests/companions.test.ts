import {lstat,mkdir,readFile,rm,symlink,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import { createConfig } from "@zcode/adapters/config";
import { resolveAppRuntimeConfig } from "../../bootstrap/src/app/runtime-config.js";
import { createScriptWorkflowAgentRuntime } from "../../bootstrap/src/app/script-workflow-child-runtime.js";
import { PermissionService, defaultPermissionConfig } from "../../core/src/permission/service.js";
import { createToolRegistry, registerBuiltInTools } from "../../core/src/tool/index.js";
import { resolveToolPermission } from "../../core/src/tool/executor/permission-flow.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { createTestModelFactory } from "../../core/tests/test-runtime-model.js";
import { createRootTraceContext, createSessionId, createToolCallId } from "@zcode/contracts";
import {companionToolAccess} from "../../core/src/tool/session-control/companion-policy-openzwork.js";
import {resolveProjectMemoryRoot} from "../../core/src/memory/project-root.js";

import { fixture } from "../../../../../packages/services/test/fixtures/zbotCompanions-openzwork.js";

it("本人创建两个独立助理，岗位、工具与记忆按会话归属",async()=>{
  const f=await fixture();
  expect((await f.manager.manage()).enabled).toBe(false);
  await expect(f.create("默认关闭")).rejects.toThrow("先启用");
  await f.manager.manage({kind:"experiment",enabled:true});
  const [independent]=(await f.create("写作")).bots;
  expect((await f.projects.readProjects()).find((p) => p.name === "写作")?.roots[0]?.rootPath).toBe(independent!.workspace);
  const projectAssistant=(await f.create("项目资料")).bots[1]!;
  expect(f.sessions).toHaveLength(2);
  expect((await f.manager.scope({sessionId:projectAssistant.session,workspacePath:projectAssistant.workspace}))?.instruction).toContain("负责项目资料");
  expect(await f.manager.scope({sessionId:"sess_ordinary",workspacePath:f.project})).toBeUndefined();
  for (const target of [{sessionId:f.brain, workspacePath:join(f.base,"workspace")}, {sessionId:independent!.session, workspacePath:independent!.workspace}]) {
    expect((await f.manager.scope(target))?.instruction).toContain("回读实际文件");
  }
  expect(await f.manager.scope({sessionId:independent!.session,workspacePath:independent!.workspace})).toMatchObject({kind:"companion",active:true});
  const memory=(workspacePath:string)=>resolveProjectMemoryRoot({workspacePath,cliStorageRoot:f.tmp});
  expect(memory(projectAssistant.workspace)).not.toBe(memory(independent!.workspace));
  expect(memory(independent!.workspace)).not.toBe(memory(f.project));
  expect(await readFile(join(independent!.workspace,"profile.json"),"utf8")).toContain("负责写作");
  expect(await f.manager.handoff(f.brain,projectAssistant.session)).toBe(projectAssistant.revision);
  expect(await f.manager.handoff("sess_other",projectAssistant.session)).toBeNull();
  f.revoke();
  expect((await f.manager.scope({sessionId:projectAssistant.session,workspacePath:projectAssistant.workspace}))?.active).toBe(false);
});
it("只读绑定对子路径和别名生效，可写目录沿用模式，有只读绑定时 Shell 逐次确认",async()=>{
  const f=await fixture();const write=join(f.tmp,"output"),alias=join(f.tmp,"alias");
  await mkdir(write);await symlink(f.project,alias,process.platform==="win32"?"junction":"dir");
  const scope={kind:"companion" as const,active:true,instruction:"",bindings:[{path:await import("node:fs/promises").then(fs=>fs.realpath(f.project)),access:"read" as const},{path:await import("node:fs/promises").then(fs=>fs.realpath(write)),access:"write" as const}]};
  const check=(tool:string,input:unknown)=>companionToolAccess(scope,tool,input,f.tmp,f.base);
  expect(await check("Read",{file_path:join(alias,"notes")})).toBe("normal");
  expect(await check("Write",{file_path:join(alias,"new","notes")})).toBe("deny");
  expect(await check("Edit",{file_path:join(write,"notes")})).toBe("normal");
  // 只断言权限判定，不执行通用工具，也不连接外部 MCP。
  for (const tool of ["Bash", "PowerShell", "js", "CreateWorkflow", "AmendWorkflow", "FillWorkflowHole", "ResumeWorkflowRun", "EvalWorkflowSnippet", "Task", "Agent", "SendMessage", "mcp__fixture__lookup"])
    expect(await check(tool, {})).toBe("ask");
  expect(await companionToolAccess(scope, "catalogAlias", {}, f.tmp, f.base, undefined, true)).toBe("ask");
  expect(await companionToolAccess({...scope,active:false}, "Read", {}, f.tmp, f.base)).toBe("deny");
  expect(await check("SendToSession",{sessionId:"sess_any",prompt:"其他项目"})).toBe("deny");

  // SaveWorkflow：校验允许工作区、只读绑定（含软链）、全局目录与入参路径篡改。
  const saveInput = (extra: Record<string, unknown>) => ({ name: "daily-sync", description: "sync", scope: "project", script: "export default async () => {}", ...extra });
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({}), f.base, f.base)).toBe("normal");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({}), write, f.base)).toBe("normal");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({ scope: "global" }), f.base, f.base)).toBe("deny");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({}), f.tmp, f.base)).toBe("deny");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({}), alias, f.base)).toBe("deny");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({ path: join(f.base, ".zcode/workflows/other.dwf.ts") }), f.base, f.base)).toBe("deny");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({ name: "../escape" }), f.base, f.base)).toBe("deny");
  await mkdir(join(f.base, ".zcode"), { recursive: true });
  await symlink(f.project, join(f.base, ".zcode", "workflows"), process.platform === "win32" ? "junction" : "dir");
  expect(await companionToolAccess(scope, "SaveWorkflow", saveInput({}), f.base, f.base)).toBe("deny");

  // 绑定保存后路径变为软链，或大小写不敏感卷上只读子目录尚不存在（ENOENT 回退）时传入大写变体，仍须拒绝写入。
  expect(await companionToolAccess({ ...scope, bindings: [{ path: alias, access: "read" }] }, "Write", { file_path: join(f.project, "via-real.md") }, f.base, f.base)).toBe("deny");
  const roLower = join(f.base, "readonly_docs");
  await mkdir(roLower, { recursive: true });
  await writeFile(join(f.base, "case_probe.txt"), "1");
  const caseInsensitive = await lstat(join(f.base, "CASE_PROBE.TXT")).then(
    async (b) => {
      const a = await lstat(join(f.base, "case_probe.txt"));
      return a.dev === b.dev && a.ino === b.ino;
    },
    () => false,
  );
  const roReal = await import("node:fs/promises").then((fs) => fs.realpath(roLower));
  await rm(roLower, { recursive: true, force: true });
  const nestedScope = { kind: "companion" as const, active: true, instruction: "", bindings: [{ path: roReal, access: "read" as const }] };
  if (caseInsensitive) {
    expect(await companionToolAccess(nestedScope, "Write", { file_path: join(f.base, "READONLY_DOCS", "bypass.md") }, f.base, f.base)).toBe("deny");
  }

  // 真实 PermissionService + resolveToolPermission：本会话已有 run 命中 workflowOwner 免确认时，只读绑定仍强制逐次确认。
  const registry = createToolRegistry();
  registerBuiltInTools(registry, { includeDynamicWorkflow: true });
  const permissionService = new PermissionService(defaultPermissionConfig);
  const trace = createRootTraceContext({ sessionId: createSessionId("sess_companion") });
  for (const [toolName, input] of [
    ["AmendWorkflow", { run_id: "dwf_1", max_concurrency: 2, predecessor: { owned_by_this_session: true } }],
    ["FillWorkflowHole", { run_id: "dwf_1", hole_id: "h1", script: "return 1;", hole: { owned_by_this_session: true } }],
  ] as const) {
    const entry = registry.get(toolName)!;
    expect(permissionService.checkPermission({ toolName, input, riskLevel: entry.metadata.riskLevel, mode: "yolo", workingDirectory: f.base }, entry.permission!).ruleId).toBe("rule.session.workflowOwner");
    const asked: string[] = [];
    const outcome = await resolveToolPermission({
      registry,
      permissionService,
      permissionBroker: { requestPermission: async (req) => { asked.push(req.toolName); return { decision: "deny", reason: "declined" }; } },
      emitEvent: async () => undefined,
      sessionId: createSessionId("sess_companion"),
      traceContext: trace,
      getMode: () => "yolo",
      getWorkingDirectory: () => f.base,
      getWorkspaceRoot: () => f.base,
      resolveZbotScope: async () => scope,
    } as never, { id: createToolCallId("call_" + toolName), name: toolName, input }, entry, input, { additionalContexts: [] }, "yolo", trace);
    expect(asked).toEqual([toolName]);
    expect(outcome.allowed).toBe(false);
  }
});

it("定时结果按原回合补取，晚到的普通答复不进入核心面板或自动汇报", async () => {
  const { followCompanions } = await import("../src/companion-activity.js");
  const { newState } = await import("../src/contract.js");
  const { inputDigest } = await import("../src/requests.js");
  const state = newState();
  const run = {id:"run-original",session:"sess_peer",name:"资料",at:1,status:"completed"};
  const bot = {id:"peer",name:"资料",session:"sess_peer",waiting:true};
  let readable = false;
  const readRows = vi.fn(async () => {
    if (!readable) throw new Error("会话暂不可读");
    return {hasMore:false,logEpoch:"log",rows:[
      {rowId:1,kind:"turnHeader",turnId:"turn-a",state:"completedSuccess",sourceCommandId:run.id},
      {rowId:2,kind:"assistantText",turnId:"turn-a",state:"complete",text:"本次定时结果"},
      {rowId:3,kind:"artifact",turnId:"turn-a",displayName:"核对单",artifactVersionId:"v1"},
      {rowId:4,kind:"turnHeader",turnId:"turn-b",state:"completedSuccess",sourceCommandId:"manual"},
      {rowId:5,kind:"assistantText",turnId:"turn-b",state:"complete",text:"后来手动交办的回答"},
    ]};
  });
  const show = vi.fn(async () => {});
  const follow = followCompanions({sessions:{zbotCompanionActivity:async()=>({bots:[bot],runs:[run]}),readSession:async()=>({}),readRows},notifications:{show}} as never,
    state,{changed(){},save:async()=>{},automatic:()=>true,report(){},locale:()=>"zh",error(){}});
  try {
    await vi.waitFor(() => expect(follow.snapshot().runs).toHaveLength(1));
    expect(state.events).toHaveLength(0);
    readable = true;
    await follow.changed();
    const delivery = {text:"本次定时结果",files:["核对单"]};
    expect(follow.snapshot().runs[0]?.delivery).toEqual(delivery);
    expect(state.events).toMatchObject([{commandId:run.id,sessionId:bot.session,delivery}]);
    expect(follow.snapshot(inputDigest("run/"+run.id)).focus).toBe("run/"+run.id);
    expect(follow.snapshot(inputDigest("waiting/"+bot.session)).focus).toBe("waiting/"+bot.session);
    await follow.changed();
    expect(state.events).toHaveLength(1);
    expect(show).toHaveBeenCalledTimes(2);
  } finally { follow.dispose(); }
});

it("CLI 组装后的核心读取新名册，小 bot 每轮核对岗位与暂停状态", async () => {
  const f = await fixture();
  const requests: string[] = [];
  function start(sessionId: string, workspacePath: string) {
    const { runtimeConfig } = resolveAppRuntimeConfig({
      workingDirectory: workspacePath,
      cliStorageRoot: f.tmp,
      subagentOutputRootDir: f.tmp,
      configResult: createConfig({ env: {}, skipUserConfig: true, workingDirectory: workspacePath }),
      mcpConfiguration: {},
      options: {
        runtimeConfig: {
          modelSelection: { providerId: "test", modelId: "fixture" },
          modelStreaming: "off",
          titleGeneration: { enabled: false },
          resolveZbotScope: () => f.manager.scope({ sessionId, workspacePath }),
        },
      },
    });
    return createTestAgentRuntime(createSessionId(sessionId), runtimeConfig, {
      eventStore: createTestSessionEventStore(),
      modelFactory: createTestModelFactory({
        async generateText(request) {
          requests.push(JSON.stringify(request.messages));
          return { text: "已核对", finishReason: "stop", usage: {} };
        },
      }),
    });
  }
  const core = start(f.brain, join(f.base, "workspace"));
  await core.executeTurn("查看当前名册");
  expect(requests.at(-1)).not.toContain("负责调研");
  await f.manager.manage({ kind: "experiment", enabled: true });
  const peer = (await f.create("调研")).bots[0]!;
  await core.executeTurn("再次查看名册");
  expect(requests.at(-1)).toContain("负责调研");
  expect(requests.at(-1)).toContain(peer.session);
  const runtime = start(peer.session, peer.workspace);
  await runtime.executeTurn("核对我的岗位");
  expect(requests.at(-1)).toContain("负责调研");
  await f.manager.manage({ kind: "pause", id: peer.id, revision: peer.revision });
  const count = requests.length;
  await runtime.executeTurn("再次核对岗位");
  expect(requests.length).toBe(count);
});

it("同项目助理共享项目记忆，岗位和资料故障只作用于指定会话", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  const independent = (await f.create("写作")).bots[0]!;
  const empty = await f.projects.saveProject({name:"空项目",roots:[]});
  const removed = await f.projects.saveProject({name:"已删除项目",roots:[f.project],primaryRoot:f.project});
  await f.projects.deleteProject(removed.id);
  const available = (await f.manager.manage()).projects;
  expect(available.map((p) => p.id)).toEqual([f.projectId]);
  for (const id of ["remote", removed.id, empty.id, "missing"]) {
    await expect(f.create("无效项目", id)).rejects.toThrow("本机项目");
  }
  const a = (await f.create("资料", f.projectId)).bots.at(-1)!;
  const b = (await f.create("校对", f.projectId)).bots.at(-1)!;
  expect(a.session).not.toBe(b.session);
  expect(a.workspace).toBe(f.project);
  expect(b.workspace).toBe(f.project);
  const scope = (sessionId: string) => f.manager.scope({ sessionId, workspacePath: f.project });
  expect((await scope(a.session))?.instruction).toContain("负责资料");
  expect((await scope(b.session))?.instruction).toContain("负责校对");
  expect(await scope("sess_ordinary")).toBeUndefined();
  const memory = resolveProjectMemoryRoot({ workspacePath: a.workspace, cliStorageRoot: f.tmp });
  expect(memory).not.toBe(resolveProjectMemoryRoot({ workspacePath: independent.workspace, cliStorageRoot: f.tmp }));
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "MEMORY.md"), "项目共用的约定");
  await f.manager.manage({ kind: "remove", id: a.id, revision: a.revision, eraseName: a.name });
  expect(await readFile(join(memory, "MEMORY.md"), "utf8")).toBe("项目共用的约定");
  await expect(readFile(join(f.base, "bots", a.id, "workspace", "profile.json"))).rejects.toMatchObject({code:"ENOENT"});
  expect(await readFile(join(f.base, "bots", b.id, "workspace", "profile.json"), "utf8")).toContain("负责校对");
  const roster = await f.repo.zbotRoster();
  roster.edit(b.id, b.revision, b.name, "unreadable");
  await expect(scope(b.session)).rejects.toThrow();
  expect(await scope("sess_ordinary")).toBeUndefined();
  expect((await f.manager.scope({sessionId:f.brain,workspacePath:join(f.base,"workspace")}))?.instruction).toContain(independent.session);
  const damaged = (await f.manager.manage()).unreadableBots!.find((item) => item.id === b.id)!;
  expect(damaged.name).toBe(b.name);
  await f.manager.manage({kind:"remove",id:b.id,revision:damaged.revision});
  expect((await f.manager.manage()).bots.some((item) => item.id === b.id)).toBe(false);
  expect(await readFile(join(f.base,"bots",b.id,"workspace","profile.json"),"utf8")).toContain("负责校对");
});

it("浏览器与 CLI 向本人选定的小 bot 发送，重复提交只接纳一次",async()=>{
  const {companionChats}=await import("../src/companion-chat.js");
  const f=await fixture();
  const id=randomUUID(),session="sess_companion";
  let active=true;
  const send=vi.fn(async()=>({admission:"accepted"}));
  const chat=companionChats({extension:{dataPath:f.base},sessions:{
    zbotCompanionActivity:async()=>({bots:active?[{id,session,name:"写作",waiting:false}]:[],runs:[]}),
    sendToSession:send,readRows:async()=>({rows:[{kind:"assistantText",rowId:1,turnId:"t",text:"已整理"}]})
  }} as never);
  const request=randomUUID();
  expect((await chat.list())[0]?.id).toBe(id);
  expect((await chat.read(id)).messages[0]?.text).toBe("已整理");
  expect((await chat.send(id,"整理资料",request)).accepted).toBe(true);
  await chat.send(id,"整理资料",request);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]).toEqual([{sessionId:session,requestId:"companion/"+id+"/"+request,prompt:"整理资料"}]);
  await expect(chat.send(id,"另一份资料",request)).rejects.toThrow("其他工作");
  active=false;
  await expect(chat.send(id,"再整理一次",randomUUID())).rejects.toThrow("已启用");
});

it("历史窗口滑动和重启不会重报旧运行，新运行仍通知一次", async () => {
  const {followCompanions} = await import("../src/companion-activity.js");
  const {newState} = await import("../src/contract.js");
  const state = newState();
  const records = Array.from({ length: 105 }, (_, i) => ({ id: "r"+(105-i),at:105-i,session:"peer",name:"资料",status:"failed" }));
  state.companionRunIds = records.slice(0,100).map(r => r.id).reverse();
  const show = vi.fn(async () => {});
  const start = () => followCompanions({sessions:{zbotCompanionActivity:async()=>({bots:[],runs:records.slice(0,100)})},notifications:{show}} as never, state,
    {changed(){},save:async()=>{},automatic:()=>true,report(){},locale:()=>"zh",error(e){ throw e; }});
  let tracker = start();
  try {
    await tracker.changed();
    records.shift();
    for (let n=0;n<4;n++) await tracker.changed();
    tracker.dispose();
    tracker=start();
    await tracker.changed();
    expect(show).not.toHaveBeenCalled();
    expect(state.events).toEqual([]);
    records.unshift({ ...records[0]!, id:"next", at:106 });
    await tracker.changed();
    await tracker.changed();
    expect(state.events.map(e=>e.commandId)).toEqual(["next"]);
    expect(show).toHaveBeenCalledTimes(1);
  } finally { tracker.dispose(); }
});

it("子代理与动态工作流子任务保留自己的提示，父岗位停用后不再启动模型", async () => {
  const { tmp, project } = await fixture();
  let active = true;
  const modelCalls: string[] = [];
  const modelFactory = createTestModelFactory({
    async generateText(request) { modelCalls.push(JSON.stringify(request.messages)); return {text:"done",finishReason:"stop",usage:{}}; },
  });
  const runtimeConfig = {
    workingDirectory:tmp,workspaceRoot:tmp,modelStreaming:"off" as const,mode:"build" as const,
    subagents:{enabled:true},titleGeneration:{enabled:false},
    resolveZbotScope:async()=>({kind:"companion" as const, active, bindings:[{path:project,access:"read" as const}], instruction:"PARENT_ROLE_ONLY"}),
  };
  const runtime = createTestAgentRuntime(createSessionId("sess_parent"), runtimeConfig, {
    eventStore:createTestSessionEventStore(), modelFactory,
  });
  const port = (runtime as unknown as import("../../core/src/runtime/internal.js").AgentRuntimeInternal).subagentPort!;
  const request = {agentType:"Explore",description:"review",prompt:"Return done",sessionId:runtime.sessionId,
    turnId:"turn" as never,trace:runtime.rootTraceContext,workingDirectory:tmp,workspaceRoot:tmp};
  const wfChild = await createScriptWorkflowAgentRuntime({
    childSessionId: createSessionId("sess_dwf_actor"),
    request: { prompt: "Actor work" },
    traceContext: runtime.rootTraceContext,
    deps: {
      appOptions: {},
      appVersion: "0.0.0-test",
      configResult: createConfig({ env: {}, skipUserConfig: true, workingDirectory: tmp }),
      fileSystemPort: {} as never,
      imageProcessorPort: {} as never,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
      modelFactory,
      permissionService: new PermissionService(defaultPermissionConfig),
      pluginSkillRoots: [],
      runtime,
      runtimeConfig,
      sessionId: runtime.sessionId,
      sessionStore: undefined as never,
      storageRoot: tmp,
      workingDirectory: tmp,
    },
  });
  try {
    await port.run(request);
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0]).not.toContain("PARENT_ROLE_ONLY");
    await wfChild.executeTurn("Actor work");
    expect(modelCalls).toHaveLength(2);
    expect(modelCalls[1]).not.toContain("PARENT_ROLE_ONLY");
    const forkRoot = createTestAgentRuntime(
      createSessionId("sess_fork_root"),
      { ...runtimeConfig, parentSessionId: runtime.sessionId, taskType: "fork" },
      { eventStore: createTestSessionEventStore(), modelFactory },
    );
    try {
      await forkRoot.executeTurn("Fork root work");
      expect(modelCalls).toHaveLength(3);
      expect(modelCalls[2]).toContain("PARENT_ROLE_ONLY");
    } finally {
      await forkRoot.closeBrowserSession();
    }
    active = false;
    await port.run(request);
    await wfChild.executeTurn("Actor work after pause");
    expect(modelCalls).toHaveLength(3);
  } finally { await wfChild.close(); await port.close?.(); await runtime.closeBrowserSession(); }
});

it("运行回执有界保留二百条并单调推进历史水位，删去近期记录不重报且待补交付可恢复", async () => {
  const { followCompanions, COMPANION_RUN_ID_LIMIT } = await import("../src/companion-activity.js");
  const { newState } = await import("../src/contract.js");
  const { loadState, saveState } = await import("../src/storage.js");
  const { tmp } = await fixture();
  const state = newState();
  const runs: Array<{ id: string; at: number; session: string; name: string; status: "failed" | "completed" }> = [];
  let canReadDelivery = false;
  const show = vi.fn(async () => {});
  const start = (targetState = state) =>
    followCompanions(
      {
        sessions: {
          zbotCompanionActivity: async () => ({ bots: [], runs: runs.slice(0, 100) }),
          readSession: async () => ({}),
          readRows: async () => {
            if (!canReadDelivery) throw new Error("transcript unavailable");
            return {
              hasMore: false,
              logEpoch: "log",
              rows: [
                { rowId: 1, kind: "turnHeader", turnId: "turn-205", state: "completedSuccess", sourceCommandId: "r205" },
                { rowId: 2, kind: "assistantText", turnId: "turn-205", state: "complete", text: "已补齐交付摘要" },
              ],
            };
          },
        },
        notifications: { show },
      } as never,
      targetState,
      {
        changed() {},
        save: (indexChanged) => saveState(tmp, targetState, indexChanged),
        automatic: () => true,
        report() {},
        locale: () => "zh",
        error(e) {
          throw e;
        },
      },
    );
  let tracker = start();
  try {
    // 累计产生 240 条小 bot 运行（第 205 条为 completed 但初次暂不可读交付，其余为 failed）。
    for (let i = 1; i <= 240; i++) {
      runs.unshift({
        id: "r" + i,
        at: i * 10,
        session: "sess_peer",
        name: "巡检助手",
        status: i === 205 ? "completed" : "failed",
      });
      await tracker.changed();
    }
    expect(state.companionRunIds?.length).toBeLessThanOrEqual(COMPANION_RUN_ID_LIMIT);
    expect(state.companionHistoryFloor).toBeTruthy();
    expect(state.events.some((e) => e.commandId === "r205")).toBe(false);

    // 交付恢复可读后，仍在可见窗口内的 r205 正常补报一次。
    canReadDelivery = true;
    await tracker.changed();
    expect(state.events.filter((e) => e.commandId === "r205")).toHaveLength(1);

    // 删去最近 180 条运行，使早已从 companionRunIds 淘汰的 r1..r60 重新进入 LIMIT 100 可见页，不重发汇报或通知。
    const eventsBeforeDelete = state.events.length;
    const noticesBeforeDelete = show.mock.calls.length;
    runs.splice(0, 180);
    await tracker.changed();
    expect(state.events).toHaveLength(eventsBeforeDelete);
    expect(show).toHaveBeenCalledTimes(noticesBeforeDelete);

    // 落盘与重开后仍维持 <= 200 条回执与历史水位；损坏的 floor 会被清理而不阻塞加载。
    tracker.dispose();
    const reloaded = await loadState(tmp);
    expect(reloaded.companionRunIds?.length).toBeLessThanOrEqual(COMPANION_RUN_ID_LIMIT);
    expect(reloaded.companionHistoryFloor).toEqual(state.companionHistoryFloor);
    tracker = start(reloaded);
    await tracker.changed();
    expect(reloaded.events).toHaveLength(eventsBeforeDelete);

    const rawState = JSON.parse(await readFile(join(tmp, "state.json"), "utf8")) as Record<string, unknown>;
    rawState.companionHistoryFloor = { at: "corrupted", id: 123 };
    await writeFile(join(tmp, "state.json"), JSON.stringify(rawState));
    const sanitized = await loadState(tmp);
    expect(sanitized.companionHistoryFloor).toBeUndefined();
  } finally {
    tracker.dispose();
  }
});
