import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ExtensionError,
  zbotRunLimitsSchema,
  type ZbotRunLimits,
  type ZbotOverview,
} from "@zcode/shared/extension-host";
import { zbotScheduleSummary } from "./zbot-schedule-summary-openzwork.js";
import { ZbotRunBudget } from "./zbot-budget-openzwork.js";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import type { GrantsStore } from "./grantsStore.js";
import type { CapabilityCallContext } from "./capabilityTypes.js";

export type ZbotProjection = () => Promise<{
  activity: import("@zcode/shared/extension-host").ZbotCompanionActivity;
  plans: ZbotOverview["plans"];
}>;

const PLUGIN = "zbot@zcode-plugins-official";

export function createZbotAutomationManager(
  deps: {
    dataDir: string;
    zbotProjection?: ZbotProjection;
    agent: Pick<
      IZCodeAgentService,
      "listAutomations" | "getAppUsageStats" | "setAutomationEnabled"
    >;
  },
  grants: GrantsStore,
  directory: () => string | undefined,
) {
  const budget = new ZbotRunBudget(join(deps.dataDir, "zbot-automatic.sqlite"));
  function authorize() {
    const data = directory();
    if (!data || !grants.covers(PLUGIN, "sessions.write"))
      throw new ExtensionError("not-granted", "请在桌面启用 Zbot 并授予会话权限。");
    return data;
  }
  async function brainId(data: string): Promise<string | null> {
    try {
      const state = JSON.parse(await readFile(join(data, "state.json"), "utf8")) as {
        brainId?: unknown;
      };
      return typeof state.brainId === "string" ? state.brainId : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async function overview(): Promise<ZbotOverview> {
    const data = authorize();
    const [brain, usage] = await Promise.all([brainId(data), budget.snapshot()]);
    const projection = await deps.zbotProjection?.();
    const [all, tokens] = brain
      ? await Promise.all([
          deps.agent.listAutomations({ workspacePath: join(data, "workspace") }),
          deps.agent
            .getAppUsageStats({
              range: "all",
              sessionIds: [brain, ...(projection?.activity.bots.map((b) => b.session) ?? [])],
            })
            .then(
              (s) => s.summary.totalTokens,
              () => null,
            ),
        ])
      : ([[], 0] as const);
    const plans = all
      .filter((plan) => plan.targetTaskId === brain)
      .map((plan) => ({
        id: plan.automationId,
        title: plan.title,
        owner: "Zbot",
        enabled: plan.enabled,
        status: plan.lifecycleStatus,
        next: plan.nextRunAt ?? null,
        ...zbotScheduleSummary(plan.cronExpr, plan.scheduleRule, plan.recurring, plan.maxRuns),
      }));
    authorize();
    return {
      usage,
      plans: [
        ...plans.filter((p) => !projection?.plans.some((b) => b.id === p.id)),
        ...(projection?.plans ?? []),
      ],
      tokens,
    };
  }
  return {
    overview,
    async setPlan(input: { id: string; enabled: boolean }) {
      const data = authorize();
      if (typeof input?.id !== "string" || typeof input.enabled !== "boolean")
        throw new ExtensionError("invalid-input", "请选择一个定时计划。");
      const workspacePath = join(data, "workspace");
      const brain = await brainId(data);
      const plan = (await deps.agent.listAutomations({ workspacePath })).find(
        (plan) => plan.automationId === input.id && plan.targetTaskId === brain,
      );
      if (!brain || !plan || !["active", "paused"].includes(plan.lifecycleStatus))
        throw new ExtensionError("forbidden", "请选择仍可启停的助理计划。");
      authorize();
      await deps.agent.setAutomationEnabled({
        workspacePath,
        automationId: plan.automationId,
        enabled: input.enabled,
      });
    },
    async setLimits(input: ZbotRunLimits) {
      authorize();
      await budget.update(zbotRunLimitsSchema.parse(input));
    },
    async activity(call: CapabilityCallContext) {
      if (call.pluginId !== PLUGIN) throw new ExtensionError("forbidden", "请选择本机 Zbot。");
      authorize();
      const value = await deps.zbotProjection?.();
      authorize();
      return value?.activity ?? { bots: [], runs: [] };
    },
    async extensionOverview(call: CapabilityCallContext) {
      if (call.pluginId !== PLUGIN)
        throw new ExtensionError("forbidden", "该视图只提供本机助理的运行概览。");
      return overview();
    },
  };
}
