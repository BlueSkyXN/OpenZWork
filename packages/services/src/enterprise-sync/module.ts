/**
 * enterprise-sync-service 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const enterpriseSyncServiceModule = {
  id: "enterprise-sync-service",
  requires: ["data-directory", "enterprise-node", "enterprise-protocol", "services", "shared"],
  provides: ["enterprise-sync-service"],
  publicEntrypoints: ["index.ts", "contract.ts", "node.ts", "cli.ts"],
} as const;
