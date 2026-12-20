export const moduleDefinition = {
  id: "enterprise-node",
  requires: ["enterprise-protocol", "provider", "shared", "zcode-cli", "provider-node"],
  provides: ["enterprise-node"],
} as const;
