export const auxiliaryModelsUiModule = {
  id: "auxiliary-models-ui",
  requires: ["ui", "services", "shared", "provider"],
  provides: ["model-choice-field", "auxiliary-model-settings"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
