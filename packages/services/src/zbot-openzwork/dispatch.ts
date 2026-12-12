import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isCredentialDecryptError, resolveWorkspaceKey, type ZbotDispatchJob } from "@zcode/shared";
import { SessionControlError } from "@zcode/session-control/contracts";
import { ZBOT_SIGNING_KEY_PREFIX } from "#src/credential/credential.js";
import type { LocalCredentialService } from "#src/credential/credentialService.js";
import type { AppControlBinding } from "#src/app-control/contract.js";
import type { ProjectTree } from "#src/project/contract.js";
import type {
  IZbotGrantService,
  ZbotGrantTarget,
  ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";
import type { SignedZbotGrant } from "#src/zbot-openzwork/grant-store.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";

interface Dependencies {
  storeIfPresent(): Promise<ZbotStore | undefined>;
  readTree(host: string): Promise<ProjectTree>;
  source(): string | undefined;
  enabled(): Promise<boolean>;
  credentials: Pick<LocalCredentialService, "loadMany" | "updateMany" | "saveIfAbsent">;
  now(): number;
}

const grantKey = (id: string) => ZBOT_SIGNING_KEY_PREFIX + id;
const mac = (key: string, fields: readonly unknown[]) =>
  createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex");
function signature(row: Omit<SignedZbotGrant, "signature">, key: string) {
  return mac(key, [
    "grant/1",
    row.id,
    row.assistantId,
    row.sourceHost,
    row.sourceKey,
    row.sourceSession,
    row.targetKind,
    row.targetId,
    row.expiresAt,
  ]);
}
function verify(row: SignedZbotGrant, key: string | null | undefined): boolean {
  return (
    !!key &&
    /^[0-9a-f]{64}$/.test(row.signature) &&
    timingSafeEqual(Buffer.from(row.signature, "hex"), Buffer.from(signature(row, key), "hex"))
  );
}
function sameSource(row: SignedZbotGrant, source: ZbotSessionRef) {
  return (
    row.sourceHost === source.sourceServerId &&
    row.sourceKey === resolveWorkspaceKey(source) &&
    row.sourceSession === source.sessionId
  );
}
function unavailable(): never {
  throw new SessionControlError("unavailable", "zbot.grant.changed");
}

/** 原生桌面管理授权，CLI 只能查询绑定到本次工具调用的许可。每份授权各用一把 Host 凭据，撤销时同步作废密钥。 */
export function createZbotDispatch(deps: Dependencies) {
  // 仅解密失败按失效密钥处理。正常路径仍批量读取，异常时拆批定位，整库错误继续上报。
  async function readGrantKeys(names: string[]): Promise<Record<string, string | null>> {
    try {
      return await deps.credentials.loadMany(names);
    } catch (error) {
      if (!isCredentialDecryptError(error)) throw error;
      if (names.length === 1) return { [names[0]!]: null };
      const middle = Math.ceil(names.length / 2);
      return {
        ...(await readGrantKeys(names.slice(0, middle))),
        ...(await readGrantKeys(names.slice(middle))),
      };
    }
  }
  async function snapshot() {
    const store = await deps.storeIfPresent();
    const host = deps.source();
    if (!store || !host || !(await deps.enabled())) return undefined;
    const tree = await deps.readTree(host);
    const assistants = store.listAssistants();
    const core = store.getAssistant("core")?.session;
    if (!core || core.sourceServerId !== host) return undefined;
    const local = tree.tasks.filter((task) => task.hostId === host && !task.archived);
    const owned = new Set(assistants.map((a) => a.projectId));
    const projects = tree.projects.filter(
      (p) => p.hostId === host && !p.deleted && !owned.has(p.id),
    );
    const targets: ZbotGrantTarget[] = projects.map((p) => ({
      kind: "project",
      id: p.id,
      name: p.name,
    }));
    for (const a of assistants) {
      if (a.kind !== "companion" || !a.session || a.session.sourceServerId !== host) continue;
      const ref = a.session;
      if (
        local.some(
          (t) => t.taskId === ref.sessionId && resolveWorkspaceKey(t) === resolveWorkspaceKey(ref),
        )
      )
        targets.push({ kind: "assistant", id: ref.sessionId, name: a.name });
    }
    return { store, core, host, local, targets };
  }
  const settings: IZbotGrantService = {
    async list() {
      const state = await snapshot();
      if (!state) return { sourceSessionId: null, targets: [], grants: [] };
      const { store, core, targets } = state;
      const rows = store.grants.list("core", core.sessionId).filter((row) => sameSource(row, core));
      const keys = rows.length ? await readGrantKeys(rows.map((row) => grantKey(row.id))) : {};
      const grants = rows.flatMap((row) => {
        if (!verify(row, keys[grantKey(row.id)])) return [];
        const target = targets.find((t) => t.kind === row.targetKind && t.id === row.targetId) ?? {
          kind: row.targetKind,
          id: row.targetId,
          name: row.targetId,
        };
        return [{ id: row.id, target, expiresAt: row.expiresAt }];
      });
      return { sourceSessionId: core.sessionId, targets, grants };
    },
    async allow(input) {
      const state = await snapshot();
      if (
        !state ||
        state.core.sessionId !== input.sourceSessionId ||
        !state.targets.some((t) => t.kind === input.kind && t.id === input.targetId) ||
        (input.expiresAt !== null &&
          (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= deps.now()))
      )
        unavailable();
      const { core, store } = state;
      const previous = store.grants
        .list("core", core.sessionId)
        .find(
          (r) =>
            sameSource(r, core) && r.targetKind === input.kind && r.targetId === input.targetId,
        );
      if (previous) {
        const name = grantKey(previous.id);
        const old = await readGrantKeys([name]);
        if (
          verify(previous, old[name]) &&
          (previous.expiresAt === null || previous.expiresAt > deps.now())
        )
          unavailable();
      }
      const id = randomUUID();
      const key = await deps.credentials.saveIfAbsent(
        grantKey(id),
        randomBytes(32).toString("hex"),
      );
      try {
        if (
          !(await deps.enabled()) ||
          store.getAssistant("core")?.session?.sessionId !== core.sessionId
        )
          unavailable();
        const row = {
          id,
          assistantId: "core",
          sourceHost: core.sourceServerId,
          sourceSession: core.sessionId,
          sourceKey: resolveWorkspaceKey(core),
          targetKind: input.kind,
          targetId: input.targetId,
          expiresAt: input.expiresAt,
        };
        store.grants.add({ ...row, signature: signature(row, key) }, previous);
      } catch (error) {
        await deps.credentials.updateMany({ [grantKey(id)]: null });
        throw error;
      }
      if (previous) await deps.credentials.updateMany({ [grantKey(previous.id)]: null });
      return settings.list();
    },
    async revoke(input) {
      const state = await snapshot();
      if (!state || state.core.sessionId !== input.sourceSessionId) unavailable();
      const row = state.store.grants.get(input.id);
      if (row) {
        if (!sameSource(row, state.core) || row.assistantId !== "core") unavailable();
        await deps.credentials.updateMany({ [grantKey(row.id)]: null });
        state.store.grants.remove(row.id);
      }
      return settings.list();
    },
  };
  async function permit(binding: AppControlBinding, job: ZbotDispatchJob): Promise<string | null> {
    const host = deps.source();
    if (!host || binding.remoteSessionId || binding.sourceServerId !== host || !binding.callId)
      return null;
    const store = await deps.storeIfPresent();
    const actor = store?.findAssistantBySession(host, binding.callerSessionId);
    if (
      !store ||
      !actor?.session ||
      resolveWorkspaceKey(binding) !== resolveWorkspaceKey(actor.session)
    )
      return null;
    const rows = store.grants.list(actor.id, binding.callerSessionId);
    if (!rows.length) return null;
    const state = await snapshot();
    if (!state) return null;
    const targetTask =
      job.action === "sendToSession" ? state.local.find((t) => t.taskId === job.target) : undefined;
    const target =
      (job.action === "sendToSession" &&
        state.targets.find((t) => t.kind === "assistant" && t.id === targetTask?.taskId)) ||
      state.targets.find(
        (t) =>
          t.kind === "project" &&
          t.id === (job.action === "createSession" ? job.target : targetTask?.projectId),
      );
    if (!target) return null;
    const selected = rows.find((r) => r.targetKind === target.kind && r.targetId === target.id);
    if (!selected) return null;
    const keyName = grantKey(selected.id);
    const keys = await readGrantKeys([keyName]);
    const key = keys[keyName];
    if (!key || !(await deps.enabled())) return null;
    const current = store.grants.get(selected.id);
    const source = store.findAssistantBySession(host, binding.callerSessionId)?.session;
    binding.assertCurrent();
    if (
      !current ||
      !source ||
      !sameSource(current, source) ||
      current.assistantId !== actor.id ||
      resolveWorkspaceKey(source) !== resolveWorkspaceKey(binding) ||
      current.targetId !== target.id ||
      current.targetKind !== target.kind ||
      (current.expiresAt !== null && current.expiresAt <= deps.now()) ||
      !verify(current, key)
    )
      return null;
    return mac(key, [
      "call/1",
      current.signature,
      binding.connectionId,
      binding.callId,
      binding.turnId ?? "",
      job.action,
      job.target,
      job.prompt,
      job.model ?? null,
    ]);
  }
  return { settings, permit };
}
