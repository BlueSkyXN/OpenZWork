export const zbotUiModule = {
  id: "zbot-ui",
  requires: ["ui", "services", "shared", "auxiliary-models-ui"],
  provides: ["zbot-entry"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
