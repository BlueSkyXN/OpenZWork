export const zbotUiModule = {
  id: "zbot-ui",
  requires: ["ui", "services", "shared"],
  provides: ["zbot-entry"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
