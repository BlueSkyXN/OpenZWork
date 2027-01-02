// OZ-F020：Host 解析的会话标题策略与模型在会话创建时进入 runtimeConfig。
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

const titleModel: ModelSelection = {
  providerId: "test",
  modelId: "title-model",
  options: { reasoningLevel: "medium" },
};

describe("会话标题的运行时偏好", () => {
  it("创建会话时带入 Host 给出的策略与模型；缺席时保持默认开启", async () => {
    const created: Array<ZCodeAppOptions["runtimeConfig"]> = [];
    let prefs:
      | {
          titleGenerationStrategy?: "auto" | "first_input" | "off";
          titleModelSelection?: ModelSelection | null;
        }
      | undefined = { titleGenerationStrategy: "first_input", titleModelSelection: titleModel };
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
      ...(prefs
        ? {
            titleGenerationStrategy: prefs.titleGenerationStrategy,
            titleModelSelection: prefs.titleModelSelection,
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
    prefs = { titleModelSelection: titleModel };
    await requestResult(server, {
      id: 2,
      method: zcodeProtocolMethods.sessionCreate,
      params: { workspace },
    });
    prefs = undefined;
    await requestResult(server, {
      id: 3,
      method: zcodeProtocolMethods.sessionCreate,
      params: { workspace },
    });
    await requestResult(server, {
      id: 4,
      method: zcodeProtocolMethods.sessionCreate,
      params: { workspace, titleGenerationEnabled: false },
    });

    expect(first.session.sessionId).toBeTruthy();
    expect(created[0]?.titleGeneration).toEqual({ enabled: false, strategy: "first_input" });
    expect(created[1]?.titleGeneration).toEqual({ modelSelection: titleModel });
    expect(created[2]?.titleGeneration).toEqual({});
    expect(created[3]?.titleGeneration).toEqual({ enabled: false });
  });
});
