export const OTEL_SIGNALS = ["traces", "metrics", "logs"] as const;
export type OtelSignal = (typeof OTEL_SIGNALS)[number];

export interface OtelConfig {
  enabled: boolean;
  endpoint: string;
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
  /** 缺省只在原地址沿用令牌，null 显式解除。 */
  token?: string | null;
}

export interface OtelResult {
  signal: OtelSignal;
  result: "ok" | "partial" | "http" | "network" | "timeout" | "invalidResponse";
  status?: number;
}
