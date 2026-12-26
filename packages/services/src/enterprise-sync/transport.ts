import {
  ENTERPRISE_URL_MAX_LENGTH,
  enterpriseReceiptSchema,
} from "@zcode/shared/enterprise-protocol";
import type { z } from "zod";

type Code =
  | "url"
  | "invalid"
  | "auth"
  | "http"
  | "network"
  | "timeout"
  | "size"
  | "credentials"
  | "storage"
  | "disconnected"
  | "stale"
  | "unsupported"
  | "skill"
  | "dependency"
  | "source-changed"
  | "partial";

export class EnterpriseError extends Error {
  constructor(code: Code) {
    super("enterprise." + code);
  }
}

export function safeError(error: unknown, fallback: Code = "storage"): EnterpriseError {
  return error instanceof EnterpriseError ? error : new EnterpriseError(fallback);
}

function normalizedAddress(value: string, base?: string): string {
  const target = URL.parse(value, base);
  // 妙搭试点与稳定渠道共用入口路径。只接受这两种完整查询串，禁止夹带凭据或重复渠道。
  const query = value.indexOf("?");
  if (
    !target ||
    /[\s\\#]/u.test(value) ||
    value.startsWith("//") ||
    target.username ||
    target.password ||
    (!base && query !== -1 && !/^\?channel=(?:pilot|stable)$/u.test(value.slice(query))) ||
    (target.protocol !== "https:" &&
      !(
        target.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
        (!base || target.origin === new URL(base).origin)
      ))
  )
    throw new EnterpriseError("url");
  return target.href;
}

export function address(value: string, base?: string): string {
  if (value.length > ENTERPRISE_URL_MAX_LENGTH) throw new EnterpriseError("url");
  const href = normalizedAddress(value, base);
  // 相对路径拼接和非 ASCII 编码都可能使原本合规的链接超出快照读取上限。
  if (href.length > ENTERPRISE_URL_MAX_LENGTH) throw new EnterpriseError("url");
  return href;
}

// 旧版本落盘的是 URL.href。只识别已规范化的绝对地址，保留协议、来源与渠道检查。
export function oversizedStoredAddress(value: string, base?: string): boolean {
  const href = normalizedAddress(value, base);
  if (value.length <= ENTERPRISE_URL_MAX_LENGTH && href.length <= ENTERPRISE_URL_MAX_LENGTH)
    return false;
  if (value !== href) throw new EnterpriseError("url");
  return true;
}

export function sameOriginEndpoint(value: string | undefined, base: string): string | undefined {
  if (!value) return;
  const parsed = URL.parse(value, base);
  if (parsed?.origin !== new URL(base).origin) return;
  return address(value, base);
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new EnterpriseError("invalid");
  return result.data;
}

const MAX_JSON = 8 * 1024 ** 2;
const MAX_ARCHIVE = 32 * 1024 ** 2;

export function createTransport(
  fetch: typeof globalThis.fetch,
  source: string,
  token: string | undefined,
  signal: AbortSignal,
) {
  const origin = new URL(source).origin;
  async function request(url: string, limit: number, body?: unknown) {
    const timeout = AbortSignal.timeout(limit === MAX_ARCHIVE ? 60_000 : 20_000);
    const headers = new Headers();
    if (token && new URL(url).origin === origin) headers.set("authorization", "Bearer " + token);
    if (body !== undefined) {
      if (new URL(url).origin !== origin) throw new EnterpriseError("url");
      headers.set("content-type", "application/json");
    }
    try {
      signal.throwIfAborted();
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, timeout]),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (
        response.status !== 200 ||
        !response.body ||
        Number(response.headers.get("content-length")) > limit
      ) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) throw new EnterpriseError("auth");
        throw new EnterpriseError(response.status === 200 ? "size" : "http");
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) {
            await reader.cancel().catch(() => {});
            throw new EnterpriseError("size");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      signal.throwIfAborted();
      return Buffer.concat(chunks, size);
    } catch (error) {
      throw safeError(error, signal.aborted ? "stale" : timeout.aborted ? "timeout" : "network");
    }
  }

  async function json(url: string, body?: unknown): Promise<unknown> {
    const bytes = await request(url, MAX_JSON, body);
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new EnterpriseError("invalid");
    }
  }
  return {
    json,
    download: (url: string) => request(url, MAX_ARCHIVE),
    post: async (url: string, body: unknown) =>
      parse(enterpriseReceiptSchema, await json(url, body)),
  };
}
export type Transport = ReturnType<typeof createTransport>;
