import type { SessionEvent } from "@zcode/contracts";

export interface OtelObserver {
  /** 同步摘取白名单字段，不能等待磁盘、网络或保留原事件。 */
  onSessionEvent(event: SessionEvent): void;
  /** 幂等关闭，只在退出时有限等待。 */
  close(remainingMs?: number): Promise<void>;
}

export interface OtelOptions {
  root: string;
  loadCredential: (key: string) => Promise<string | null>;
  warn: (reason: string) => void;
  fetch: typeof globalThis.fetch;
}
