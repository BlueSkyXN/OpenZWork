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
  test(`${filename}: GLM prefix defaults to the current model capabilities, with known exceptions`, () => {
    for (const apiType of ["anthropic-messages", "openai-chat-completions", "openai-responses"]) {
      const resolveModel = (modelId) =>
        rules
          .resolve({ modelId, providerId: "custom", apiType, baseUrl: "https://example.com" })
          .toJSON();
      const family = resolveModel("GLM-5.3-Flash");
      assert.equal(family.properties.contextWindow, 1000000);
      for (const id of ["GLM-new", "glmNext", "vendor/GlM-preview"]) {
        const config = resolveModel(id);
        assert.deepEqual(config.properties, family.properties);
        assert.equal(config.optionSpecs.maxOutputTokens.max, 128000);
        assert.deepEqual(config.optionSpecs.reasoningLevel.values, ["low", "high", "max"]);
      }
      for (const id of ["vendor/not-glm-new", "glm-org/other", "GLM-5", "GLM-4V-Flash"]) {
        assert.deepEqual(resolveModel(id).optionSpecs.reasoningLevel.values, [
          "disabled",
          "enabled",
        ]);
      }
      assert.equal(resolveModel("GLM-4V-Flash").properties.inputFormat.supportsPdf, false);
      assert.deepEqual(resolveModel("GLM-5.2").optionSpecs.reasoningLevel.values, [
        "disabled",
        "high",
        "max",
      ]);
    }
  });

  test(`${filename}: custom GLM-5.4 models resolve to 500k`, () => {
    for (const modelId of ["GLM-5.4", "vendor/glm-5.4"]) {
      const config = rules.resolve({
        providerId: "custom", modelId, apiType: "openai-responses", baseUrl: "https://example.com",
      }).toJSON();
      assert.equal(config.properties.contextWindow, 500000);
    }
  });
}
