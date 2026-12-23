/**
 * cli-enterprise-text 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliEnterpriseTextModule = {
  id: "cli-enterprise-text",
  requires: ["enterprise-node", "shared", "zcode-cli"],
  provides: ["cli-enterprise-text"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
