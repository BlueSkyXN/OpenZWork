import { withoutNetworkCapture } from "@zcode/shared/node";
import { otelDeliveryEndpoint } from "./index.js";
import type { OtelConfig, OtelResult, OtelSignal } from "./contract.js";

const MAX_RESPONSE_BYTES = 64 * 1024;
const REJECTED = {
  traces: "rejectedSpans",
  metrics: "rejectedDataPoints",
  logs: "rejectedLogRecords",
};
export type Delivery = OtelResult & { retryAfterMs?: number };

async function acceptance(
  response: Response,
  signal: OtelSignal,
  direct: boolean,
): Promise<OtelResult["result"]> {
  // 有些反向代理会用 200 和 HTML 登录页应答。只接受 OTLP JSON，且不保留返回的错误原文。
  if (
    !response.body ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel();
    return "invalidResponse";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return "invalidResponse";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Langfuse v4 非空批次可能返回摄取任务。仅在直连时识别这一回执，不能把任意 200 JSON 当作成功。
    if (
      direct &&
      data?.name === "otel-ingestion-job" &&
      data.data?.name === data.name &&
      typeof data.id === "string" &&
      data.id.length > 0 &&
      !("error" in data) &&
      !("partialSuccess" in data)
    )
      return "ok";
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      Object.keys(data).some((key) => key !== "partialSuccess")
    )
      return "invalidResponse";
    if (!("partialSuccess" in data)) return "ok";
    const detail = data.partialSuccess;
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) return "invalidResponse";
    const rejected = Number(detail[REJECTED[signal]] ?? 0);
    if (!Number.isSafeInteger(rejected) || rejected < 0) return "invalidResponse";
    return rejected > 0 || detail.errorMessage ? "partial" : "ok";
  } catch {
    return "invalidResponse";
  }
}

export async function postOtlp(input: {
  fetch: typeof globalThis.fetch;
  config: Pick<OtelConfig, "endpoint" | "langfuse" | "allowInsecureHttp">;
  signal: OtelSignal;
  token?: string;
  body: string;
  abort?: AbortSignal;
}): Promise<Delivery> {
  const {
    config: { langfuse },
    signal,
    token,
    body,
  } = input;
  const endpoint = otelDeliveryEndpoint(input.config);
  if (!endpoint || (langfuse && (!token || signal !== "traces"))) throw new Error("otel.invalid");
  const path = langfuse ? "/api/public/otel/v1/traces" : "/v1/" + signal;
  const timeout = AbortSignal.timeout(3000);
  const abort = input.abort ? AbortSignal.any([timeout, input.abort]) : timeout;
  try {
    const response = await withoutNetworkCapture(() =>
      input.fetch(endpoint + path, {
        method: "POST",
        redirect: "manual",
        credentials: "omit",
        signal: abort,
        headers: {
          "content-type": "application/json",
          ...(langfuse
            ? {
                // 单项目密钥可能忽略冲突的项目头。把项目 ID 用作 Basic 用户名，服务端才会核对绑定关系。
                authorization:
                  "Basic " + Buffer.from(langfuse.projectId + ":" + token).toString("base64"),
                "langfuse-project-id": langfuse.projectId,
                "x-langfuse-ingestion-version": "4",
              }
            : token
              ? { authorization: "Bearer " + token }
              : {}),
        },
        body,
      }),
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      const retry = response.headers.get("retry-after");
      const delay =
        retry && (/^\d+$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now());
      return {
        signal,
        result: "http",
        status: response.status,
        ...(typeof delay === "number" && delay > 0 ? { retryAfterMs: delay } : {}),
      };
    }
    return { signal, result: await acceptance(response, signal, !!langfuse) };
  } catch (error) {
    return {
      signal,
      result:
        timeout.aborted || (error instanceof Error && error.name === "TimeoutError")
          ? "timeout"
          : "network",
    };
  }
}
