import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  enterpriseManifestSchema,
  enterpriseResourceKinds,
  enterpriseResourceSchemas,
  enterpriseReportSchema,
  enterpriseContributionSchema,
  enterpriseReceiptSchema,
} from "@zcode/shared/enterprise-protocol";

const root = new URL("../../../docs/openzwork/enterprise/", import.meta.url);
const json = async (url: URL) => JSON.parse(await readFile(url, "utf8"));

describe("OpenZWork Enterprise v1", () => {
  it("validates the minimal and complete static catalogs, including relative ZIP links", async () => {
    for (const fixture of ["minimal", "full"]) {
      const catalog = new URL(`examples/${fixture}/manifest.json`, root);
      const manifest = enterpriseManifestSchema.parse(await json(catalog));
      expect(Object.keys(manifest.resources).sort()).toEqual(
        fixture === "minimal" ? ["providers"] : [...enterpriseResourceKinds].sort(),
      );
      expect(manifest.endpoints).toBeUndefined();
      for (const kind of enterpriseResourceKinds) {
        const ref = manifest.resources[kind];
        if (!ref) continue;
        const url = new URL(ref.url, catalog);
        const data = await json(url);
        const doc = enterpriseResourceSchemas[kind].parse(data);
        expect(doc.items.length).toBeGreaterThan(0);
        expect(
          enterpriseResourceSchemas[kind].safeParse({ ...doc, items: [...doc.items, ...doc.items] })
            .success,
        ).toBe(false);
        if (kind === "skills") {
          for (const item of enterpriseResourceSchemas.skills.parse(data).items) {
            const bytes = await readFile(new URL(item.downloadUrl, url));
            expect(bytes.length).toBe(item.sizeBytes);
            expect(createHash("sha256").update(bytes).digest("hex")).toBe(item.sha256);
          }
        }
      }
    }
  });

  it("ignores new categories and envelope metadata without weakening known item validation", async () => {
    const manifest = await json(new URL("examples/minimal/manifest.json", root));
    const known = await json(new URL("examples/minimal/providers.json", root));
    const next = {
      ...manifest,
      publication: { label: "optional" },
      resources: { ...manifest.resources, futureType: { url: "./other.json", revision: "2" } },
      endpoints: { report: "./report", futureWrite: "./future" },
    };
    expect(enterpriseManifestSchema.parse(next)).toEqual({
      ...manifest,
      endpoints: { report: "./report" },
    });
    expect(enterpriseResourceSchemas.providers.parse({ ...known, notes: "v1.1" })).toEqual(known);
    for (const extra of [
      { token: "x" },
      { apiKey: "x" },
      { authorization: "x" },
      { headers: {} },
    ]) {
      expect(enterpriseManifestSchema.safeParse({ ...next, ...extra }).success).toBe(false);
      expect(enterpriseResourceSchemas.providers.safeParse({ ...known, ...extra }).success).toBe(
        false,
      );
    }
    expect(
      enterpriseManifestSchema.safeParse({
        ...next,
        resources: { ...next.resources, skills: { revision: "1", url: 42 } },
      }).success,
    ).toBe(false);
    expect(
      enterpriseResourceSchemas.providers.safeParse({
        ...known,
        items: [{ ...known.items[0], futureKey: true }],
      }).success,
    ).toBe(false);
  });

  it("rejects foreign revisions, credential fields, wrong transports and malformed links", async () => {
    const manifest = await json(new URL("examples/minimal/manifest.json", root));
    const providers = await json(new URL("examples/minimal/providers.json", root));
    const provider = providers.items[0];
    for (const change of [
      { schemaVersion: 2 },
      { resources: { providers: {} } },
      { token: "x" },
      { syncInterval: 0 },
    ]) {
      expect(enterpriseManifestSchema.safeParse({ ...manifest, ...change }).success).toBe(false);
    }
    for (const url of [
      "//other.example.org/path",
      "file:///tmp/x",
      "https://user:pass@example.org",
      "http://example.org",
      "./a?token=x",
      "javascript:alert(1)",
    ]) {
      expect(
        enterpriseManifestSchema.safeParse({ ...manifest, endpoints: { report: url } }).success,
      ).toBe(false);
    }
    for (const change of [
      { apiKey: "x" },
      { defaultModel: "unlisted" },
      { models: [] },
      { models: [...provider.models, ...provider.models] },
    ]) {
      expect(
        enterpriseResourceSchemas.providers.safeParse({
          ...providers,
          items: [{ ...provider, ...change }],
        }).success,
      ).toBe(false);
    }
    expect(
      enterpriseResourceSchemas.mcp.safeParse({
        schemaVersion: 1,
        items: [{ id: "a", name: "X", type: "http", command: "run" }],
      }).success,
    ).toBe(false);
  });

  it("allows only declared report and contribution data", () => {
    const result = { category: "skills", id: "demo", status: "failed", reason: "invalid_archive" };
    const report = {
      schemaVersion: 1,
      reportId: "r1",
      deviceId: "d1",
      clientVersion: "1.0.0",
      revision: "a",
      at: "2026-01-01T00:00:00Z",
      results: [result],
    };
    expect(enterpriseReportSchema.parse(report)).toEqual(report);
    expect(
      enterpriseReportSchema.safeParse({ ...report, results: Array(2000).fill(result) }).success,
    ).toBe(true);
    expect(
      enterpriseReportSchema.safeParse({ ...report, results: Array(2001).fill(result) }).success,
    ).toBe(false);
    expect(
      enterpriseReportSchema.safeParse({
        ...report,
        results: Array(1500).fill({ ...result, version: "中".repeat(256) }),
      }).success,
    ).toBe(false);
    expect(
      enterpriseReportSchema.safeParse({
        ...report,
        results: [{ ...result, reason: "file /path/to/user" }],
      }).success,
    ).toBe(false);
    const contribution = { schemaVersion: 1, category: "skills", name: "demo", content: "# Demo" };
    expect(enterpriseContributionSchema.parse(contribution)).toEqual(contribution);
    expect(enterpriseContributionSchema.safeParse({ ...contribution, apiKey: "x" }).success).toBe(
      false,
    );
    expect(enterpriseReceiptSchema.parse({ accepted: true, id: "r1" }).accepted).toBe(true);
  });

  it("checks both the serialized UTF-8 request and the existing text limit", () => {
    const input = {
      schemaVersion: 1,
      category: "prompts",
      name: "示例",
      description: "说明",
      content: "",
    };
    const budget = 900 * 1024 - Buffer.byteLength(JSON.stringify(input));
    const content = "中".repeat(Math.floor(budget / 3)) + "a".repeat(budget % 3);
    const atLimit = { ...input, content };
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(900 * 1024);
    expect(enterpriseContributionSchema.safeParse(atLimit).success).toBe(true);
    for (const change of [
      { content: content + "x" },
      { description: "说明!" },
      { content: '"'.repeat(460800) },
      { content: "a".repeat(512 * 1024 + 1) },
    ]) {
      expect(enterpriseContributionSchema.safeParse({ ...atLimit, ...change }).success).toBe(false);
    }
    expect(
      enterpriseContributionSchema.safeParse({ ...input, content: "a".repeat(512 * 1024) }).success,
    ).toBe(true);
  });

  it("documents pilot reads, reports and management while sharing contribution intake", async () => {
    const { paths, components } = await json(new URL("openapi.json", root));
    const prefix = "/openapi/openzwork/v1/";
    const query = { $ref: "#/components/parameters/Channel" };
    expect(components.parameters.Channel).toMatchObject({
      name: "channel",
      in: "query",
      schema: { enum: ["stable", "pilot"], default: "stable" },
    });
    for (const kind of ["manifest", ...enterpriseResourceKinds, "download"]) {
      expect(paths[prefix + kind].get.parameters).toContainEqual(query);
    }
    expect(paths[prefix + "report"].post.parameters).toContainEqual(query);
    expect(paths[prefix + "contribute"].post.parameters).toBeUndefined();
    for (const name of ["activate", "publish"]) {
      const schema =
        paths["/api/enterprise/" + name].post.requestBody.content["application/json"].schema;
      expect(schema.properties.channel).toEqual(components.parameters.Channel.schema);
      if (name === "activate") expect(schema.properties.followStable.type).toBe("boolean");
    }
  });

  it("maps each read and write operation to the published wire format", async () => {
    const { paths } = await json(new URL("openapi.json", root));
    const prefix = "/openapi/openzwork/v1/";
    const reference = (name: string) => ({ $ref: "./v1.schema.json#/$defs/" + name });
    for (const kind of ["manifest", ...enterpriseResourceKinds]) {
      expect(paths[prefix + kind].get.responses["200"].content["application/json"].schema).toEqual(
        reference(kind),
      );
    }
    for (const kind of ["report", "contribute"]) {
      const op = paths[prefix + kind].post;
      expect(op.requestBody.content["application/json"].schema).toEqual(reference(kind));
      expect(op.responses["200"].content["application/json"].schema).toEqual(reference("receipt"));
    }
  });

  it("keeps the published JSON Schema in sync with the runtime contracts", async () => {
    const schema = await json(new URL("v1.schema.json", root));
    const contracts = {
      manifest: enterpriseManifestSchema,
      ...enterpriseResourceSchemas,
      report: enterpriseReportSchema,
      contribute: enterpriseContributionSchema,
      receipt: enterpriseReceiptSchema,
    };
    for (const [name, contract] of Object.entries(contracts)) {
      const generated = z.toJSONSchema(contract, { io: "input" });
      delete generated.$schema;
      expect(schema.$defs[name]).toEqual(generated);
    }
  });
});
