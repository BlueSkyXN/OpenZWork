import { describe, expect, it, vi } from "vitest";
import { createSessionId, type ModelSelection } from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

// OpenZWork(OZ-D002)：默认继承个人模型，用户显式覆盖时才更换子会话选型。
const PROVIDER = "personal:fixture";
const FLASH = "GLM-5.3-Flash";

/** 通过 Agent tool 起真实 child，返回 child 请求实际使用的模型与工具面。 */
async function runChild(input: {
  parent: ModelSelection;
  subagentType: "Explore" | "general-purpose";
  inheritParent?: boolean;
  explicit?: ModelSelection;
  resolve: (
    selection: ModelSelection,
    options?: { completeMissingReasoningLevel?: boolean },
  ) => {
    effectiveSelection: ModelSelection | null;
    selectionIssue?: "model-not-found" | "reasoning-level-missing";
  };
}) {
  const resolveEffectiveModelSelection = vi.fn(input.resolve);
  const child: { model?: ModelSelection; tools?: string[] } = {};
  let mainCalls = 0;
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const runtime = createTestAgentRuntime(
    createSessionId(`default-flash-${input.subagentType}-${Math.random()}`),
    {
      mode: "yolo",
      workingDirectory: "/workspace/project",
      modelSelection: input.parent,
      subagents: {
        ...(input.inheritParent ? { builtInModelInheritParent: [input.subagentType] } : {}),
        ...(input.explicit
          ? { builtInModelSelectionOverrides: { [input.subagentType]: input.explicit } }
          : {}),
      },
    },
    {
      eventStore: createTestSessionEventStore(),
      resolveEffectiveModelSelection,
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          const metadata = observation.invocationContext?.metadata as
            | { querySource?: string }
            | undefined;
          if (metadata?.querySource === "subagent") {
            child.model = {
              providerId: observation.model.providerId,
              modelId: observation.model.modelId,
              options: { reasoningLevel: observation.model.options.reasoningLevel! },
            };
            child.tools = (request.tools ?? []).map((tool: { name: string }) => tool.name);
            return { finishReason: "stop", text: "child done", usage };
          }
          if (++mainCalls === 1)
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                {
                  id: "call_child",
                  name: "Agent",
                  input: {
                    description: "Research",
                    prompt: "Research code",
                    subagent_type: input.subagentType,
                  },
                },
              ],
            };
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    },
  );
  await runtime.executeTurn("Run the child.");
  return { child, resolveEffectiveModelSelection, runtime };
}

/**
 * 与生产解析器同一语义：缺档位默认回 reasoning-level-missing，只有调用方声明
 * completeMissingReasoningLevel 时才补档位。之前这里无条件补档位，掩盖了规则在生产里永远不命中的问题。
 */
const flashResolved = (
  selection: ModelSelection,
  options?: { completeMissingReasoningLevel?: boolean },
) =>
  selection.options?.reasoningLevel
    ? { effectiveSelection: selection }
    : options?.completeMissingReasoningLevel
      ? { effectiveSelection: { ...selection, options: { reasoningLevel: "max" } } }
      : { effectiveSelection: selection, selectionIssue: "reasoning-level-missing" as const };

describe("内置子智能体继承用户配置", () => {
  it.each([
    ["三方 API", { providerId: "custom:third-party", modelId: "GLM-5.4" }],
    ["个人模型", { providerId: PROVIDER, modelId: "GLM-5.4" }],
    ["其他 GLM 模型", { providerId: PROVIDER, modelId: "GLM-5.2" }],
    ["Flash 自身", { providerId: PROVIDER, modelId: FLASH }],
  ])("%s：照旧继承主模型，且不触发解析", async (_name, base) => {
    const parent = { ...base, options: { reasoningLevel: "high" } };
    const { child, resolveEffectiveModelSelection } = await runChild({
      parent,
      subagentType: "general-purpose",
      resolve: flashResolved,
    });
    expect(resolveEffectiveModelSelection).not.toHaveBeenCalled();
    expect(child.model).toEqual(parent);
  });

  it("设置页选「跟随主模型」：用主模型及其档位，不套用默认规则", async () => {
    const parent = {
      providerId: PROVIDER,
      modelId: "GLM-5.4",
      options: { reasoningLevel: "high" },
    };
    const { child, resolveEffectiveModelSelection } = await runChild({
      parent,
      subagentType: "general-purpose",
      inheritParent: true,
      resolve: flashResolved,
    });
    expect(resolveEffectiveModelSelection).not.toHaveBeenCalled();
    expect(child.model).toEqual(parent);
  });

  it("显式覆盖优先于默认规则", async () => {
    const explicit = {
      providerId: PROVIDER,
      modelId: "GLM-5.1",
      options: { reasoningLevel: "high" },
    };
    const { child, resolveEffectiveModelSelection } = await runChild({
      parent: { providerId: PROVIDER, modelId: "GLM-5.4" },
      subagentType: "Explore",
      explicit,
      resolve: flashResolved,
    });
    expect(resolveEffectiveModelSelection).toHaveBeenCalledTimes(1);
    // 用户自己选的模型不请求补档位：只带一个参数。
    expect(resolveEffectiveModelSelection).toHaveBeenCalledWith(explicit);
    expect(child.model?.modelId).toBe("GLM-5.1");
  });

  it("Explore 工具面按最终 child 模型判断：Flash 与继承主模型的工具面相同", async () => {
    const parent = {
      providerId: PROVIDER,
      modelId: "GLM-5.4",
      options: { reasoningLevel: "high" },
    };
    const withFlash = await runChild({
      parent, subagentType: "Explore", resolve: flashResolved,
      explicit: { ...parent, modelId: FLASH },
    });
    const inherited = await runChild({
      parent,
      subagentType: "Explore",
      inheritParent: true,
      resolve: flashResolved,
    });
    expect(withFlash.child.model?.modelId).toBe(FLASH);
    expect(inherited.child.model?.modelId).toBe("GLM-5.4");
    expect(withFlash.child.tools?.length).toBeGreaterThan(0);
    expect(withFlash.child.tools).toEqual(inherited.child.tools);
    // Explore 始终只读：不暴露写工具。
    expect(withFlash.child.tools).not.toContain("Edit");
    expect(withFlash.child.tools).not.toContain("Write");
  });
});
