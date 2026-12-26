import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { watchSnapshot } from "./watch.js";
import { reportBatches } from "./report.js";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import {
  enterpriseCurrentPath,
  isEnterpriseSkillInstalled,
  enterpriseProviderCredentialKey,
} from "@zcode/shared/enterprise-node";
import { enterpriseContributionSchema } from "@zcode/shared/enterprise-protocol";
import type { IBroadcastService } from "#src/broadcast/broadcast.js";
import type { LocalCredentialService } from "#src/credential/credentialService.js";
import type { IEnterpriseSyncService } from "./contract.js";
import {
  loadSnapshot,
  prepareSkills,
  publicState,
  readSnapshot,
  sameText,
  type PrepareSkill,
  type Snapshot,
} from "./snapshot.js";
import {
  address,
  createTransport,
  EnterpriseError,
  parse,
  safeError,
  sameOriginEndpoint,
  type Transport,
} from "./transport.js";

const connectInput = z.strictObject({
  url: z.string().trim().min(1),
  token: z
    .string()
    .trim()
    .max(8192)
    .regex(/^[\x21-\x7e]*$/u)
    .optional(),
  reportEnabled: z.boolean().optional(),
});
const channel = "state:enterprise-resources";

interface EnterpriseOptions {
  root: string;
  automatic?: boolean;
  credentials: Pick<LocalCredentialService, "loadMany" | "updateMany">;
  fetch: typeof globalThis.fetch;
  prepareSkill: PrepareSkill;
  onApplied: () => Promise<void>;
  broadcast?: Pick<IBroadcastService, "send" | "onMessage">;
}

function tokenKey(snapshot: Snapshot) {
  return "openzwork:host-private:enterprise:connection:" + snapshot.connectionId;
}

function providerKeys(snapshot?: Snapshot) {
  return (snapshot?.resources.providers?.items ?? [])
    .filter((provider) => provider.enabled !== false && provider.credentialMode !== "none")
    .map((provider) => enterpriseProviderCredentialKey(snapshot!, provider));
}

