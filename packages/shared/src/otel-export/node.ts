import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  OTEL_CREDENTIAL_PREFIX,
  langfuseTargetSchema,
  otelConfigSchema,
  otelTokenSchema,
  sameOtelTarget,
  type OtelState,
} from "./index.js";

export { postOtlp } from "./transport.js";
export type { Delivery } from "./transport.js";

export type OtelSnapshot = OtelState & { credentialId?: string };

export function otelFile(root: string): string {
  return join(root, "otel.json");
}

/** 单独读取用户配置。不能从合并过项目配置的对象中推导导出目标。 */
export async function readOtelSnapshot(root: string): Promise<OtelSnapshot> {
  let raw: string;
  try {
    raw = await readFile(otelFile(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { config: otelConfigSchema.parse({}), hasToken: false, revision: "missing" };
  }
  const {
    credentialId,
    generation: _generation,
    ...settings
  } = z
    .looseObject({
      credentialId: z.uuid().optional(),
      generation: z.uuid().optional(),
    })
    .parse(JSON.parse(raw));
  const config = otelConfigSchema.parse(settings);
  return {
    config,
    credentialId,
    hasToken: !!credentialId,
    revision: createHash("sha256").update(raw).digest("hex"),
  };
}

export function otelCredentialKey(id: string): string {
  return OTEL_CREDENTIAL_PREFIX + z.uuid().parse(id);
}

/** 即使文件被手动编辑，凭据库中的原地址仍必须与实际请求地址完全匹配。 */
export async function readOtelToken(
  snapshot: OtelSnapshot,
  load: (key: string) => Promise<string | null>,
): Promise<string | undefined> {
  if (!snapshot.credentialId) {
    if (snapshot.config.langfuse) throw new Error("otel.credentials");
    return undefined;
  }
  const raw = await load(otelCredentialKey(snapshot.credentialId));
  const record = z
    .strictObject({
      endpoint: z.string(),
      langfuse: langfuseTargetSchema.optional(),
      token: otelTokenSchema,
    })
    .parse(JSON.parse(raw ?? "null"));
  if (!sameOtelTarget(record, snapshot.config)) throw new Error("otel.credentials");
  return record.token;
}
