import { dirname } from "node:path";
import {
  createSharedZCodeCredentialStore,
  resolveSharedZCodeCredentialsPath,
} from "@zcode/adapters/auth";
import { createNetworkProxyFetch } from "@zcode/adapters/http";
import { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE_ENV } from "@zcode/provider-node";
import type { OtelObserver, OtelOptions } from "./contract.js";
import { createEventObserver } from "./events.js";
import { createQueue } from "./queue.js";

export function createOtelObserver(options: OtelOptions): OtelObserver {
  const queue = createQueue(options);
  const observe = createEventObserver(queue.select, queue.enqueue);
  let closed = false;
  return {
    onSessionEvent(event) {
      if (closed) return;
      try {
        observe(event);
      } catch {
        options.warn("invalid_event");
      }
    },
    close(remainingMs) {
      closed = true;
      return queue.close(remainingMs);
    },
  };
}

/** 正式 CLI 入口在加载项目 .env 之前已装配个人模型。模型文件可以单独重定向，不能信任它旁边的配置。 */
export function createProcessOtelObserver(
  load: OtelOptions["loadCredential"] | undefined,
  warn: OtelOptions["warn"],
): OtelObserver | undefined {
  if (!process.env[ZCODE_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim()) return undefined;
  // 和 Host 一样跟随执行设备的凭据库，隔离同机 Server。这里不能用合并过项目 .env 的会话环境。
  try {
    const filePath = resolveSharedZCodeCredentialsPath({ env: process.env });
    let store: ReturnType<typeof createSharedZCodeCredentialStore> | undefined;
    return createOtelObserver({
      root: dirname(filePath),
      fetch: createNetworkProxyFetch({ env: process.env }),
      loadCredential:
        load ?? ((key) => (store ??= createSharedZCodeCredentialStore({ filePath })).load(key)),
      warn,
    });
  } catch {
    warn("configuration");
    return undefined;
  }
}
