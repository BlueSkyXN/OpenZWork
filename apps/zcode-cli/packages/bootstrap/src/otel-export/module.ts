/**
 * otel-export-agent 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const otelExportAgentModule = {
  id: "otel-export-agent",
  requires: ["otel-export", "provider-node", "shared", "zcode-cli"],
  provides: ["otel-export-agent"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
