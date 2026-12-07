// Gemini 4 与 Google 原生协议的内置配置验收，规格见 docs/builtin-provider-maintenance/gemini-4.md。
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
const { compileModelOptionMaps } = await tsImport(
  pathToFileURL(resolve(root, "packages/model-option-map/src/option-maps.ts")).href,
  import.meta.url,
);

const readRelease = async (filename) =>
  JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));

// 求值器返回无原型对象；转成普通 JSON 后再比较最终请求体。
const finalBody = (config, reasoningLevel) =>
  JSON.parse(
    JSON.stringify(
      compileModelOptionMaps(config.optionSpecs).apply(
        {},
        { reasoningLevel, maxOutputTokens: config.optionSpecs.maxOutputTokens.max },
      ),
    ),
  );

for (const filename of ["zcode-builtin.json", "zcode-builtin.test.json"]) {
  const data = await readRelease(filename);
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;
  test(`${filename}: custom providers on the Google protocols always get a complete config`, () => {
    for (const apiType of ["google-interactions", "google-generative-ai"]) {
      const config = rules
        .resolve({
          providerId: "custom",
          apiType,
          baseUrl: "https://example.com/v1beta",
          modelId: "some-future-model",
        })
        .toJSON();
      for (const level of config.optionSpecs.reasoningLevel.values) {
        assert.doesNotThrow(() => finalBody(config, level), apiType);
      }
    }
  });
}