export function createEnterpriseSyncService(options: EnterpriseOptions) {
  const { root, credentials, fetch, prepareSkill, broadcast } = options;
  const path = enterpriseCurrentPath(root);
  const intent = join(dirname(path), "connection-intent");
  const read = () => readSnapshot(path);
  const write = (state: Snapshot) => atomicWritePrivateTextFile(path, JSON.stringify(state));
  const instanceId = randomUUID();
  let closed = false;
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduleEpoch = 0;

  function check(signal: AbortSignal) {
    if (closed || signal.aborted) throw new EnterpriseError("stale");
  }
  async function rpc<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      check(controller.signal);
      return await fn(controller.signal);
    } catch (error) {
      throw safeError(error);
    }
  }
  async function connected(mode: "active" | "disconnect" = "active") {
    const state = await read();
    if (!state) throw new EnterpriseError("disconnected");
    if (state.recoveryOnly && mode !== "disconnect") throw new EnterpriseError("url");
    return state;
  }
  async function updateConnection(
    mode: "active" | "disconnect",
    expectedConnectionId: string,
    signal: AbortSignal,
    change: (state: Snapshot) => Promise<void>,
  ) {
    async function bound() {
      const current = await connected(mode);
      check(signal);
      if (current.connectionId !== expectedConnectionId) throw new EnterpriseError("stale");
      return current;
    }
    // withFileLock 会创建父目录。先拒绝未连接请求，再在写入锁内防止另一窗口换源。
    await bound();
    return withFileLock(path, async () => {
      const current = await bound();
      await change(current);
      return current;
    });
  }

  function replaceController() {
    controller.abort();
    controller = new AbortController();
    return controller.signal;
  }

  async function updateCredentials(changes: Record<string, string | null>) {
    if (!Object.keys(changes).length) return;
    try {
      if (!(await credentials.updateMany(changes))) throw new EnterpriseError("credentials");
    } catch {
      throw new EnterpriseError("credentials");
    }
  }
  // 只重试本 Host 在成功发布后生成的清理请求，不能从外部快照接受待删除的凭据键。
  const retired = new Set<string>();
  async function retire(old: Snapshot | undefined, next?: Snapshot) {
    const keep = new Set(providerKeys(next));
    for (const key of providerKeys(old)) if (!keep.has(key)) retired.add(key);
    if (old?.hasToken && old.connectionId !== next?.connectionId) retired.add(tokenKey(old));
    const pending = [...retired];
    await updateCredentials(Object.fromEntries(pending.map((key) => [key, null])));
    for (const key of pending) retired.delete(key);
  }
  async function transportFor(snapshot: Snapshot, signal: AbortSignal) {
    let token: string | undefined;
    if (snapshot.hasToken) {
      try {
        const key = tokenKey(snapshot);
        const secret = (await credentials.loadMany([key]))[key];
        const value = JSON.parse(secret ?? "null");
        if (value?.url !== snapshot.url || typeof value?.token !== "string" || !value.token)
          throw new EnterpriseError("credentials");
        token = value.token;
      } catch {
        throw new EnterpriseError("credentials");
      }
    }
    check(signal);
    return createTransport(fetch, snapshot.url, token, signal);
  }

  function schedule(state?: Snapshot) {
    const epoch = ++scheduleEpoch;
    clearTimeout(timer);
    if (!state || state.recoveryOnly || closed) return;
    const due = Date.parse(state.lastAttemptAt) + state.syncInterval * 1000;
    timer = setTimeout(
      () => {
        if (closed || epoch !== scheduleEpoch) return;
        void rpc((signal) => refresh(signal, true)).catch(() => {
          if (closed || epoch !== scheduleEpoch) return;
          timer = setTimeout(() => {
            void reconcile("broadcast").catch(() => {});
          }, 60_000);
          timer.unref();
        });
      },
      Math.max(0, Math.min(state.syncInterval * 1000, due - Date.now())),
    );
    timer.unref();
  }

  let seenGeneration: string | undefined;
  let seenStatus: string | undefined;
  let queued = Promise.resolve();
  function reconcile(source: "startup" | "local" | "file" | "broadcast") {
    if (closed || options.automatic === false) return Promise.resolve();
    const task = queued.then(async () => {
      if (closed) return;
      const state = await read();
      if (closed) return;
      schedule(state);
      const status = JSON.stringify([state?.generation, state?.reportEnabled, state?.reportError]);
      if (status === seenStatus) return;
      const changed = seenGeneration !== state?.generation;
      seenGeneration = state?.generation;
      seenStatus = status;
      if (source === "startup") return;
      // 广播和目录监听可能先后送达。只按已读快照去重，忽略通知携带的业务数据。
      if (source !== "broadcast")
        await broadcast?.send({ channel, payload: instanceId }).catch(() => {});
      if (changed) await options.onApplied().catch(() => {});
    });
    queued = task.catch(() => {});
    return task;
  }
  const listener = broadcast?.onMessage((message) => {
    if (message.channel === channel && message.payload !== instanceId)
      void reconcile("broadcast").catch(() => {});
  });
  const unwatch =
    broadcast && options.automatic !== false
      ? watchSnapshot(path, () => {
          void reconcile("file").catch(() => {});
        })
      : undefined;

  async function report(
    snapshot: Snapshot,
    transport: Transport | undefined,
    signal: AbortSignal,
    previous?: Snapshot,
  ) {
    if (!snapshot.reportEnabled || !snapshot.report) return;
    const state = await read();
    if (!state?.reportEnabled || state.generation !== snapshot.generation) return;
    const endpoint = sameOriginEndpoint(state.report, state.url);
    if (!endpoint) return;
    check(signal);
    let error: string | undefined;
    try {
      const client = transport ?? (await transportFor(state, signal));
      for (const message of reportBatches(state, previous)) {
        const latest = await read();
        if (!latest?.reportEnabled || latest.generation !== state.generation) return;
        await client.post(endpoint, message);
      }
    } catch (reason) {
      error = safeError(reason).message;
    }
    if (error === state.reportError || signal.aborted || closed) return;
    await withFileLock(path, async () => {
      const latest = await read();
      if (latest?.generation === snapshot.generation && latest.reportEnabled) {
        check(signal);
        await write({ ...latest, reportError: error });
      }
    });
  }

  async function publish(previous: Snapshot, next: Snapshot, signal: AbortSignal) {
    await withFileLock(path, async () => {
      const latest = await connected();
      if (
        latest.connectionId !== previous.connectionId ||
        latest.generation !== previous.generation
      )
        throw new EnterpriseError("stale");
      check(signal);
      // 回报开关可在目录下载期间修改，由发布锁内最后一次读取的值决定。
      next.reportEnabled = latest.reportEnabled;
      if (!latest.reportEnabled) next.reportError = undefined;
      await write(next);
    });
    await reconcile("local");
    await retire(previous, next);
  }

  async function refresh(signal: AbortSignal, scheduled = false) {
    const observed = await connected();
    async function bound() {
      const state = await connected();
      check(signal);
      if (state.connectionId !== observed.connectionId) throw new EnterpriseError("stale");
      return state;
    }
    return withFileLock(
      join(dirname(path), "sync-" + observed.connectionId),
      async () => {
        const current = await bound();
        // 本地采用和安装也会改变 generation，只有完整同步发布后才能合并等待者的请求。
        if (
          (current.lastSuccessfulSync &&
            !current.lastError &&
            current.lastSuccessfulSync !== observed.lastSuccessfulSync) ||
          (scheduled &&
            Date.now() < Date.parse(current.lastAttemptAt) + current.syncInterval * 1000)
        ) {
          await reconcile("broadcast");
          return publicState(current);
        }
        let transport: Transport;
        let next: Snapshot;
        try {
          transport = await transportFor(current, signal);
          next = await loadSnapshot({
            root,
            transport,
            url: current.url,
            connectionId: current.connectionId,
            hasToken: current.hasToken,
            reportEnabled: current.reportEnabled,
            prepare: prepareSkill,
            previous: current,
          });
        } catch (error) {
          check(signal);
          next = {
            ...current,
            generation: randomUUID(),
            lastAttemptAt: new Date().toISOString(),
            lastError: safeError(error).message,
          };
          await publish(current, next, signal);
          return publicState(await bound());
        }
        await publish(current, next, signal);
        await report(next, transport, signal, current);
        return publicState(await bound());
      },
      { lockMaxWaitMs: 120_000 },
    );
  }

  const service: IEnterpriseSyncService = {
    getState: () =>
      rpc(async () => {
        const state = await read();
        // 原生目录监听可能合并首次建目录和写快照的通知，用户重开设置时按磁盘代次补齐。
        if (broadcast && state?.generation !== seenGeneration) await reconcile("file");
        return publicState(state);
      }),
    sync: () => rpc((signal) => refresh(signal)),
    connect: (input) =>
      rpc(async () => {
        const config = parse(connectInput, input);
        const url = address(config.url);
        const connectionId = randomUUID();
        const signal = replaceController();
        await withFileLock(path, async () => {
          check(signal);
          await atomicWritePrivateTextFile(intent, connectionId);
        });
        const transport = createTransport(fetch, url, config.token, signal);
        const next = await loadSnapshot({
          root,
          url,
          connectionId,
          transport,
          prepare: prepareSkill,
          hasToken: !!config.token,
          reportEnabled: config.reportEnabled === true,
        });
        const previous = await withFileLock(path, async () => {
          const old = await read();
          if ((await readFile(intent, "utf8")) !== connectionId) throw new EnterpriseError("stale");
          check(signal);
          if (config.token)
            await updateCredentials({
              [tokenKey(next)]: JSON.stringify({ url, token: config.token }),
            });
          try {
            check(signal);
            await write(next);
          } catch (error) {
            if (config.token) await updateCredentials({ [tokenKey(next)]: null });
            throw error;
          }
          return old;
        });
        await reconcile("local");
        await retire(previous, next);
        await report(next, transport, signal);
        return publicState(await read());
      }),
    disconnect: (expectedConnectionId) =>
      rpc(async (signal) => {
        const old = await updateConnection("disconnect", expectedConnectionId, signal, async () => {
          // 只有仍绑定当前连接的调用可以中止下载，过期窗口不得取消新连接的操作。
          replaceController();
          await atomicWritePrivateTextFile(intent, randomUUID());
          await rm(path, { force: true });
        });
        await reconcile("local");
        await retire(old);
        return publicState(await read());
      }),
    setReporting: (enabled, expectedConnectionId) =>
      rpc(async (signal) => {
        if (typeof enabled !== "boolean") throw new EnterpriseError("invalid");
        const state = await updateConnection(
          "active",
          expectedConnectionId,
          signal,
          async (current) => {
            current.reportEnabled = enabled;
            current.reportError = undefined;
            await write(current);
          },
        );
        await reconcile("local");
        return publicState(state);
      }),
    install: (kind, id, expectedGeneration) =>
      rpc(async (signal) => {
        if (kind !== "skills" || typeof id !== "string") throw new EnterpriseError("unsupported");
        const current = await connected();
        if (current.generation !== expectedGeneration) throw new EnterpriseError("stale");
        const catalog = current.resources.skills;
        const item = catalog?.items.find((entry) => entry.id === id && entry.enabled !== false);
        if (!catalog || !item) throw new EnterpriseError("unsupported");
        const active = current.installedSkills.includes(id);
        if (active && (await isEnterpriseSkillInstalled(root, item))) return publicState(current);
        const transport = await transportFor(current, signal);
        const next = {
          ...current,
          generation: randomUUID(),
          installedSkills: active ? current.installedSkills : [...current.installedSkills, id],
        };
        await prepareSkills(root, transport, prepareSkill, catalog, next.installedSkills, current);
        await publish(current, next, signal);
        await report(next, transport, signal, current);
        return publicState(await read());
      }),
    setMcpEnabled: (id, enabled, expected) =>
      rpc(async (signal) => {
        const current = await connected();
        const item = current.resources.mcp?.items.find((entry) => entry.id === id);
        if (
          typeof enabled !== "boolean" ||
          !item ||
          item.type === "stdio" ||
          item.enabled === false
        )
          throw new EnterpriseError("unsupported");
        if (
          // 重新接入同一地址会产生新连接，不能沿用旧窗口看到的授权目标。
          expected?.connectionId !== current.connectionId ||
          expected.source !== current.url ||
          expected.type !== item.type ||
          expected.url !== item.url
        )
          throw new EnterpriseError("stale");
        if (current.enabledMcpIds.includes(id) === enabled) return publicState(current);
        const next = {
          ...current,
          generation: randomUUID(),
          enabledMcpIds: enabled
            ? [...current.enabledMcpIds, id]
            : current.enabledMcpIds.filter((key) => key !== id),
        };
        await publish(current, next, signal);
        await report(next, undefined, signal, current);
        return publicState(await read());
      }),
    setTextResourceEnabled: (kind, id, enabled, expected) =>
      rpc(async (signal) => {
        if ((kind !== "agents" && kind !== "commands") || typeof enabled !== "boolean")
          throw new EnterpriseError("unsupported");
        const current = await connected();
        const item = current.resources[kind]?.items.find((entry) => entry.id === id);
        if (
          !item ||
          expected?.connectionId !== current.connectionId ||
          expected.source !== current.url ||
          !sameText(item, expected)
        )
          throw new EnterpriseError("stale");
        const field = kind === "agents" ? "enabledAgentIds" : "enabledCommandIds";
        const active = current[field];
        if (active.includes(id) === enabled) return publicState(current);
        const next = {
          ...current,
          generation: randomUUID(),
          [field]: enabled ? [...active, id] : active.filter((key) => key !== id),
        };
        await publish(current, next, signal);
        await report(next, undefined, signal, current);
        return publicState(await read());
      }),
    contribute: (input, expectedGeneration) =>
      rpc(async (signal) => {
        const body = parse(enterpriseContributionSchema, input);
        const state = await connected();
        if (state.generation !== expectedGeneration) throw new EnterpriseError("stale");
        const endpoint = sameOriginEndpoint(state.contribute, state.url);
        if (!endpoint) throw new EnterpriseError("unsupported");
        const transport = await transportFor(state, signal);
        if ((await connected()).generation !== state.generation) throw new EnterpriseError("stale");
        return transport.post(endpoint, body);
      }),
  };

  return {
    service,
    ready: reconcile("startup").catch(() => {}),
    dispose() {
      closed = true;
      clearTimeout(timer);
      listener?.dispose();
      unwatch?.();
      controller.abort();
    },
  };
}
