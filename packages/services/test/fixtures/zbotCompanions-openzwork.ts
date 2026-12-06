import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, expect, vi } from "vitest";
import type { ZbotCompanionForm } from "@zcode/shared/extension-host";
import { TaskIndexRepo } from "../../src/session/taskIndexRepo.js";
import { createProjectService } from "../../src/project/index.js";
import { AutomationRepo } from "../../src/session/automationRepo.js";
import { createZbotCompanionManager } from "../../src/extensions/node.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});
export async function fixture() {
  const tmp = await mkdtemp(join(tmpdir(), "companion-system-"));
  const base = join(tmp, "zbot@zcode-plugins-official"),
    project = join(tmp, "project");
  await Promise.all([mkdir(join(base, "workspace"), { recursive: true }), mkdir(project)]);
  const brain = "sess_core";
  await writeFile(join(base, "state.json"), JSON.stringify({ brainId: brain }));
  const budgetFile = join(tmp, "budget.sqlite");
  const database = join(tmp, "tasks-index.sqlite");
  const repo = new AutomationRepo(database);
  const projectIndex = new TaskIndexRepo(undefined, "local", database);
  cleanups.push(async () => {
    projectIndex.close();
    repo.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const projects = createProjectService({
    repository: () => projectIndex.getProjectRepository(),
    workspaceDirectory: tmp,
    ownerHostId: "local",
  });
  const localProject = await projects.saveProject({
    name: "演示项目",
    roots: [project],
    primaryRoot: project,
  });
  const sessions: string[] = [];
  let failNextCreate = false;
  const owner = {
    async sendConversationCommandV4({
      workspacePath,
      projectId,
      envelope,
    }: {
      workspacePath: string;
      projectId: string;
      envelope: {
        clientId: string;
        commandId: string;
        payload: { sessionId: string; firstInput?: unknown; additionalDirectories?: string[] };
      };
    }) {
      expect(envelope.payload.firstInput).toBeUndefined();
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error("createSession interrupted before reserveCreatedTask");
      }
      const placement = (await projectIndex.getProjectRepository()).reserveCreatedTask({
        task: { workspacePath, taskId: envelope.payload.sessionId },
        projectId,
        creationCommand: { clientId: envelope.clientId, commandId: envelope.commandId },
        additionalDirectories: envelope.payload.additionalDirectories,
      });
      sessions.push(placement.taskId);
      return { result: { type: "createSession", sessionId: placement.taskId } };
    },
    supportsZbotCompanionScope: async () => true,
    listSessions: async () => [
      { sessionId: brain, model: { modelId: "base", providerId: "local" } },
    ],
  };
  const tasks = {
    renameTask: vi.fn(async () => ({})),
    archiveTask: vi.fn((params: { workspacePath: string; taskId: string }) =>
      projectIndex.updateTaskState({ ...params, patch: { archived: true } }),
    ),
    resumeTask: vi.fn(async () => ({ traceId: "trace" })),
    setAutomationSessionConfig: vi.fn(async () => []),
  };
  let granted = true;
  const args = {
    repo,
    models: {
      getView: async () => ({
        providers: [
          {
            providerId: "local",
            config: { visibility: "visible" },
            models: [
              {
                modelId: "selected",
                config: { optionSpecs: { reasoningLevel: { values: ["medium"] } } },
              },
            ],
          },
        ],
        preferredSelection: { providerId: "local", modelId: "base" },
      }),
    },
    projects,
    agent: owner,
    tasks,
    cipher: { encrypt: (v: string) => "sealed/" + v, decrypt: (v: string) => v.slice(7) },
    dataDirectory: async () => base,
    granted: async () => granted,
    appControl: () => ({ sourceServerId: "local" }),
    budgetFile,
    cliStorageRoot: tmp,
  };
  const manager = createZbotCompanionManager(args as never);
  const create = (
    name: string,
    projectId: string | null = null,
    bindings: ZbotCompanionForm["bindings"] = [],
  ) =>
    manager.manage({
      kind: "create",
      id: randomUUID(),
      form: { name, projectId, bindings, model: "", mode: "build", role: "负责" + name },
    });
  return {
    tmp,
    base,
    project,
    projectIndex,
    projectId: localProject.id,
    projects,
    brain,
    budgetFile,
    repo,
    manager,
    create,
    sessions,
    tasks,
    revoke: () => {
      granted = false;
    },
    failNextCreate: () => {
      failNextCreate = true;
    },
  };
}
