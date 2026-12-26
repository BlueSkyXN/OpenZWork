import { z } from "zod";

const schemaVersion = z.literal(1);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const text = z.string().max(256).regex(/\S/);
const description = z.string().max(4096).optional();
const content = z
  .string()
  .max(512 * 1024)
  .regex(/\S/);
const version = text;
const sha256 = z.string().regex(/^[a-fA-F0-9]{64}$/);
const enabled = z.boolean().optional();
const installMode = z.enum(["auto", "recommended", "optional"]).optional();

function validUrl(value: string, relative: boolean): boolean {
  if (/[\s\\#]/.test(value) || value.startsWith("//")) return false;
  const url = URL.parse(value, relative ? "https://catalog.invalid/manifest" : undefined);
  if (!url || url.username || url.password) return false;
  for (const key of url.searchParams.keys()) {
    if (/^(?:access[_-]?token|token|authorization|api[_-]?key|key|secret|password)$/i.test(key))
      return false;
  }
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  );
}

export const ENTERPRISE_URL_MAX_LENGTH = 4096;
const address = z.string().min(1).max(ENTERPRISE_URL_MAX_LENGTH);
const link = address
  .refine((value) => validUrl(value, true))
  .describe("HTTPS 或回环 HTTP 地址，允许相对当前文档的引用");
const endpoint = address
  .refine((value) => validUrl(value, false))
  .describe("HTTPS 或回环 HTTP 绝对地址");
const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

export const enterpriseProviderSchema = z
  .strictObject({
    id,
    name: text,
    api: z.strictObject({
      type: z.enum([
        "anthropic-messages",
        "openai-chat-completions",
        "openai-responses",
        "google-generative-ai",
        "google-interactions",
      ]),
      baseUrl: endpoint,
    }),
    models: z
      .array(z.strictObject({ id: text, name: text }))
      .min(1)
      .refine(uniqueIds),
    defaultModel: text.optional(),
    credentialMode: z.enum(["user-provided", "none"]).optional(),
    enabled,
  })
  .refine(
    (item) =>
      item.defaultModel === undefined ||
      item.models.some((model) => model.id === item.defaultModel),
  );

export const enterpriseSkillSchema = z.strictObject({
  id,
  name: text,
  description,
  version,
  downloadUrl: link,
  sha256,
  sizeBytes: z.int().positive().optional(),
  installMode,
  enabled,
  dependencies: z.array(id).optional(),
});

const mcp = z.discriminatedUnion("type", [
  z.strictObject({ id, name: text, type: z.enum(["http", "sse"]), url: endpoint, enabled }),
  z.strictObject({
    id,
    name: text,
    type: z.literal("stdio"),
    command: text,
    args: z.array(z.string()).optional(),
    enabled,
  }),
]);
const documentItem = z.strictObject({ id, name: text, description, content });
// v1 只消费已声明字段。外层允许增量元数据，凭据保留字在静态 Schema 和运行时均拒绝。
const forbidden = z.never().optional();
const noCredentials = {
  token: forbidden,
  accessToken: forbidden,
  apiKey: forbidden,
  authorization: forbidden,
  headers: forbidden,
  credentials: forbidden,
  password: forbidden,
  secret: forbidden,
};

function catalog<T extends z.ZodType<{ id: string }>>(item: T) {
  return z.object({ ...noCredentials, schemaVersion, items: z.array(item).refine(uniqueIds) });
}

export const enterpriseResourceSchemas = {
  providers: catalog(enterpriseProviderSchema),
  skills: catalog(enterpriseSkillSchema),
  mcp: catalog(mcp),
  plugins: catalog(
    z.strictObject({ id, name: text, marketplaceId: id, version: version.optional(), installMode }),
  ),
  marketplaces: catalog(z.strictObject({ id, name: text, source: link })),
  features: catalog(
    z.strictObject({ id, enabled: z.boolean(), minClientVersion: version.optional() }),
  ),
  settings: catalog(z.strictObject({ id, value: z.union([z.string(), z.number(), z.boolean()]) })),
  updates: catalog(
    z.strictObject({
      id,
      product: text,
      version,
      platform: z.enum(["darwin", "win32", "linux"]),
      arch: z.enum(["arm64", "x64"]),
      downloadUrl: link,
      channel: text.optional(),
      sha256: sha256.optional(),
      releaseNotes: z.string().max(16384).optional(),
    }),
  ),
  agents: catalog(documentItem),
  commands: catalog(documentItem),
  prompts: catalog(documentItem),
};

export type EnterpriseResourceKind = keyof typeof enterpriseResourceSchemas;
export const enterpriseResourceKinds = Object.keys(
  enterpriseResourceSchemas,
) as EnterpriseResourceKind[];
const category = z.enum(enterpriseResourceKinds);
const reference = z.strictObject({ revision: text, url: link });

// 枚举来自唯一类别表。z.object 会丢弃未来类别，已知引用仍由 strictObject 校验。
const resourceReferences = Object.fromEntries(
  enterpriseResourceKinds.map((kind) => [kind, reference.optional()]),
) as Record<EnterpriseResourceKind, z.ZodOptional<typeof reference>>;

export const enterpriseManifestSchema = z.object({
  ...noCredentials,
  schemaVersion,
  id,
  name: text,
  revision: text,
  syncInterval: z.int().positive().optional(),
  resources: z.object(resourceReferences),
  endpoints: z
    .object({ ...noCredentials, report: link.optional(), contribute: link.optional() })
    .optional(),
});

export const ENTERPRISE_MAX_POST_BYTES = 900 * 1024;
export const ENTERPRISE_MAX_REPORT_RESULTS = 2000;

// 请求体按真实发送格式计量，计入元数据、JSON 转义和多字节字符。
function fitsRequestBody(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= ENTERPRISE_MAX_POST_BYTES;
}

export const enterpriseReportSchema = z
  .strictObject({
    schemaVersion,
    reportId: id,
    deviceId: id,
    clientVersion: version,
    revision: text,
    at: z.iso.datetime({ offset: true }),
    results: z
      .array(
        z.strictObject({
          category,
          id,
          status: z.enum(["available", "applied", "pending", "failed", "removed"]),
          version: version.optional(),
          reason: z
            .string()
            .regex(/^[A-Za-z0-9_.-]{1,64}$/)
            .optional(),
        }),
      )
      .max(ENTERPRISE_MAX_REPORT_RESULTS),
  })
  .refine(fitsRequestBody)
  .describe("每份回报按 JSON.stringify 序列化后的 UTF-8 请求体不得超过 900 KiB。");
export const enterpriseContributionSchema = z
  .strictObject({
    schemaVersion,
    category: z.enum(["skills", "agents", "commands", "prompts"]),
    name: text,
    description,
    content,
  })
  .refine(fitsRequestBody)
  .describe(
    "正文最多 524288 个 UTF-16 代码单元。完整投稿按 JSON.stringify 序列化后的 UTF-8 请求体不得超过 900 KiB。",
  );
export const enterpriseReceiptSchema = z.strictObject({ accepted: z.literal(true), id: text });

export type EnterpriseManifest = z.infer<typeof enterpriseManifestSchema>;
export type EnterpriseResourceDocument<K extends EnterpriseResourceKind = EnterpriseResourceKind> =
  z.infer<(typeof enterpriseResourceSchemas)[K]>;
export type EnterpriseResourceItem<K extends EnterpriseResourceKind = EnterpriseResourceKind> =
  EnterpriseResourceDocument<K>["items"][number];
export type EnterpriseProvider = z.infer<typeof enterpriseProviderSchema>;
export type EnterpriseSkill = z.infer<typeof enterpriseSkillSchema>;
export type EnterpriseReport = z.infer<typeof enterpriseReportSchema>;
export type EnterpriseContribution = z.infer<typeof enterpriseContributionSchema>;
export type EnterpriseReceipt = z.infer<typeof enterpriseReceiptSchema>;
