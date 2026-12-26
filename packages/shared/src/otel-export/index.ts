import { z } from "zod";
import { OTEL_SIGNALS, type OtelConfig } from "./contract.js";

export * from "./contract.js";

export const OTEL_CREDENTIAL_PREFIX = "openzwork:host-private:otel:";

/** 只接受基础路径。端点经同一规则规范化后才能比较或关联令牌。 */
export function normalizeOtelEndpoint(value: string): string | undefined {
  const base = value.trim();
  if (!/^https?:\/\/[^/]/iu.test(base) || /[\s\\?#]/u.test(base) || base.length > 2048)
    return undefined;
  // 部分浏览器没有 URL.parse。构造器的解析规则相同，输入未完成时按无效地址处理。
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  if (url.username || url.password || /\/v1\/(?:traces|metrics|logs)\/*$/iu.test(url.pathname))
    return undefined;
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return undefined;
  return url.href.replace(/\/+$/u, "");
}

export const otelTokenSchema = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/u);
export const otelConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    endpoint: z.string().trim().default(""),
    serviceName: z
      .string()
      .trim()
      .regex(/^[\w.-]{1,128}$/u)
      .default("openzwork-agent"),
    signals: z
      .array(z.enum(OTEL_SIGNALS))
      .min(1)
      .max(OTEL_SIGNALS.length)
      .refine((items) => new Set(items).size === items.length)
      .default(["traces", "metrics"]),
    includeModel: z.boolean().default(false),
  })
  .refine(
    (config) => (!config.enabled && !config.endpoint) || !!normalizeOtelEndpoint(config.endpoint),
  )
  .transform(
    (config): OtelConfig => ({ ...config, endpoint: normalizeOtelEndpoint(config.endpoint) ?? "" }),
  );

export const otelEditSchema = z
  .strictObject({
    config: otelConfigSchema,
    revision: z.string().min(1),
    token: otelTokenSchema.nullable().optional(),
  })
  .refine((edit) => !edit.token || !!edit.config.endpoint);
