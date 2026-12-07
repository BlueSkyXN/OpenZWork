import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const root = resolve(import.meta.dirname, "../..");
const { decodeZCodeBuiltinRelease } = await tsImport(
  pathToFileURL(resolve(root, "packages/provider-node/src/zcode-builtin-release.ts")).href,
  import.meta.url,
);
for (const filename of ["zcode-builtin.json", "zcode-builtin.test.json"]) {
  const data = JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;

  test(`${filename}: prefixed GLM-5.3 gets 500k; Flash variants keep 1M`, () => {
    const input = {
      providerId: "custom",
      apiType: "anthropic-messages",
      baseUrl: "https://example.com/api",
    };
    for (const modelId of ["glm-5.3", "vendor/GLM-5.3"]) {
      assert.equal(rules.resolve({ ...input, modelId }).toJSON().properties.contextWindow, 500000);
    }
    for (const modelId of ["GLM-5.3-Flash", "glm-5.3-flashx", "vendor/glm-5.3-flash"]) {
      assert.equal(rules.resolve({ ...input, modelId }).toJSON().properties.contextWindow, 1000000);
    }
  });
}
