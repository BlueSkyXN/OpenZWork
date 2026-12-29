import { randomUUID } from "node:crypto";
import type {
  BindingHandlers,
  BindingInput,
  BindingOpen,
  BindingPort,
  BindingQuery,
  BindingResult,
} from "./contract.js";

// OW-P112：Main 只交付端口。两个端点都来自当前窗口表，不能由请求指定返回地址。
interface Child<P> {
  pid?: number;
  postMessage(message: unknown, ports?: P[]): void;
}
const open = "bot-bind-open";
const incoming = "bot-bind-issue";
const reply = "bot-bind-port";
const timeoutMs = 8000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function routeBotBinding<P extends { close(): void }>(
  message: unknown,
  sender: Child<P>,
  windows: ReadonlyMap<number, Child<P>>,
  openChannel: () => { port1: P; port2: P },
): boolean {
  if (!record(message) || message.type !== open) return false;
  const { requestId, pid } = message;
  const active = [...windows.values()];
  if (!active.includes(sender) || typeof requestId !== "string" || !Number.isSafeInteger(pid))
    return true;
  const owner = active.find((child) => child.pid === pid);
  let ports: ReturnType<typeof openChannel> | undefined;
  try {
    if (owner && owner !== sender) {
      ports = openChannel();
      owner.postMessage({ type: incoming }, [ports.port1]);
      sender.postMessage({ type: reply, requestId }, [ports.port2]);
      return true;
    }
  } catch {
    ports?.port1.close();
    ports?.port2.close();
  }
  try {
    sender.postMessage({ type: reply, requestId });
  } catch {
    /* 申请窗口已关闭 */
  }
  return true;
}

function isQuery(value: unknown): value is BindingQuery {
  return (
    record(value) &&
    typeof value.botId === "string" &&
    !!value.botId &&
    Array.isArray(value.allowedWorkspaces) &&
    value.allowedWorkspaces.every((w) => typeof w === "string") &&
    typeof value.ttlMs === "number" &&
    Number.isFinite(value.ttlMs) &&
    value.ttlMs > 0 &&
    typeof value.nonce === "string" &&
    typeof value.proof === "string"
  );
}

export function bindingUnavailable() {
  return new Error("bot-binding-unavailable");
}

/** 计时包含定位、等待端口、签发和回执，关闭窗口不能遗留等待任务。 */
function bounded<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const combined = AbortSignal.any([signal, abort.signal]);
  return new Promise<T>((resolve, reject) => {
    if (combined.aborted) return reject(bindingUnavailable());
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const fail = () => {
      clearTimeout(timer);
      reject(bindingUnavailable());
    };
    combined.addEventListener("abort", fail, { once: true });
    void work(combined)
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        combined.removeEventListener("abort", fail);
      });
  });
}

