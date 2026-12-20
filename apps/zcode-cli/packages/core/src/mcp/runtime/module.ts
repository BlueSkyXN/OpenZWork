export const mcpRuntimeModule = {
  id: "mcp-runtime",
  // OpenZWork(OZ-F017): 读取本机企业 MCP 快照。
  requires: ["zcode-cli", "shared", "plugin-discovery", "live-config-watch", "plugin-host-queries", "enterprise-node"],
  provides: ["mcp-runtime"],
  publicEntrypoints: ["contract.ts", "session.ts"],
} as const;
