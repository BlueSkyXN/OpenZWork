import { z } from "zod";
import { OTEL_SIGNALS, type OtelConfig } from "./contract.js";

export * from "./contract.js";

export const OTEL_CREDENTIAL_PREFIX = "openzwork:host-private:otel:";

// 项目 ID 是配置标识，不要把误填的 Langfuse 公钥、密钥或控制字符写进普通配置。
export const langfuseProjectIdSchema = z
  .string()
  .trim()
  .max(256)
  .regex(/^(?![sp]k-lf-)[a-z0-9][a-z0-9._-]*$/iu);
export const langfuseTargetSchema = z.strictObject({ projectId: langfuseProjectIdSchema });

/** 保存基础路径。直连允许粘贴官方的 OTLP 地址，发送时只追加一次信号路径。 */
export function normalizeOtelEndpoint(
  value: string,
  langfuse?: OtelConfig["langfuse"],
): string | undefined {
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
  if (url.username || url.password) return undefined;
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return undefined;
  if (langfuse) {
    url.pathname = url.pathname.replace(/\/api\/public\/otel(?:\/v1\/traces)?\/*$/u, "");
    // 双后缀不能在每次读盘时继续缩短，否则凭据会绑定到另一个路径。
    if (/\/api\/public\/otel\/*$/u.test(url.pathname)) return undefined;
  }
  if (/\/v1\/(?:traces|metrics|logs)\/*$/iu.test(url.pathname)) return undefined;
  const normalized = url.href.replace(/\/+$/u, "");
  return normalized.length <= 2048 ? normalized : undefined;
}

type Target = Pick<OtelConfig, "endpoint" | "langfuse">;

/** 地址相同也不能在 Collector 与 Langfuse 之间，或跨项目转用旧凭据。 */
export function sameOtelTarget(a: Target, b: Target): boolean {
  const endpoint = normalizeOtelEndpoint(a.endpoint, a.langfuse);
  return (
    !!endpoint &&
    endpoint === normalizeOtelEndpoint(b.endpoint, b.langfuse) &&
    // 与项目 ID 的保存规则一致，避免表单误报需要重新输入密钥。
    a.langfuse?.projectId.trim() === b.langfuse?.projectId.trim()
  );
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
    langfuse: langfuseTargetSchema.optional(),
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
      .optional(),
    includeModel: z.boolean().default(false),
  })
  .transform((config, ctx): OtelConfig => {
    const endpoint = normalizeOtelEndpoint(config.endpoint, config.langfuse);
    const signals: OtelConfig["signals"] =
      config.signals ?? (config.langfuse ? ["traces"] : ["traces", "metrics"]);
    if (!endpoint && (config.enabled || config.endpoint || config.langfuse)) {
      ctx.addIssue({ code: "custom", path: ["endpoint"], message: "Invalid endpoint" });
      return z.NEVER;
    }
    if (config.langfuse && (signals.length !== 1 || signals[0] !== "traces")) {
      ctx.addIssue({ code: "custom", path: ["signals"], message: "Langfuse accepts traces only" });
      return z.NEVER;
    }
    return { ...config, signals, endpoint: endpoint ?? "" };
  });

export const otelEditSchema = z
  .strictObject({
    config: otelConfigSchema,
    revision: z.string().min(1),
    token: otelTokenSchema.nullable().optional(),
  })
  .refine((edit) => !edit.token || !!edit.config.endpoint);
