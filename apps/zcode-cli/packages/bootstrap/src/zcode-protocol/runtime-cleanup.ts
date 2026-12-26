// Modified for the private fork, 2026-09-21: remove product/telemetry wiring in this file.
import type { Logger, McpPort } from "@zcode/contracts";
import type { ZCodeProcessResourceSampler } from "../process-resource-sampler.js";
import type { McpConnectionPool, McpTelemetryTracker } from "@zcode/adapters/mcp";
import type { SqliteSessionStore } from "@zcode/adapters/storage";
import { closeSessionStore } from "../app/session-store.js";
import type { NodeReplBrowserBroker } from "../app/node-repl-browser-broker.js";
import type { ZCodeProtocolAgentServer } from "./server.js";

const DEFAULT_CLEANUP_BUDGET_MS = 1_200;
const CLEANUP_STEP_BUDGET_MS = 400;

export async function cleanupProtocolRuntime(options: {
  logger: Logger;
  deadlineAt?: number;
  otel?: { close(remainingMs: number): Promise<void> }; // OpenZWork(OZ-F018)
  server?: Pick<ZCodeProtocolAgentServer, "shutdown" | "disposeProjections">;
  mcpTelemetryTracker?: Pick<McpTelemetryTracker, "stop">;
  nodeReplBrowserBroker?: Pick<NodeReplBrowserBroker, "close">;
  mcpPort?: Pick<McpPort, "close">;
  mcpConnectionPool?: Pick<McpConnectionPool, "close">;
  sessionStore?: SqliteSessionStore;
  providerRegistryRuntime?: { dispose(): unknown };
  // OpenZWork（v3.18.1 同步）：sampler 节拍链恢复（上游同位字段）。
  processResourceSampler?: Pick<ZCodeProcessResourceSampler, "stop">;
  pluginPreparation?: { dispose(): unknown };
}): Promise<void> {
  const deadline = options.deadlineAt ?? Date.now() + DEFAULT_CLEANUP_BUDGET_MS;
  const step = async (resource: string, cleanup: () => unknown | Promise<unknown>) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      // 共用绝对 deadline；某项失败/挂起不阻止其余资源被尝试，也不逐项续时。
      await Promise.race([
        Promise.resolve().then(cleanup),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Protocol cleanup timed out")),
            Math.max(0, Math.min(CLEANUP_STEP_BUDGET_MS, deadline - Date.now())),
          );
        }),
      ]);
    } catch (error) {
      options.logger.warn(`ZCode Protocol ${resource} shutdown failed`, {
        errorType: error instanceof Error ? error.name : typeof error,
        event: `zcode_protocol.${resource}.shutdown.failed`,
        module: "bootstrap.zcode_protocol",
      });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  await Promise.all([
    step("sampler", () => (options as { processResourceSampler?: { stop(): Promise<void> } }).processResourceSampler?.stop()),
    step("plugin_preparation", () => options.pluginPreparation?.dispose()),
    step("mcp_telemetry", () => options.mcpTelemetryTracker?.stop()),
  ]);
  await step("sessions", () => options.server?.shutdown());
  await step("projections", () => options.server?.disposeProjections());
  await Promise.all([
    // OpenZWork(OZ-F018): 会话关闭挂起也要尝试排空共用队列，沿用本次退出剩余时间。
    step("otel", () => options.otel?.close(Math.max(0, Math.min(CLEANUP_STEP_BUDGET_MS, deadline - Date.now())))),
    step("node_repl_browser_broker", () => options.nodeReplBrowserBroker?.close()),
    // 不能在同一个 finally 内 await：port 挂起时 pool 仍必须得到 close。
    step("mcp", () => options.mcpPort?.close()),
    step("mcp_pool", () => options.mcpConnectionPool?.close()),
  ]);
  await Promise.all([
    step("session_store", () => {
      if (options.sessionStore) closeSessionStore(options.sessionStore);
    }),
    step("provider_registry", () => options.providerRegistryRuntime?.dispose()),
  ]);
}
