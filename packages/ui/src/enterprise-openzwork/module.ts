export const enterpriseSettingsModule = {
  id: "enterprise-settings-ui",
  requires: [
    "ui",
    "services",
    "shared",
    "enterprise-protocol",
    "enterprise-sync-service",
    "provider",
  ],
  provides: ["enterprise-settings"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
