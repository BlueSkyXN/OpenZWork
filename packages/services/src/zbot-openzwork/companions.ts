import type {
  IZbotCompanionService,
  ZbotCompanion,
  ZbotCompanionCreate,
} from "#src/zbot-openzwork/companion-contract.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  companionWorkspaceId as key,
  lockCompanion,
} from "#src/zbot-openzwork/companion-workspace.js";
import type { ModelSelectionView } from "@zcode/provider";
import type { ModelSelection } from "@zcode/shared";
import { z } from "zod";
import { type ZbotSessionRef } from "#src/zbot-openzwork/contract.js";
import type { CompanionRecord } from "#src/zbot-openzwork/companion-store.js";
import {
  effectiveChatModel,
  parseStoredModelSettings,
  zbotModelSettingsSchema,
} from "#src/zbot-openzwork/models.js";
import type {
  ZbotProjectPort,
  ZbotWorkspacePort,
  ZbotPluginState,
} from "#src/zbot-openzwork/service.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";
import { companionSoul } from "#src/zbot-openzwork/soul.js";

export interface CompanionDeps {
  root: string;
  store(): Promise<ZbotStore>;
  plugin(): Promise<ZbotPluginState>;
  host(): string | undefined;
  workspace: ZbotWorkspacePort;
  projects: ZbotProjectPort;
  directories(): Promise<string[]>;
  models(): Promise<ModelSelectionView>;
  createSession(
    row: CompanionRecord,
    project: string,
    dirs: string[],
    model?: ModelSelection,
  ): Promise<ZbotSessionRef>;
  pause(session: ZbotSessionRef): Promise<void>;
  clearWorkspace(root: string, id: string, remove: boolean): Promise<void>;
  changed(): void;
}
const createInput = z
  .strictObject({
    requestId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    role: z.string().trim().min(1).max(12000),
    directories: z.array(z.string().min(1).max(8192)).max(8),
    chat: zbotModelSettingsSchema.shape.chat,
  })
  .refine(({ name, role }) => companionSoul(name, role).length <= 12000, {
    path: ["role"],
    message: "含标题和换行的 SOUL.md 不能超过 12000 个字符",
  });
function view(row: CompanionRecord): ZbotCompanion {
  if (row.state === "removed") throw new Error("zbot.companion.changed");
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.state,
    directories: JSON.parse(row.dirs),
    ...(row.state === "ready" && row.sessionId
      ? {
          session: {
            sourceServerId: row.host,
            workspacePath: row.workspacePath,
            sessionId: row.sessionId,
          },
        }
      : {}),
  };
}

export function createZbotCompanions(deps: CompanionDeps): IZbotCompanionService {
  async function active() {
    const plugin = await deps.plugin();
    if (!plugin.enabled || !deps.host()) throw new Error("zbot.companion.disabled");
    return plugin;
  }
  async function prepare(store: ZbotStore, row: CompanionRecord): Promise<ZbotCompanion> {
    if (row.state === "ready") {
      const assistant = store.getAssistant(row.id);
      if (!assistant || row.workspacePath !== join(deps.root, key(row.id)))
        throw new Error("zbot.companion.changed");
      await deps.workspace.ensureSoul(row.workspacePath, "", assistant.profile);
      return view(row);
    }
    if (row.state !== "creating") throw new Error("zbot.companion.changed");
    const plugin = await active();
    const dirs: string[] = JSON.parse(row.dirs);
    const available = await deps.directories();
    if (dirs.some((dir) => !available.includes(dir)))
      throw new Error("zbot.companion.directoryMissing");
    const path = join(deps.root, key(row.id));
    if (path !== row.workspacePath) throw new Error("zbot.companion.changed");
    await deps.workspace.prepare(path, plugin.rootPath, row.id, row.reservedSession);
    await deps.workspace.ensureSoul(path, companionSoul(row.name, row.role));
    const project = await deps.projects.ensure(path, row.name, true);
    store.companions.project(row.id, project);
    const chat = effectiveChatModel(
      parseStoredModelSettings(row.models),
      await deps.models(),
      store.getAssistant("core")?.models,
    );
    await active();
    const session = await deps.createSession(row, project, dirs, chat);
    if (session.sessionId !== row.reservedSession)
      await deps.workspace.prepare(path, plugin.rootPath, row.id, session.sessionId);
    store.companions.activate(row.id, session, Date.now());
    if (chat) store.setChatApplied(row.id, session.sessionId, chat);
    deps.changed();
    return view(store.companions.get(row.id)!);
  }
  async function remove(store: ZbotStore, row: CompanionRecord) {
    if (row.state === "removed") return;
    if (row.state !== "removing") throw new Error("zbot.companion.changed");
    await deps.pause({
      sourceServerId: row.host,
      sessionId: row.sessionId ?? row.reservedSession,
      workspacePath: join(deps.root, key(row.id)),
    });
    await deps.clearWorkspace(deps.root, row.id, !!row.removeWorkspace);
    store.companions.removed(row.id, Date.now());
    deps.changed();
  }
  return {
    async list() {
      await active();
      const store = await deps.store();
      return {
        companions: store.companions.list().map(view),
        directories: await deps.directories(),
      };
    },
    async create(input: ZbotCompanionCreate) {
      const parsed = createInput.parse(input);
      parsed.directories = [...new Set(parsed.directories)].sort();
      const id =
        "companion-" + createHash("sha256").update(parsed.requestId).digest("hex").slice(0, 32);
      const fingerprint = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
      return lockCompanion(deps.root, id, async () => {
        await active();
        const store = await deps.store();
        if (!store.companions.get(id)) {
          const dirs = await deps.directories();
          if (parsed.directories.some((dir) => !dirs.includes(dir)))
            throw new Error("zbot.companion.directoryMissing");
        }
        const row = store.companions.reserve(
          id,
          parsed,
          join(deps.root, id),
          deps.host()!,
          fingerprint,
          Date.now(),
        );
        deps.changed();
        return prepare(store, row);
      });
    },
    async resume(id) {
      await active();
      return lockCompanion(deps.root, id, async () => {
        const store = await deps.store();
        const row = store.companions.get(id);
        if (!row || row.state === "removed") return undefined;
        if (row.state === "removing") {
          await remove(store, row);
          return undefined;
        }
        return prepare(store, row);
      });
    },
    async remove(input) {
      if (typeof input.deleteWorkspace !== "boolean") throw new Error("zbot.companion.changed");
      await active();
      await lockCompanion(deps.root, input.id, async () => {
        const store = await deps.store();
        const old = store.companions.get(input.id);
        if (!old || old.state === "removed") return;
        store.companions.retiring(input.id, input.deleteWorkspace, Date.now());
        deps.changed();
        await remove(store, store.companions.get(input.id)!);
      });
    },
  };
}
