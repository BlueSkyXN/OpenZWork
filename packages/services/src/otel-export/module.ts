/**
 * otel-export-service 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const otelExportServiceModule = {
  id: "otel-export-service",
  requires: ["otel-export", "services", "shared"],
  provides: ["otel-export-service"],
  publicEntrypoints: ["index.ts", "contract.ts", "node.ts"],
} as const;
