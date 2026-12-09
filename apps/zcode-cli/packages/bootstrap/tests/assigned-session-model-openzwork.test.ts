// OZ-F015：Host 在运行时偏好里交出的会话模型，CLI 冷恢复后切换一次（docs/specs/zbot-openzwork.md「助理的模型」）。
import { describe, expect, it, vi } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import type { ProjectId, SessionId } from "@zcode/contracts";
import { zcodeProtocolMethods, type ModelSelection } from "@zcode/shared";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";
import {
  attachSessionRuntimePreferencesResponder,
  requestResult,
  workspace,
} from "./zbot-protocol-fixture-openzwork.js";

async function resumeWith(assignedModel: ModelSelection | undefined) {
  const store = await createSqliteSessionStore({ dbPath: ":memory:" });
  const sessionId = "sess_assigned_model" as SessionId;
  await store.createSession({
    id: sessionId,
    projectID: "project_assigned_model" as ProjectId,
    slug: "assigned-model",
    directory: workspace.workspacePath,
    path: workspace.workspacePath,
    title: "Assigned model",
    version: "test-version",
    time: { created: 1, updated: 1 },
  });
  const apps: ZCodeApp[] = [];
  const emitted = vi.fn(async () => undefined);
  const warn = vi.fn();
  const logger = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } as Record<string, unknown>;
  logger.child = () => logger;
  const server = new ZCodeProtocolAgentServer({
    createZCodeApp: (options) => {
      const app = createFakeApp(options as ZCodeAppOptions);
      (app.runtime as unknown as { emitModelSelected: typeof emitted }).emitModelSelected = emitted;
      apps.push(app);
      return app;
    },
    cwd: workspace.workspacePath,
    sessionStore: store,
    version: "test-version",
    loggerFactory: { createLogger: () => logger } as never,
  });
  attachSessionRuntimePreferencesResponder(server, () => ({
    nativeSearchEnhancementsEnabled: true,
    memoryEnabled: false,
    ...(assignedModel ? { assignedModel } : {}),
  }));
  try {
    await requestResult(server, {
      id: 1,
      method: zcodeProtocolMethods.sessionResume,
      params: { sessionId },
    });
    return { app: apps[0]!, emitted, warn };
  } finally {
    await server.shutdown();
    store.close();
  }
}

describe("Host 交出的会话模型", () => {
  it("冷恢复后切到交出的模型与档位，并发布模型变化", async () => {
    const { app, emitted } = await resumeWith({
      providerId: "glm",
      modelId: "glm-4-air",
      options: { reasoningLevel: "deep" },
    });
    expect(app.getModel()).toBe("glm/glm-4-air");
    expect(app.getThoughtLevel()).toBe("deep");
    expect(emitted).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: {
          providerId: "glm",
          modelId: "glm-4-air",
          options: { reasoningLevel: "deep" },
        },
        previousModelSelection: expect.objectContaining({ modelId: "glm-4.6" }),
      }),
    );
  });

  it("没有交出模型、或交出的模型与当前相同时不切换", async () => {
    const absent = await resumeWith(undefined);
    expect(absent.app.getModel()).toBe("glm/glm-4.6");
    expect(absent.emitted).not.toHaveBeenCalled();
    const same = await resumeWith({ providerId: "glm", modelId: "glm-4.6" });
    expect(same.emitted).not.toHaveBeenCalled();
  });

  it("交出的模型不可用时保留恢复出的模型并记录原因", async () => {
    const { app, emitted, warn } = await resumeWith({ providerId: "gone", modelId: "removed" });
    expect(app.getModel()).toBe("glm/glm-4.6");
    expect(emitted).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Assigned session model unavailable; keeping the restored model",
      expect.objectContaining({ modelId: "removed" }),
    );
  });
});
