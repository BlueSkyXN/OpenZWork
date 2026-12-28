/** 本机桌面私有端口。普通服务 RPC 不暴露签发方入口、地址或租约。 */
export interface BindingInput {
  botId?: string;
  allowedWorkspaces?: string[];
  ttlMs?: number;
  requestId?: string;
}
export interface BindingResult {
  code: string;
  expiresAt: number;
}
export interface BindingQuery {
  botId: string;
  allowedWorkspaces: string[];
  ttlMs: number;
  nonce: string;
  proof: string;
}
export interface BindingPort {
  postMessage(data: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  once(event: "close", listener: () => void): unknown;
  start(): void;
  close(): void;
}
export interface BindingHandlers {
  create(
    input: BindingInput,
    signal: AbortSignal,
    observe?: (check: () => Promise<boolean>) => void,
  ): Promise<BindingResult>;
  issue(
    query: BindingQuery,
    signal: AbortSignal,
  ): Promise<{ result: BindingResult; accept(): Promise<boolean>; revoke(): void }>;
}
export interface BindingOpen {
  type: "bot-bind-open";
  requestId: string;
  pid: number;
}
