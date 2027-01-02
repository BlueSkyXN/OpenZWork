// OZ-F020：会话标题策略与自定义模型（docs/specs/session-title-generation-openzwork.md）。
import { describe, expect, it, vi } from "vitest";
import {
  createModelId,
  createModelProviderId,
  createSessionId,
  type ModelSelection,
} from "@zcode/contracts";
import {
  initialPersistedSessionTitle,
  isTitleGenerationSidecarEnabled,
  resolveTitleGenerationModel,
  toTitleGenerationRuntimeConfig,
} from "../src/runtime/helpers/title-generation-openzwork/index.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const LEVELS = ["low", "medium", "high"] as const;
const selection = (modelId: string, reasoningLevel?: string): ModelSelection => ({
  providerId: createModelProviderId("test"),
  modelId: createModelId(modelId),
  ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
});

function runtimeWith(
  titleGeneration: AgentRuntimeInternal["config"]["titleGeneration"],
  options: { failModel?: string } = {},
) {
  const warn = vi.fn();
  const runtime = createTestAgentRuntime(
    createSessionId("title-generation"),
    {
      mode: "yolo",
      modelSelection: selection("session-model", "high"),
      workingDirectory: "/workspace/title",
      titleGeneration,
    },
    {
      eventStore: createTestSessionEventStore(),
      logger: (() => {
        const logger: Record<string, unknown> = {
          warn,
          info: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
        };
        logger.child = () => logger;
        return logger;
      })() as never,
      modelFactory: createTestModelFactory({
        reasoningLevels: LEVELS,
        onCreate(input) {
          if (input.selection.modelId === options.failModel) throw new Error("model removed");
        },
      }),
    },
  );
  return { runtime: runtime as unknown as AgentRuntimeInternal, warn };
}

describe("会话标题的模型与策略", () => {
  it("ST-01/ST-03/ST-04：sidecar 开关与首条标题来源", () => {
    expect(isTitleGenerationSidecarEnabled(undefined)).toBe(false);
    expect(isTitleGenerationSidecarEnabled({})).toBe(true);
    expect(isTitleGenerationSidecarEnabled({ enabled: false })).toBe(false);
    expect(isTitleGenerationSidecarEnabled({ strategy: "first_input" })).toBe(false);
    expect(isTitleGenerationSidecarEnabled({ strategy: "off" })).toBe(false);
    expect(initialPersistedSessionTitle("auto", "  修标题逻辑  ")).toEqual({
      title: "修标题逻辑",
      titleSource: "first_input",
    });
    expect(initialPersistedSessionTitle("first_input", "修标题逻辑")).toEqual({
      title: "修标题逻辑",
      titleSource: "first_input",
    });
    expect(initialPersistedSessionTitle("off", "修标题逻辑")).toEqual({
      title: "",
      titleSource: "default",
    });
  });

  it("ST-07：automation 关闭二次命名优先于设备策略", () => {
    expect(
      toTitleGenerationRuntimeConfig({
        automationDisabled: true,
        strategy: "off",
        modelSelection: selection("title-model"),
      }),
    ).toEqual({ enabled: false });
    expect(toTitleGenerationRuntimeConfig({ strategy: "first_input" })).toEqual({
      enabled: false,
      strategy: "first_input",
    });
    expect(toTitleGenerationRuntimeConfig({ strategy: "off" })).toEqual({
      enabled: false,
      strategy: "off",
    });
    expect(toTitleGenerationRuntimeConfig({})).toEqual({});
    expect(
      toTitleGenerationRuntimeConfig({ modelSelection: selection("title-model", "medium") }),
    ).toEqual({
      modelSelection: selection("title-model", "medium"),
    });
  });

  it("ST-01/ST-02：继承会话模型不带思考档；自定义模型带上合法档位", () => {
    const inherited = resolveTitleGenerationModel(runtimeWith({}).runtime);
    expect(inherited.selection?.modelId).toBe("session-model");
    expect(inherited.reasoningLevel).toBeUndefined();

    const custom = resolveTitleGenerationModel(
      runtimeWith({ modelSelection: selection("title-model", "medium") }).runtime,
    );
    expect(custom.selection?.modelId).toBe("title-model");
    expect(custom.reasoningLevel).toBe("medium");
  });

  it("ST-05：指定的标题模型无法创建时回退会话模型并记日志", () => {
    const { runtime, warn } = runtimeWith(
      { modelSelection: selection("gone-model", "high") },
      { failModel: "gone-model" },
    );
    const resolved = resolveTitleGenerationModel(runtime);
    expect(resolved.selection?.modelId).toBe("session-model");
    expect(resolved.reasoningLevel).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