export function createBotBindingBridge(post: (request: BindingOpen) => void) {
  const waiting = new Map<string, (port?: BindingPort) => void>();
  let handlers: BindingHandlers | undefined;
  const lifetime = new AbortController();
  function serve(port: BindingPort) {
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    let issued: Awaited<ReturnType<BindingHandlers["issue"]>> | undefined;
    let started = false;
    let accepting = false;
    const stop = () => controller.abort();
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        issued?.revoke();
        port.close();
      },
      { once: true },
    );
    port.once("close", stop);
    port.on("message", ({ data }) => {
      if (signal.aborted) return;
      if (started) {
        if (data !== "accept" || !issued || accepting) return stop();
        accepting = true;
        void issued
          .accept()
          .then((accepted) => {
            if (!accepted || signal.aborted) return;
            port.postMessage("accepted");
            issued = undefined;
          })
          .catch(stop)
          .finally(stop);
        return;
      }
      if (!handlers || !isQuery(data)) return stop();
      started = true;
      void handlers
        .issue(data, signal)
        .then((grant) => {
          if (signal.aborted) return grant.revoke();
          issued = grant;
          port.postMessage(grant.result);
        })
        .catch(stop);
    });
    port.start();
  }

  return {
    mount(next: BindingHandlers) {
      handlers = next;
      return () => {
        handlers = undefined;
        lifetime.abort();
      };
    },
    // 只装配在本窗口的 desktop-continuous/local attachment。取消请求按 attachment 隔离。
    attach<T extends object>(service: T & { getStatus?(): Promise<object> }) {
      const requests = new Map<string, AbortController>();
      // OW-P112：同一配置可能被停用后恢复。只在本连接记录申请的核验方式，不保留码或向页面发送授权标记。
      const checks = new Map<string, { expiresAt: number; check(): Promise<boolean> }>();
      const closed = new AbortController();
      return {
        service: {
          ...service,
          async getStatus(requestId?: string) {
            const status = await service.getStatus?.();
            if (!requestId) return { ...status, bindingWatch: true };
            const entry = checks.get(requestId);
            const current = !!entry && entry.expiresAt > Date.now() && (await entry.check());
            if (!current && entry === checks.get(requestId)) checks.delete(requestId);
            return {
              ...status,
              bindingWatch: true,
              bindingCurrent: current && !closed.signal.aborted,
            };
          },
          async createBindCode(input: BindingInput) {
            const id = input.requestId ?? randomUUID();
            const owner = handlers;
            if (!owner || closed.signal.aborted || requests.has(id)) throw bindingUnavailable();
            const controller = new AbortController();
            requests.set(id, controller);
            try {
              const signal = AbortSignal.any([lifetime.signal, closed.signal, controller.signal]);
              return await bounded(signal, async (s) => {
                let check: (() => Promise<boolean>) | undefined;
                const result = await owner.create(input, s, (verify) => {
                  check = verify;
                });
                if (check && !(await check())) throw bindingUnavailable();
                const now = Date.now();
                if (s.aborted || result.expiresAt <= now) throw bindingUnavailable();
                for (const [key, entry] of checks) if (entry.expiresAt <= now) checks.delete(key);
                if (check && input.requestId)
                  checks.set(id, { expiresAt: result.expiresAt, check });
                return result;
              });
            } finally {
              requests.delete(id);
            }
          },
          async cancelBindCodeRequest(id: string) {
            requests.get(id)?.abort();
          },
        },
        dispose() {
          closed.abort();
          checks.clear();
        },
      };
    },
    receive(message: unknown, port?: BindingPort) {
      if (!record(message)) return false;
      if (message.type === incoming) {
        if (port && handlers && !lifetime.signal.aborted) serve(port);
        else port?.close();
        return true;
      }
      if (message.type !== reply) return false;
      const deliver = typeof message.requestId === "string" && waiting.get(message.requestId);
      if (deliver) deliver(port);
      else port?.close();
      return true;
    },
    request(
      pid: number,
      query: BindingQuery,
      signal: AbortSignal,
      verify: () => Promise<boolean>,
    ): Promise<BindingResult> {
      return new Promise((resolve, reject) => {
        const requestId = randomUUID();
        let port: BindingPort | undefined;
        let finished = false;
        let verifying = false;
        let offered: BindingResult | undefined;
        const finish = (result?: BindingResult) => {
          if (finished) return;
          finished = true;
          waiting.delete(requestId);
          signal.removeEventListener("abort", fail);
          port?.close();
          if (result) resolve(result);
          else reject(bindingUnavailable());
        };
        const fail = () => finish();
        if (signal.aborted) return fail();
        signal.addEventListener("abort", fail, { once: true });
        waiting.set(requestId, (channel) => {
          waiting.delete(requestId);
          if (!channel) return fail();
          port = channel;
          channel.once("close", fail);
          channel.on("message", ({ data }) => {
            if (finished) return;
            if (data === "accepted" && offered && offered.expiresAt > Date.now())
              return finish(offered);
            if (
              verifying ||
              !record(data) ||
              typeof data.code !== "string" ||
              !data.code ||
              typeof data.expiresAt !== "number" ||
              !(data.expiresAt > Date.now())
            )
              return fail();
            verifying = true;
            const result = { code: data.code, expiresAt: data.expiresAt };
            void verify()
              .then((ok) => {
                if (!ok || finished || signal.aborted || result.expiresAt <= Date.now())
                  return fail();
                offered = result;
                channel.postMessage("accept");
              })
              .catch(fail);
          });
          try {
            channel.start();
            channel.postMessage(query);
          } catch {
            fail();
          }
        });
        try {
          post({ type: open, requestId, pid });
        } catch {
          fail();
        }
      });
    },
  };
}

export type BotBindingBridge = ReturnType<typeof createBotBindingBridge>;
export type { BindingQuery, BindingInput } from "./contract.js";
