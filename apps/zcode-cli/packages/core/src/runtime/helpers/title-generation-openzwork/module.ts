export const cliTitleGenerationModule = {
  id: "cli-title-generation",
  requires: ["zcode-cli"],
  provides: ["title-generation-runtime"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
