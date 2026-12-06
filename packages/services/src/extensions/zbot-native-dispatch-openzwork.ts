import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ZbotDispatchJob } from "@zcode/shared";
import type { CredentialCipher } from "@zcode/shared/credential-security";
import {
  ExtensionError,
  zbotDispatchChangeSchema,
  type ZbotDispatchChange,
  type ZbotDispatchSettings,
} from "@zcode/shared/extension-host";
import { withFileLock } from "@zcode/shared/node";
import type { AppControlBinding } from "#src/app-control/contract.js";
import type { IProjectService } from "#src/project/contract.js";
import {
  createZbotDispatchAuthority,
  zbotDispatchPolicyFile,
} from "./zbot-dispatch-authority-openzwork.js";

export function createNativeZbotDispatch(deps: {
  file: string;
  cipher: CredentialCipher;
  readTree: IProjectService["readTree"];
  dataDirectory(): Promise<string | undefined>;
  granted(): boolean | Promise<boolean>;
  companionSessions?(): Promise<ReadonlySet<string>>;
  sourceServerId(): string | undefined;
  handoff?(source: string, target: string): Promise<string | null>;
}) {
  const file = zbotDispatchPolicyFile(deps.file, deps.cipher);
  const authority = createZbotDispatchAuthority();
  async function data() {
    const dir = await deps.dataDirectory();
    if (!dir || !(await deps.granted()))
      throw new ExtensionError("not-granted", "请在桌面启用 Zbot 并授予会话权限。");
    return dir;
  }
  async function inventory() {
    const dir = await data();
    const workspacePath = join(dir, "workspace");
    const [tree, state, companions] = await Promise.all([
      deps.readTree(),
      readFile(join(dir, "state.json"), "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
        throw error;
      }),
      deps.companionSessions?.(),
    ]);
    const id: unknown = JSON.parse(state).brainId;
    const host = deps.sourceServerId();
    const local = tree.tasks.filter((task) => task.hostId === host && !task.archived);
    const source = local.find(
      (task) => task.taskId === id && !relative(task.workspacePath, workspacePath),
    );
    return {
      workspacePath,
      sourceId: source?.taskId ?? null,
      sessions: local
        .filter((task) => task !== source && !companions?.has(task.taskId))
        .map((task) => ({ id: task.taskId, name: task.title || task.taskId })),
      projects: tree.projects
        .filter((project) => project.hostId === host && !project.deleted)
        .map((project) => ({ id: project.id, name: project.name })),
    };
  }
  async function settings(change?: ZbotDispatchChange): Promise<ZbotDispatchSettings> {
    const read = async () => {
      const { workspacePath, ...targets } = await inventory();
      let saved = await file.read();
      const active =
        saved?.source.sessionId === targets.sourceId &&
        saved.source.workspacePath === workspacePath;
      if (change) {
        const input = zbotDispatchChangeSchema.parse(change);
        if (input.sourceId !== targets.sourceId || input.revision !== (saved?.revision ?? null))
          throw new ExtensionError("invalid-input", "助理或授权已变化，请重新打开设置。");
        // 旧目标可能已归档。原样保留同一核心的已有条目，新增或修改的范围须重新选验。
        const retained = active ? saved?.jobs : undefined;
        if (
          input.jobs.some(
            (job) =>
              !retained?.some(
                (prior) =>
                  prior.action === job.action &&
                  prior.target === job.target &&
                  prior.prompt === job.prompt,
              ) &&
              !(job.action === "createSession" ? targets.projects : targets.sessions).some(
                (target) => target.id === job.target,
              ),
          )
        )
          throw new ExtensionError("forbidden", "请选择当前本机项目或会话。");
        await data();
        saved = authority.set({ sessionId: input.sourceId, workspacePath }, input.jobs);
        await file.write(saved);
      }
      return {
        ...targets,
        revision: saved?.revision ?? null,
        jobs: change || active ? (saved?.jobs ?? []) : [],
      };
    };
    return change ? withFileLock(deps.file, read) : read();
  }
  async function permit(binding: AppControlBinding, job: ZbotDispatchJob) {
    if (!(await deps.granted())) return null;
    const dir = await deps.dataDirectory();
    if (
      !dir ||
      relative(join(dir, "workspace"), binding.workspacePath) ||
      binding.remoteSessionId ||
      binding.sourceServerId !== deps.sourceServerId() ||
      !binding.callId ||
      !(await deps.granted())
    )
      return null;
    const [policy, state] = await Promise.all([
      file.read(),
      readFile(join(dir, "state.json"), "utf8"),
    ]);
    if (JSON.parse(state).brainId !== binding.callerSessionId) return null;
    binding.assertCurrent();
    if (!(await deps.granted())) return null;
    const handoff =
      job.action === "sendToSession"
        ? await deps.handoff?.(binding.callerSessionId, job.target)
        : null;
    // 名册目标只有有效的岗位转交权限可用，撤销或暂停后不复用历史普通派工授权。
    if (
      !handoff &&
      job.action === "sendToSession" &&
      (await deps.companionSessions?.())?.has(job.target)
    )
      return null;
    if (!(await deps.granted())) return null;
    binding.assertCurrent();
    authority.load(
      handoff
        ? {
            source: { sessionId: binding.callerSessionId, workspacePath: binding.workspacePath },
            revision: handoff,
            jobs: [{ action: job.action, target: job.target }],
          }
        : policy,
    );
    return authority.issue(
      {
        sessionId: binding.callerSessionId,
        workspacePath: binding.workspacePath,
        connectionId: binding.connectionId,
        callId: binding.callId,
      },
      job,
    );
  }
  return { settings, permit };
}
