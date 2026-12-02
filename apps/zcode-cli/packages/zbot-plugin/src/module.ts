/**
 * zbot-plugin 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const zbotPluginModule = {
  id: "zbot-plugin",
  requires: ["plugin-api", "zcode-cli"],
  provides: ["zbot-plugin"],
  publicEntrypoints: ["extension.ts", "client.ts", "transport.ts", "contract.ts"],
} as const;
