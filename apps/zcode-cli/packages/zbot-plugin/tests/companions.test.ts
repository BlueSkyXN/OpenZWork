import {mkdtemp,mkdir,readFile,rm,symlink,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {afterEach,expect,it,vi} from "vitest";
import { createConfig } from "@zcode/adapters/config";
import { resolveAppRuntimeConfig } from "../../bootstrap/src/app/runtime-config.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { createTestModelFactory } from "../../core/tests/test-runtime-model.js";
import { createSessionId } from "@zcode/contracts";
import { TaskIndexRepo } from "../../../../../packages/services/src/session/taskIndexRepo.js";
import { createProjectService } from "../../../../../packages/services/src/project/index.js";
import {AutomationRepo} from "../../../../../packages/services/src/session/automationRepo.js";
import {createZbotCompanionManager} from "../../../../../packages/services/src/extensions/zbot-companion-manager-openzwork.js";
import {ZbotRunBudget} from "../../../../../packages/services/src/extensions/zbot-budget-openzwork.js";
import {companionToolAccess} from "../../core/src/tool/session-control/companion-policy-openzwork.js";
import {resolveProjectMemoryRoot} from "../../core/src/memory/project-root.js";
import type {ZbotCompanionForm} from "@zcode/shared/extension-host";

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanups.splice(0))await fn();});
async function fixture(){
  const tmp=await mkdtemp(join(tmpdir(),"companion-system-"));
  const base=join(tmp,"zbot@zcode-plugins-official"), project=join(tmp,"project");
  await Promise.all([mkdir(join(base,"workspace"),{recursive:true}),mkdir(project)]);
  const brain="sess_core";
  await writeFile(join(base,"state.json"),JSON.stringify({brainId:brain}));
  const budgetFile=join(tmp,"budget.sqlite");
  const database=join(tmp,"tasks-index.sqlite");
  const repo=new AutomationRepo(database);
  const projectIndex = new TaskIndexRepo(undefined, "local", database);
  cleanups.push(async () => { projectIndex.close(); repo.close(); await rm(tmp, {recursive:true,force:true}); });
  const projects = createProjectService({ repository: () => projectIndex.getProjectRepository(),
    workspaceDirectory: tmp, ownerHostId: "local" });
  const localProject = await projects.saveProject({ name:"演示项目", roots:[project], primaryRoot:project });
  const sessions:string[]=[];
  const owner={
    async sendConversationCommandV4({workspacePath, projectId, envelope}: {
      workspacePath: string; projectId: string;
      envelope: { clientId:string; commandId:string; payload:{sessionId:string;firstInput?:unknown;additionalDirectories?:string[]} }
    }){
      expect(envelope.payload.firstInput).toBeUndefined();
      const placement = (await projectIndex.getProjectRepository()).reserveCreatedTask({
        task: {workspacePath, taskId: envelope.payload.sessionId}, projectId,
        creationCommand: {clientId:envelope.clientId, commandId:envelope.commandId},
        additionalDirectories: envelope.payload.additionalDirectories,
      });
      sessions.push(placement.taskId);
      return {result:{type:"createSession",sessionId:placement.taskId}};
    },
    supportsZbotCompanionScope:async()=>true,
    listSessions:async()=>[{sessionId:brain,model:{modelId:"base",providerId:"local"}}],
  };
  const tasks={renameTask:vi.fn(async()=>({})),archiveTask:vi.fn(async()=>({})),resumeTask:async()=>({traceId:"trace"}),setAutomationSessionConfig:vi.fn(async()=>[])};
  let granted=true;
  const args={repo,models:{getView:async()=>({providers:[],preferredSelection:{providerId:"local",modelId:"base"}})},
    projects,
    agent:owner,tasks,cipher:{encrypt:(v:string)=>"sealed/"+v,decrypt:(v:string)=>v.slice(7)},dataDirectory:async()=>base,granted:()=>granted,appControl:()=>({sourceServerId:"local"}),budgetFile,cliStorageRoot:tmp};
  const manager=createZbotCompanionManager(args as never);
  const create=(name:string,projectId:string|null=null,bindings:ZbotCompanionForm["bindings"]=[])=>manager.manage({kind:"create",id:randomUUID(),form:{name,projectId,bindings,model:"",mode:"build",role:"负责"+name}});
  return {tmp,base,project,projectId:localProject.id,projects,brain,budgetFile,repo,manager,create,sessions,tasks,revoke:()=>{granted=false;}};
}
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
it("定时暂停保留归属，删除后不能启用；重新指定承接者只改变将来的目标",async()=>{
  const f=await fixture();
  await f.manager.manage({kind:"experiment",enabled:true});
  const [who]=(await f.create("写作")).bots;
  const other=(await f.create("项目资料")).bots[1]!;
  const bound={workspacePath:who!.workspace,targetTaskId:who!.session,title:"跟进",prompt:"检查",cronExpr:"0 * * * *",recurring:true};
  const p=await f.repo.create(bound,{nextRunAt:Date.now()+3600000});
  expect((await f.manager.projection([])).plans).toMatchObject([{id:p.automationId,managedByRoster:true}]);
  await f.repo.ensureRunClaimed({runId:"first",automationId:p.automationId,workspaceKey:who!.workspace,trigger:"schedule",scheduledAt:Date.now()});
  await f.repo.markRunOutcome("first","succeeded");
  await f.manager.manage({kind:"experiment",enabled:false});
  expect(await f.repo.get(p.automationId)).toMatchObject({enabled:false,targetTaskId:who!.session});
  await f.manager.manage({kind:"experiment",enabled:true});
  expect((await f.repo.get(p.automationId))?.enabled).toBe(true);
  const paused=(await f.manager.manage({kind:"pause",id:who!.id,revision:who!.revision})).bots[0]!;
  expect((await f.manager.manage()).plans[0]?.ownerId).toBe(who!.id);
  const removed=await f.manager.manage({kind:"remove",id:paused.id,revision:paused.revision});
  expect(removed.plans[0]).toMatchObject({ownerId:null,enabled:false,originalSession:who!.session});
  expect(f.tasks.archiveTask).toHaveBeenCalledWith({workspacePath:who!.workspace,taskId:who!.session});
  await expect(f.repo.setEnabled(p.automationId,true)).rejects.toThrow("承接者");
  await f.manager.manage({kind:"reassign",plan:p.automationId,to:other.id});
  expect(await f.repo.get(p.automationId)).toMatchObject({enabled:false,targetTaskId:other.session,workspacePath:other.workspace});
  await f.manager.manage({kind:"plan",plan:p.automationId,enabled:true});
  await expect(f.repo.getModelSelectionForDispatch(p.automationId, other.workspace)).resolves.toBeUndefined();
  const reopened=await f.repo.zbotRoster();
  expect(reopened.recentRuns()[0]).toMatchObject({bot:who!.id,session:who!.session,name:"写作"});
  expect(await readFile(join(who!.workspace,"profile.json"),"utf8")).toContain("写作");
});
it("核心定时转交在发送前共计两轮，同一目标命令重试复用，手动立即运行不占额度",async()=>{
  const f=await fixture();await f.manager.manage({kind:"experiment",enabled:true});
  const [bot]=(await f.create("写作")).bots;
  const workspacePath=join(f.base,"workspace");
  const p=await f.repo.create({workspacePath,targetTaskId:f.brain,title:"每小时",prompt:"核对",cronExpr:"0 * * * *",recurring:true},{nextRunAt:Date.now()+3600000});
  const budget=new ZbotRunBudget(f.budgetFile);await budget.update({daily:2,minutes:15});
  await f.repo.ensureRunClaimed({runId:"r",automationId:p.automationId,workspaceKey:workspacePath,trigger:"schedule",scheduledAt:Date.now()});
  await budget.reserve("schedule/r","schedule",p.title,p.automationId);
  const binding={workspacePath,callerSessionId:f.brain,automationRunId:"r"};
  const target={sessionId:bot!.session};
  await f.manager.reserveHandoff(binding as never,target,"work");
  await f.manager.reserveHandoff(binding as never,target,"work");
  expect((await budget.snapshot()).count).toBe(2);
  await expect(f.manager.reserveHandoff(binding as never,target,"second")).rejects.toThrow("上限");
  await f.repo.ensureRunClaimed({runId:"manual",automationId:p.automationId,workspaceKey:workspacePath,trigger:"manual",scheduledAt:null});
  expect(await f.manager.reserveHandoff({...binding,automationRunId:"manual"} as never,target,"manual-work")).toBeUndefined();
});
it("只读绑定对子路径和别名生效，可写目录沿用模式，有只读绑定时 Shell 逐次确认",async()=>{
  const f=await fixture();const write=join(f.tmp,"output"),alias=join(f.tmp,"alias");
  await mkdir(write);await symlink(f.project,alias,process.platform==="win32"?"junction":"dir");
  const scope={kind:"companion" as const,active:true,instruction:"",bindings:[{path:await import("node:fs/promises").then(fs=>fs.realpath(f.project)),access:"read" as const},{path:await import("node:fs/promises").then(fs=>fs.realpath(write)),access:"write" as const}]};
  const check=(tool:string,input:unknown)=>companionToolAccess(scope,tool,input,f.tmp,f.base);
  expect(await check("Read",{file_path:join(alias,"notes")})).toBe("normal");
  expect(await check("Write",{file_path:join(alias,"new","notes")})).toBe("deny");
  expect(await check("Edit",{file_path:join(write,"notes")})).toBe("normal");
  expect(await check("Bash",{command:"pwd"})).toBe("ask");
  expect(await check("SendToSession",{sessionId:"sess_any",prompt:"其他项目"})).toBe("deny");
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

it("名册满时不创建独立项目和目录", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  for (let i = 0; i < 10; i++) await f.create("助理" + i);
  const projects = await f.projects.readProjects({ hostId: "local" });
  const id = randomUUID();
  await expect(
    f.manager.manage({
      kind: "create",
      id,
      form: { name: "第十一位", role: "", model: "", mode: "build", projectId: null, bindings: [] },
    }),
  ).rejects.toThrow("10");
  expect(await f.projects.readProjects({ hostId: "local" })).toEqual(projects);
  await expect(readFile(join(f.base, "bots", id))).rejects.toMatchObject({ code: "ENOENT" });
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
