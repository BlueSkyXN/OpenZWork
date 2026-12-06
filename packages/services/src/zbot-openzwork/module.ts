export const zbotNativeModule = {
  id: "zbot-native",
  requires: ["app-control", "project", "rpc", "services", "session-control", "sqlite-migrations"],
  provides: ["zbot-service"],
  publicEntrypoints: ["contract.ts", "index.ts"],
} as const;
