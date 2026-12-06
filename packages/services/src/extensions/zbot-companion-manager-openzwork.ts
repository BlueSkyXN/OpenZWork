import { ZbotRunBudget } from "./zbot-budget-openzwork.js";
import { companionProjects, prepareCompanionProject } from "./zbot-companion-projects-openzwork.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import { projectMemoryDirectoryName } from "@zcode/shared/data-directory";
import type { ZbotRuntimeScope, ModelSelection } from "@zcode/shared";
import type { CredentialCipher } from "@zcode/shared/credential-security";
import {
  zbotCompanionCommandSchema,
  zbotCompanionFormSchema,
  type ZbotCompanionForm,
  type ZbotCompanions,
  type ZbotCompanionCommand,
} from "@zcode/shared/extension-host";
import type { AutomationRepo } from "#src/session/automationRepo.js";
import type { IProjectService } from "#src/project/contract.js";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import type { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import type { IZCodeTaskService } from "#src/index.js";

const storedSchema = z.strictObject({
  kind: z.literal("zbot-companion-v1"),
  id: z.string().uuid(),
  session: z.string(),
  workspace: z.string(),
  core: z.string(),
  project: z.string(),
  form: zbotCompanionFormSchema,
});
type Stored = z.infer<typeof storedSchema>;
const memoryInstructions =
  "用户要求记住、更正、忘记或列出约定时，使用当前会话系统提示给出的项目记忆目录。按 CLI 记忆规则维护条目和索引，修改后回读实际文件，在答复中列出变更和文件路径。列出约定时只读取。若当前没有记忆目录，提示在桌面「设置 → 记忆」中开启。由用户填写的岗位和资料只通过设置修改。";
type Row =
  Awaited<ReturnType<AutomationRepo["zbotRoster"]>> extends { list(): (infer T)[] } ? T : never;

export function createZbotCompanionManager(deps: {
  repo: AutomationRepo;
  projects: IProjectService;
  agent: IZCodeAgentService;
  tasks: IZCodeTaskService;
  budgetFile: string;
  models: IModelSelectionService;
  cipher: CredentialCipher;
  dataDirectory: () => Promise<string | undefined>;
  granted: () => boolean;
  appControl: () => AppControlServiceHandle | undefined;
  cliStorageRoot: string;
}) {
  async function data() {
    const path = await deps.dataDirectory();
    if (!path || !deps.granted()) throw new Error("请在桌面启用 Zbot 并授予会话权限。");
    return path;
  }
  async function core(path: string) {
    const state = JSON.parse(
      await readFile(join(path, "state.json"), "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
        throw error;
      }),
    );
    return typeof state.brainId === "string" ? state.brainId : null;
  }
  async function decode(row: Row): Promise<Stored> {
    const text = await deps.cipher.decrypt(row.config);
    const item = storedSchema.parse(JSON.parse(text));
    if (
      text === row.config ||
      item.id !== row.id ||
      item.session !== row.session ||
      item.workspace !== row.workspace
    )
      throw new Error("小 bot 归属记录无法核对，请在桌面查看设置。");
    return item;
  }
  async function normalized(form: ZbotCompanionForm) {
    const paths = await Promise.all(
      form.bindings.map(async (binding) => {
        if (!isAbsolute(binding.path)) throw new Error("请选择附加目录的绝对路径。");
        const path = await realpath(binding.path);
        if (!(await stat(path)).isDirectory()) throw new Error("附加绑定须是目录。");
        return { ...binding, path };
      }),
    );
    if (new Set(paths.map((p) => p.path)).size !== paths.length)
      throw new Error("同一目录只需绑定一次。");
    return { ...form, bindings: paths };
  }
  async function selection(
    form: ZbotCompanionForm,
    brain: string,
    base: string,
  ): Promise<ModelSelection | undefined> {
    const view = await deps.models.getView();
    if (!form.model) {
      const [original] = await deps.agent.listSessions({
        workspacePath: join(base, "workspace"),
        sessionIds: [brain],
      });
      return original?.model ?? view.preferredSelection;
    }
    for (const provider of view.providers) {
      const model = provider.models.find(
        (m) => provider.providerId + "/" + m.modelId === form.model,
      );
      if (provider.config.visibility === "hidden" || !model) continue;
      const reasoningLevel = model.config.optionSpecs.reasoningLevel.values.at(-1);
      return {
        providerId: provider.providerId,
        modelId: model.modelId,
        ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
      };
    }
    throw new Error("请重新选择可用模型。");
  }
  async function writeProfile(base: string, item: Stored) {
    await atomicWritePrivateTextFile(
      join(base, "bots", item.id, "workspace", "profile.json"),
      JSON.stringify({ name: item.form.name, role: item.form.role }, null, 2) + "\n",
    );
  }
  async function createSession(item: Stored, path: string) {
    await writeProfile(path, item);
    if (!(await deps.agent.supportsZbotCompanionScope?.({ workspacePath: item.workspace })))
      throw new Error("请更新桌面与本机 CLI 后重试创建小 bot。");
    const modelSelection = await selection(item.form, item.core, path);
    const ack = await deps.agent.sendConversationCommandV4({
      workspacePath: item.workspace,
      projectId: item.project,
      envelope: {
        type: "createSession",
        clientId: "zbot-desktop",
        commandId: "zbot-create-" + item.id,
        sessionId: null,
        issuedAt: Date.now(),
        payload: {
          workspaceId: item.workspace,
          sessionId: item.session,
          permissionScope: "session",
          additionalDirectories: item.form.bindings.map((b) => b.path),
          config: { modelSelection, mode: item.form.mode },
        },
      },
    });
    if (ack.result?.type !== "createSession" || ack.result.sessionId !== item.session)
      throw new Error("创建回执尚未核实，请在桌面重试同一小 bot。");
    await deps.tasks.renameTask({
      workspacePath: item.workspace,
      taskId: item.session,
      title: item.form.name,
    });
    (await deps.repo.zbotRoster()).finish(item.id);
  }
  async function snapshot(base: string): Promise<ZbotCompanions> {
    const records = await deps.repo.zbotRoster();
    const enabled = records.enabled();
    const rows = enabled ? records.list() : [];
    const [projects, view, configs] = await Promise.all([
      enabled ? companionProjects(deps.projects, deps.appControl()?.sourceServerId, base) : [],
      deps.models.getView(),
      Promise.allSettled(rows.map(decode)),
    ]);
    const bots: ZbotCompanions["bots"] = [];
    const unreadableBots: NonNullable<ZbotCompanions["unreadableBots"]> = [];
    for (const [index, result] of configs.entries()) {
      const { id, name, session, workspace, state, revision } = rows[index]!;
      if (result.status === "fulfilled")
        bots.push({ ...result.value.form, id, session, workspace, state, revision });
      else unreadableBots.push({ id, name, revision });
    }
    return {
      enabled,
      bots,
      unreadableBots,
      projects: projects.map(({ id, name }) => ({ id, name })),
      models: view.providers
        .filter((p) => p.config.visibility !== "hidden")
        .flatMap((p) => p.models.map((m) => p.providerId + "/" + m.modelId)),
      plans: records.plans().map((p) => ({ ...p, enabled: !!p.enabled })),
    };
  }
  async function eraseBody(base: string, item: Stored) {
    const container = join(base, "bots");
    const body = join(container, item.id);
    if (relative(container, body) !== item.id) throw new Error("资料目录无法核对。");
    try {
      if ((await lstat(container)).isSymbolicLink() || (await lstat(body)).isSymbolicLink())
        throw new Error("资料目录已改变，请核对后重试。");
      await rm(body, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (!item.form.projectId) {
      const memories = join(deps.cliStorageRoot, "memories", "projects");
      const folder = join(memories, projectMemoryDirectoryName(item.workspace));
      const actual = await realpath(folder).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      });
      if (
        actual &&
        dirname(actual) === (await realpath(memories)) &&
        basename(actual) === basename(folder)
      )
        await rm(folder, { recursive: true, force: true });
    }
  }
  async function mutate(raw?: ZbotCompanionCommand): Promise<ZbotCompanions> {
    const base = await data();
    if (!raw) return snapshot(base);
    const cmd = zbotCompanionCommandSchema.parse(raw);
    const records = await deps.repo.zbotRoster();
    if (cmd.kind === "experiment") {
      records.setEnabled(cmd.enabled);
      return snapshot(base);
    }
    if (cmd.kind === "reassign") {
      const brain = await core(base);
      if (cmd.to === "core") {
        if (!brain) throw new Error("请先建立核心 Zbot 会话。");
        records.reassign(cmd.plan, {
          id: "core",
          session: brain,
          workspace: join(base, "workspace"),
          bindings: [],
          project: null,
        });
      } else {
        const row = records.row(cmd.to);
        if (!row) throw new Error("请选择承接的小 bot。");
        const item = await decode(row);
        records.reassign(cmd.plan, { ...item, bindings: item.form.bindings.map((b) => b.path) });
      }
      return snapshot(base);
    }
    if (cmd.kind === "plan") {
      const plan = records.plans().find((p) => p.id === cmd.plan);
      if (!plan?.ownerId) throw new Error("请先为计划选择承接者。");
      if (!["active", "paused"].includes(plan.status)) throw new Error("请选择仍可启停的计划。");
      await deps.repo.setEnabled(cmd.plan, cmd.enabled);
      return snapshot(base);
    }
    if (!records.enabled()) throw new Error("请先启用小 bot。");
    if (cmd.kind === "create") {
      let row = records.row(cmd.id);
      if (!row) {
        // 管理命令持有跨窗口文件锁；先核对名额，避免超限后留下空目录和项目。
        records.assertCapacity();
        const brain = await core(base);
        if (!brain) throw new Error("请先向核心 Zbot 发送一条消息。");
        const form = await normalized(cmd.form);
        const body = join(base, "bots", cmd.id, "workspace");
        await selection(form, brain, base);
        let projectId = form.projectId;
        let workspace: string;
        if (projectId) {
          ({ workspacePath: workspace } = await prepareCompanionProject(
            deps.projects,
            deps.appControl()?.sourceServerId,
            base,
            projectId,
          ));
        } else {
          await mkdir(body, { recursive: true, mode: 0o700 });
          // 先按目录复用，再按项目 ID 命名；重试将返回同一本体区项目。
          const project = await deps.projects.saveProject({
            roots: [body],
            reuseExistingRoot: true,
          });
          if (project.name !== form.name)
            await deps.projects.saveProject({ id: project.id, name: form.name });
          projectId = project.id;
          ({ workspacePath: workspace } = await deps.projects.prepareSession({ projectId }));
        }
        await mkdir(body, { recursive: true, mode: 0o700 });
        const item: Stored = {
          kind: "zbot-companion-v1",
          id: cmd.id,
          session: "sess_" + randomUUID(),
          workspace,
          core: brain,
          project: projectId,
          form,
        };
        const config = await deps.cipher.encrypt(JSON.stringify(item));
        row = records.reserve({
          id: item.id,
          session: item.session,
          workspace,
          name: form.name,
          config,
        });
      }
      const bound = await decode(row);
      if (JSON.stringify(bound.form) !== JSON.stringify(await normalized(cmd.form)))
        throw new Error("创建请求已用于另一份小 bot 资料。");
      if (row.state === "creating") await createSession(bound, base);
      return snapshot(base);
    }
    const row = records.row(cmd.id);
    if (!row || row.state === "removed") throw new Error("请选择名册中的小 bot。");
    let item: Stored;
    try {
      item = await decode(row);
    } catch (error) {
      // 密封身份无法核对时，仅移除本地名册记录与停止所属计划，保留会话和资料。
      if (cmd.kind !== "remove" || cmd.eraseName !== undefined) throw error;
      if (row.state !== "removing") records.lifecycle(row.id, cmd.revision, "remove");
      records.archived(row.id);
      return snapshot(base);
    }
    if (cmd.kind === "open") {
      if (row.state === "creating") await createSession(item, base);
      const host = deps.appControl();
      if (!host) throw new Error("请在本机桌面打开会话。");
      const ctx = await host.service.bindClient({
        kind: "client",
        clientId: "zbot-desktop",
        sourceServerId: host.sourceServerId,
        connectionId: "zbot-desktop/" + randomUUID(),
        signal: new AbortController().signal,
        assertCurrent() {
          if (!deps.granted()) throw new Error("请重新授权 Zbot。");
        },
      });
      const opened = await host.service.control.openSession(ctx, { sessionId: item.session });
      if (opened.status !== "opened")
        throw new Error("无法打开小 bot 会话，请重新打开桌面后重试。");
    } else if (cmd.kind === "edit") {
      const form = await normalized(cmd.form);
      if (form.projectId !== item.form.projectId)
        throw new Error("请在目标项目新建助理，以保留原会话的项目归属。");
      if (row.revision !== cmd.revision) throw new Error("小 bot 已变化，请重新选择。");
      if (item.form.mode !== form.mode || item.form.model !== form.model) {
        const modelSelection = await selection(form, item.core, base);
        if (!modelSelection) throw new Error("请先在桌面选择模型。");
        const task = await deps.tasks.resumeTask({
          taskId: item.session,
          workspacePath: item.workspace,
        });
        await deps.tasks.setAutomationSessionConfig({
          taskId: item.session,
          traceId: task.traceId,
          modelSelection,
          thoughtLevel: modelSelection.options?.reasoningLevel,
          mode: form.mode,
        });
      }
      if (item.form.name !== form.name)
        await deps.tasks.renameTask({
          workspacePath: item.workspace,
          taskId: item.session,
          title: form.name,
        });
      await writeProfile(base, { ...item, form });
      records.edit(
        item.id,
        cmd.revision,
        form.name,
        await deps.cipher.encrypt(JSON.stringify({ ...item, form })),
      );
    } else if (cmd.kind === "remove") {
      if (cmd.eraseName !== undefined && cmd.eraseName !== item.form.name)
        throw new Error("请输入小 bot 的完整名称以删除资料。");
      if (row.state !== "removing") records.lifecycle(item.id, cmd.revision, "remove");
      await deps.tasks.archiveTask({ workspacePath: item.workspace, taskId: item.session });
      if (cmd.eraseName !== undefined) await eraseBody(base, item);
      records.archived(item.id);
    } else records.lifecycle(item.id, cmd.revision, cmd.kind);
    return snapshot(base);
  }
  async function manage(command?: ZbotCompanionCommand) {
    if (!command) return mutate();
    return withFileLock(join(dirname(deps.budgetFile), "zbot-management"), () => mutate(command));
  }
  async function scope(target: {
    workspacePath: string;
    sessionId: string;
  }): Promise<ZbotRuntimeScope | undefined> {
    const records = await deps.repo.zbotRoster();
    const row = records.session(target.sessionId);
    if (!row) {
      if (
        basename(target.workspacePath) !== "workspace" ||
        basename(dirname(target.workspacePath)) !== "zbot@zcode-plugins-official" ||
        !deps.granted()
      )
        return;
      const base = await data();
      if (
        relative(join(base, "workspace"), target.workspacePath) ||
        (await core(base)) !== target.sessionId
      )
        return;
      // 单条岗位解码失败只隔离该助理；也不把失败条目的岗位交给核心。
      const items = await Promise.allSettled(
        (records.enabled() ? records.list() : []).filter((b) => b.state === "active").map(decode),
      );
      return {
        kind: "core",
        active: true,
        bindings: [],
        instruction: [
          memoryInstructions,
          ...items
            .flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
            .filter((b) => b.core === target.sessionId)
            .map((b) => b.form.name + " · " + b.form.role + " · " + b.session),
        ].join("\n"),
      };
    }
    if (relative(target.workspacePath, row.workspace))
      throw new Error("小 bot 的会话工作区已变化。");
    if (row.state === "removed" || row.state === "removing")
      return { kind: "companion", active: false, bindings: [], instruction: "" };
    const item = await decode(row);
    return {
      kind: "companion",
      active: records.enabled() && deps.granted() && row.state === "active",
      bindings: item.form.bindings,
      instruction: [
        item.form.name,
        item.form.role,
        "需要其他项目执行时请告知用户或核心 Zbot。",
        memoryInstructions,
        ...item.form.bindings.map((b) => b.path + (b.access === "read" ? "（只读）" : "（可写）")),
      ].join("\n"),
    };
  }
  async function handoff(sourceId: string, targetId: string) {
    const records = await deps.repo.zbotRoster();
    const row = records.session(targetId);
    if (!row || !records.enabled() || row.state !== "active" || !deps.granted()) return null;
    const item = await decode(row);
    return item.core === sourceId ? row.revision : null;
  }
  async function reserveHandoff(
    binding: import("#src/app-control/contract.js").AppControlBinding,
    target: { sessionId: string },
    commandId: string,
  ) {
    if (!binding.automationRunId || !(await handoff(binding.callerSessionId, target.sessionId)))
      return;
    const run = await deps.repo.getRun(binding.automationRunId);
    if (!run || run.trigger !== "schedule") return;
    const plan = await deps.repo.get(run.automationId);
    if (
      plan?.targetTaskId !== binding.callerSessionId ||
      plan.workspacePath !== binding.workspacePath
    )
      throw new Error("无法核对本次定时转交。");
    const budget = new ZbotRunBudget(deps.budgetFile);
    const key = "handoff/" + commandId;
    if ((await budget.reserve(key, "handoff", plan.title)) !== "reserved")
      throw new Error("今日自动运行已达上限。");
    return () => budget.release(key);
  }
  async function projection(
    tasks: readonly import("@zcode/shared/zcode-protocol-v4").WindowHostControllerTaskRow[],
  ) {
    const records = await deps.repo.zbotRoster();
    const rows = records.enabled() ? records.list().filter((b) => b.state === "active") : [];
    const bots = rows.map((b) => ({
      id: b.id,
      name: b.name,
      session: b.session,
      waiting: tasks.some(
        (t) =>
          t.address.taskId === b.session &&
          t.address.workspacePath === b.workspace &&
          t.sourceAvailability === "online" &&
          t.liveStatus === "waiting",
      ),
    }));
    const runs = (records.enabled() ? records.recentRuns() : [])
      .filter(
        (r) =>
          r.bot !== "core" &&
          (r.outcome === "succeeded" || r.outcome === "failed" || r.outcome === "stopped"),
      )
      .map((r) => ({
        id: r.id,
        session: r.session,
        name: r.name,
        at: r.at,
        status:
          r.outcome === "succeeded"
            ? ("completed" as const)
            : r.outcome === "failed"
              ? ("failed" as const)
              : ("interrupted" as const),
      }));
    const plans = records.plans().map((p) => ({
      id: p.id,
      managedByRoster: true,
      title: p.title,
      owner:
        p.ownerId === null
          ? "未归属"
          : p.ownerId === "core"
            ? "Zbot"
            : (records.row(p.ownerId)?.name ?? p.ownerId),
      frequency: p.frequency,
      status: p.status,
      next: p.next,
      enabled: !!p.enabled,
    }));
    return { activity: { bots, runs }, plans };
  }
  return { manage, scope, handoff, reserveHandoff, projection };
}
