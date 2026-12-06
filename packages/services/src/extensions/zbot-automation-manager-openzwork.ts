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
import { hasPersistedZbotGrant } from "./zbot-schedule-openzwork.js";
import type { IPluginManagementService } from "#src/plugins/pluginManagement.js";
import type { CapabilityCallContext } from "./capabilityTypes.js";

export type ZbotProjection = () => Promise<{
  activity: import("@zcode/shared/extension-host").ZbotCompanionActivity;
  plans: ZbotOverview["plans"];
}>;

const PLUGIN = "zbot@zcode-plugins-official";

export function createZbotAutomationManager(deps: {
  dataDir: string;
  pluginManagement: Pick<IPluginManagementService, "listPlugins">;
  inventoryWorkspacePath: string;
  zbotProjection?: ZbotProjection;
  agent: Pick<IZCodeAgentService, "listAutomations" | "getAppUsageStats" | "setAutomationEnabled">;
}) {
  const budget = new ZbotRunBudget(join(deps.dataDir, "zbot-automatic.sqlite"));
  async function readGrantedZbotDirectory() {
    // 冷启动与不同窗口的原生操作都从同一份声明和落盘授权读取。
    const result = await deps.pluginManagement.listPlugins({
      workspacePath: deps.inventoryWorkspacePath,
      configScope: "user",
    });
    const plugin = result.plugins.find((p) => p.id === PLUGIN);
    return (await hasPersistedZbotGrant(plugin, join(deps.dataDir, "grants.json")))
      ? plugin?.dataPath
      : undefined;
  }
  async function authorize() {
    const data = await readGrantedZbotDirectory();
    if (!data) throw new ExtensionError("not-granted", "请在桌面启用 Zbot 并授予会话权限。");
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
    const data = await authorize();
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
    await authorize();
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
    readGrantedZbotDirectory,
    overview,
    async setPlan(input: { id: string; enabled: boolean }) {
      const data = await authorize();
      if (typeof input?.id !== "string" || typeof input.enabled !== "boolean")
        throw new ExtensionError("invalid-input", "请选择一个定时计划。");
      const workspacePath = join(data, "workspace");
      const brain = await brainId(data);
      const plan = (await deps.agent.listAutomations({ workspacePath })).find(
        (plan) => plan.automationId === input.id && plan.targetTaskId === brain,
      );
      if (!brain || !plan || !["active", "paused"].includes(plan.lifecycleStatus))
        throw new ExtensionError("forbidden", "请选择仍可启停的助理计划。");
      await authorize();
      await deps.agent.setAutomationEnabled({
        workspacePath,
        automationId: plan.automationId,
        enabled: input.enabled,
      });
    },
    async setLimits(input: ZbotRunLimits) {
      await authorize();
      await budget.update(zbotRunLimitsSchema.parse(input));
    },
    async activity(call: CapabilityCallContext) {
      if (call.pluginId !== PLUGIN) throw new ExtensionError("forbidden", "请选择本机 Zbot。");
      await authorize();
      const value = await deps.zbotProjection?.();
      await authorize();
      return value?.activity ?? { bots: [], runs: [] };
    },
    async extensionOverview(call: CapabilityCallContext) {
      if (call.pluginId !== PLUGIN)
        throw new ExtensionError("forbidden", "该视图只提供本机助理的运行概览。");
      return overview();
    },
  };
}
