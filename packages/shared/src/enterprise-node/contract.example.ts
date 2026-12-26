import { enterpriseCurrentPath, watchSnapshot } from "./index.js";
import type { EnterpriseBinding } from "./contract.js";

export const exampleBinding: EnterpriseBinding = {
  connectionId: "example-connection",
  id: "example",
  url: "https://example.invalid/manifest",
};

export function observePublication(root: string, refresh: () => void) {
  const stop = watchSnapshot(enterpriseCurrentPath(root), refresh);
  refresh();
  return stop;
}
