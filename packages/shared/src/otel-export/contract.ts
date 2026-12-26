export const OTEL_SIGNALS = ["traces", "metrics", "logs"] as const;
export type OtelSignal = (typeof OTEL_SIGNALS)[number];

export interface OtelConfig {
  enabled: boolean;
  endpoint: string;
  /** 仅在用户明确同意当前非回环 HTTP 目标时保存。缺省时仅允许 HTTPS 和本机回环 HTTP。 */
  allowInsecureHttp?: boolean;
  /** 未设置时为通用 Collector。直连只接受 traces，密钥另存于本机凭据库。 */
  langfuse?: { projectId: string };
  serviceName: string;
  signals: OtelSignal[];
  includeModel: boolean;
}

export interface OtelState {
  config: OtelConfig;
  hasToken: boolean;
  /** 只用于跨窗口比较，既不是密钥也不是授权凭证。 */
  revision: string;
}

export interface OtelEdit {
  config: OtelConfig;
  revision: string;
  /** 缺省只在原模式、地址和项目下沿用令牌，null 显式解除。 */
  token?: string | null;
}

export interface OtelResult {
  signal: OtelSignal;
  result: "ok" | "partial" | "http" | "network" | "timeout" | "invalidResponse";
  status?: number;
}
