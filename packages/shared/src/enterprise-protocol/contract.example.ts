import { enterpriseManifestSchema } from "./contract.js";

export const exampleManifest = enterpriseManifestSchema.parse({
  schemaVersion: 1,
  id: "example",
  name: "Example",
  revision: "1",
  resources: { providers: { revision: "1", url: "./providers.json" } },
});
