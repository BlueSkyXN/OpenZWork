export const zbotNativeModule = {
  id: "zbot-native",
  requires: [
    "app-control",
    "project",
    "provider",
    "rpc",
    "services",
    "session-control",
    "shared",
    "sqlite-migrations",
  ],
  provides: ["zbot-service"],
  publicEntrypoints: ["contract.ts", "index.ts"],
} as const;
