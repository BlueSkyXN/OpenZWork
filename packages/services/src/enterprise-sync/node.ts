import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ZCODE_VERSION } from "@zcode/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import {
  enterpriseCurrentPath,
  enterpriseProviderCredentialKey,
} from "@zcode/shared/enterprise-node";
import {
  enterpriseContributionSchema,
  enterpriseReportSchema,
} from "@zcode/shared/enterprise-protocol";
import type { IBroadcastService } from "#src/broadcast/broadcast.js";
import type { LocalCredentialService } from "#src/credential/credentialService.js";
import type { IEnterpriseSyncService } from "./contract.js";
import {
  loadSnapshot,
  prepareSkills,
  publicState,
  readSnapshot,
  reportResults,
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
  async function connected() {
    const state = await read();
    if (!state) throw new EnterpriseError("disconnected");
    return state;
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
  async function retire(old: Snapshot | undefined, next?: Snapshot) {
    if (!old) return;
    const keep = new Set(providerKeys(next));
    const changes: Record<string, null> = {};
    for (const key of providerKeys(old)) if (!keep.has(key)) changes[key] = null;
    if (old.hasToken && old.connectionId !== next?.connectionId) changes[tokenKey(old)] = null;
    await updateCredentials(changes);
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

  async function schedule() {
    if (options.automatic === false) return;
    const epoch = ++scheduleEpoch;
    clearTimeout(timer);
    if (closed) return;
    const state = await read();
    if (!state || closed || epoch !== scheduleEpoch) return;
    const due = Date.parse(state.lastAttemptAt) + state.syncInterval * 1000;
    timer = setTimeout(
      () => {
        if (closed || epoch !== scheduleEpoch) return;
        void rpc((signal) => refresh(signal, true)).catch(() => {
          if (closed || epoch !== scheduleEpoch) return;
          timer = setTimeout(() => {
            void schedule().catch(() => {});
          }, 60_000);
          timer.unref();
        });
      },
      Math.max(0, Math.min(state.syncInterval * 1000, due - Date.now())),
    );
    timer.unref();
  }

  async function published(changed: boolean) {
    if (closed) return;
    await schedule();
    await broadcast?.send({ channel, payload: instanceId }).catch(() => {});
    if (changed) await options.onApplied().catch(() => {});
  }
  const listener = broadcast?.onMessage((message) => {
    if (message.channel !== channel || message.payload === instanceId || closed) return;
    // 广播只负责唤醒其他窗口，调度和资源均重读本机已发布的文件。
    void schedule().catch(() => {});
    void options.onApplied().catch(() => {});
  });

  async function report(
    snapshot: Snapshot,
    transport: Transport,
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
      const message = parse(enterpriseReportSchema, {
        schemaVersion: 1,
        reportId: randomUUID(),
        deviceId: state.connectionId,
        clientVersion: ZCODE_VERSION,
        revision: state.revision,
        at: new Date().toISOString(),
        results: reportResults(state, previous),
      });
      await transport.post(endpoint, message);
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
      if (latest.generation !== previous.generation) throw new EnterpriseError("stale");
      check(signal);
      // 回报开关可在目录下载期间修改，由发布锁内最后一次读取的值决定。
      next.reportEnabled = latest.reportEnabled;
      if (!latest.reportEnabled) next.reportError = undefined;
      await write(next);
    });
    await published(!next.lastError || next.lastError === "enterprise.partial");
    await retire(previous, next);
  }

  async function refresh(signal: AbortSignal, scheduled = false) {
    const observed = await connected();
    return withFileLock(
      join(dirname(path), "sync-" + observed.connectionId),
      async () => {
        const current = await connected();
        check(signal);
        if (
          current.generation !== observed.generation ||
          (scheduled &&
            Date.now() < Date.parse(current.lastAttemptAt) + current.syncInterval * 1000)
        ) {
          await schedule();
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
          return publicState(await read());
        }
        await publish(current, next, signal);
        await report(next, transport, signal, current);
        return publicState(await read());
      },
      { lockMaxWaitMs: 120_000 },
    );
  }

  const service: IEnterpriseSyncService = {
    getState: () => rpc(async () => publicState(await read())),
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
        await published(true);
        await retire(previous, next);
        await report(next, transport, signal);
        return publicState(await read());
      }),
    disconnect: () =>
      rpc(async () => {
        const signal = replaceController();
        const old = await withFileLock(path, async () => {
          check(signal);
          const state = await read();
          await atomicWritePrivateTextFile(intent, randomUUID());
          await rm(path, { force: true });
          return state;
        });
        await published(true);
        await retire(old);
        return publicState(await read());
      }),
    setReporting: (enabled) =>
      rpc(async (signal) => {
        if (typeof enabled !== "boolean") throw new EnterpriseError("invalid");
        const state = await withFileLock(path, async () => {
          const current = await connected();
          check(signal);
          current.reportEnabled = enabled;
          current.reportError = undefined;
          await write(current);
          return current;
        });
        return publicState(state);
      }),
    install: (kind, id) =>
      rpc(async (signal) => {
        if (kind !== "skills" || typeof id !== "string") throw new EnterpriseError("unsupported");
        const current = await connected();
        const catalog = current.resources.skills;
        if (!catalog?.items.some((item) => item.id === id && item.enabled !== false))
          throw new EnterpriseError("unsupported");
        if (current.installedSkills.includes(id)) return publicState(current);
        const transport = await transportFor(current, signal);
        const next = {
          ...current,
          generation: randomUUID(),
          installedSkills: [...current.installedSkills, id],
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
          expected?.source !== current.url ||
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
        return publicState(await read());
      }),
    setTextResourceEnabled: (kind, id, enabled, expected) =>
      rpc(async (signal) => {
        if ((kind !== "agents" && kind !== "commands") || typeof enabled !== "boolean")
          throw new EnterpriseError("unsupported");
        const current = await connected();
        const item = current.resources[kind]?.items.find((entry) => entry.id === id);
        if (!item || expected?.source !== current.url || !sameText(item, expected))
          throw new EnterpriseError("stale");
        const field = kind === "agents" ? "enabledAgentIds" : "enabledCommandIds";
        const active = current[field];
        if (active.includes(id) === enabled) return publicState(current);
        await publish(
          current,
          {
            ...current,
            generation: randomUUID(),
            [field]: enabled ? [...active, id] : active.filter((key) => key !== id),
          },
          signal,
        );
        return publicState(await read());
      }),
    contribute: (input) =>
      rpc(async (signal) => {
        const body = parse(enterpriseContributionSchema, input);
        const state = await connected();
        const endpoint = sameOriginEndpoint(state.contribute, state.url);
        if (!endpoint) throw new EnterpriseError("unsupported");
        const transport = await transportFor(state, signal);
        if ((await connected()).generation !== state.generation) throw new EnterpriseError("stale");
        return transport.post(endpoint, body);
      }),
  };

  return {
    service,
    ready: schedule().catch(() => {}),
    dispose() {
      closed = true;
      clearTimeout(timer);
      listener?.dispose();
      controller.abort();
    },
  };
}
