// OZ-F016：Host 解析的后台记忆与压缩模型在会话创建时进入 runtimeConfig（docs/specs/auxiliary-models-openzwork.md）。
import { describe, expect, it } from "vitest";
import {
  zcodeProtocolMethods,
  zcodeSessionStateSnapshotSchema,
  type ModelSelection,
} from "@zcode/shared";
import type { ZCodeAppOptions } from "../src/app/types.js";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";
import {
  attachSessionRuntimePreferencesResponder,
  requestResult,
  workspace,
} from "./zbot-protocol-fixture-openzwork.js";

const memory: ModelSelection = {
  providerId: "test",
  modelId: "memory-model",
  options: { reasoningLevel: "medium" },
};

describe("辅助模型的运行时偏好", () => {
  it("创建会话时带入 Host 给出的模型；null 保留为会话模型，旧 Host 缺席时不写入", async () => {
    const created: Array<ZCodeAppOptions["runtimeConfig"]> = [];
    let auxiliaryModels:
      | { memory?: ModelSelection | null; compaction?: ModelSelection | null }
      | undefined = { memory, compaction: null };
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: (options) => {
        created.push(options?.runtimeConfig);
        return createFakeApp(options as ZCodeAppOptions);
      },
      cwd: workspace.workspacePath,
      version: "test-version",
    });
    attachSessionRuntimePreferencesResponder(server, () => ({
      nativeSearchEnhancementsEnabled: true,
      memoryEnabled: true,
      ...(auxiliaryModels
        ? {
            auxiliaryModels,
            compactionStrategy: "semantic-reconstruction" as const,
            reconstructionOptions: { extraRequests: 3, parallel: true },
          }
        : {}),
    }));

    const first = zcodeSessionStateSnapshotSchema.parse(
      await requestResult(server, {
        id: 1,
        method: zcodeProtocolMethods.sessionCreate,
        params: { workspace },
      }),
    );
    auxiliaryModels = undefined;
    await requestResult(server, {
      id: 2,
      method: zcodeProtocolMethods.sessionCreate,
      params: { workspace },
    });

    expect(first.session.sessionId).toBeTruthy();
    expect(created[0]?.auxiliaryModels).toEqual({ memory, compaction: null });
    expect(created[1]?.auxiliaryModels).toBeUndefined();
    expect(created[0]?.compact?.strategy).toBe("semantic-reconstruction");
    expect(created[0]?.compact?.reconstructionOptions).toMatchObject({
      extraRequests: 3,
      parallel: true,
    });
    expect(created[1]?.compact?.strategy).toBeUndefined();
  });
});
