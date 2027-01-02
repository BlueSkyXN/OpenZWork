import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionControlError } from "@zcode/session-control/contracts";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { z } from "zod";
import { hostCommandDispatch } from "#src/zcode-agent/zcodeAgent.js";
import { lockZbotDispatch } from "./companion-workspace.js";
import type { ZbotRevisionInput, ZbotRevisionResult, ZbotSessionRef } from "./contract.js";
import { needsCommandQuery, toAppRef, toRef } from "./session-refs.js";
import type { NewDelegation, ZbotStore } from "./store.js";
import type { ZbotTrackerPorts } from "./tracking.js";

interface RevisionReceipt {
  row: NewDelegation;
  admission: "accepted" | "unknown";
  reason?: string;
}

const generationFile = (root: string) => join(root, ".locks", "revision-generation");
const generationSchema = z.uuidv4();

// 旧版或文件丢失返回 undefined，新请求须生成独立标识，不能复用一个约定的初始值。
// 损坏的标识只允许在设置页切换时修复，不能把它当成旧版继续派发。
async function readGeneration(root: string) {
  const path = generationFile(root);
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.nlink !== 1)
    throw new SessionControlError("unavailable", "Zbot revision marker is not a regular file");
  if (entry.size !== 36) return null;
  const value = await readFile(path, "utf8");
  return generationSchema.safeParse(value).success ? value : null;
}

async function advanceGeneration(root: string) {
  const next = randomUUID();
  await atomicWritePrivateTextFile(generationFile(root), next);
  return next;
}

export function setZbotEnabled(
  root: string,
  enabled: boolean,
  deps: {
    plugin(options: { fresh: true }): Promise<{ enabled: boolean }>;
    setPluginEnabled(value: boolean): Promise<void>;
  },
) {
  return lockZbotDispatch(root, async () => {
    const previous = await readGeneration(root);
    // 停用期间开始准备的返工也可能只读到重开后的 on。只有确知是重复开启才保留代次。
    const alreadyOn =
      enabled && previous && (await deps.plugin({ fresh: true }).catch(() => null))?.enabled;
    // RPC 超时后停用仍可能迟到落盘，即使暂时读到 on 也不能回滚代次。
    if (!alreadyOn) await advanceGeneration(root);
    await deps.setPluginEnabled(enabled);
  });
}

function captureGeneration(root: string) {
  return lockZbotDispatch(root, async () => {
    const value = await readGeneration(root);
    if (value === null)
      throw new SessionControlError("unavailable", "Zbot revision marker is invalid");
    return value ?? advanceGeneration(root);
  });
}

export function checkedZbotDispatch(root: string, check: () => Promise<void>, current: () => void) {
  // 停用与本次复核、发起请求互斥。只把发送结果交给调用方，不能在锁里等回执，
  // 否则 Agent 的第二次复核或用户停用都会反过来等待第一把锁。
  return <T>(send: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      void lockZbotDispatch(root, async () => {
        await check();
        current();
        resolve(send());
      }).catch((error) =>
        reject(
          error instanceof SessionControlError
            ? error
            : new SessionControlError("unavailable", "Cannot verify Zbot dispatch"),
        ),
      );
    });
}

export function createZbotRevisions(
  ports: Pick<ZbotTrackerPorts, "enabled" | "now"> & {
    root: string;
    assertOpen(): void;
    client(
      check: () => Promise<void>,
      onPreparation: (pending: boolean) => void,
    ): ReturnType<ZbotTrackerPorts["client"]>;
    ensureSessionReady(target: ZbotSessionRef): Promise<void>;
    titleOf(text: string): string;
  },
) {
  // CLI 已返回命令 ID 后 SQLite 仍可能写失败。只保留补登记所需的回执，不保存或重放待执行的输入。
  const unwritten = new Map<string, RevisionReceipt>();
  function record(store: ZbotStore, key: string, receipt: RevisionReceipt): ZbotRevisionResult {
    const retry = unwritten.has(key);
    unwritten.set(key, receipt);
    const { id, inserted } = store.insertDelegation(receipt.row);
    unwritten.delete(key);
    // 同一编号可能回放原命令的接纳结果。只有原来的请求可以使用这个结果清空草稿。
    const reason = receipt.reason ?? (retry || !inserted ? "duplicate" : undefined);
    return { admission: receipt.admission, delegationId: id, ...(reason ? { reason } : {}) };
  }

  return {
    recover(store: ZbotStore) {
      for (const [key, receipt] of unwritten) {
        store.insertDelegationWithoutWaiting(receipt.row);
        unwritten.delete(key);
      }
    },
    async submit(
      openStore: () => Promise<ZbotStore>,
      input: ZbotRevisionInput,
      current: () => void,
    ): Promise<ZbotRevisionResult> {
      ports.assertOpen();
      const key = JSON.stringify([input.delegationId, input.requestId]);
      // 首次查开关和打开存储都可能跨过停用再开启。补记已收到的回执不重新领取派发资格。
      const receipt = unwritten.get(key);
      const expected = receipt ? undefined : await captureGeneration(ports.root);
      const store = await openStore();
      current();
      const pending = unwritten.get(key) ?? receipt;
      if (pending) return record(store, key, pending);
      const original = store.getDelegation(input.delegationId);
      if (!original) throw new SessionControlError("invalid_input", "Delegation not found");
      const reportTo = store.getAssistant(original.assistantId)?.session ?? null;
      // 重启后工作台仍有交付记录，但 sendText 会拒绝未加载的会话。先只读核对原目标，
      // 再让 CLI 复用或恢复已有实例。另一窗口停用时本机代次尚未变化，恢复和发送前都要查开关。
      const checkEnabled = async () => {
        current();
        if (!(await ports.enabled(true)))
          throw new SessionControlError("unavailable", "Zbot is not enabled");
        if (!expected || (await readGeneration(ports.root)) !== expected)
          throw new SessionControlError("cancelled", "Zbot revision generation changed");
        current();
      };
      let preparing = false;
      const { handle, context } = await ports.client(checkEnabled, (pending) => {
        preparing = pending;
      });
      current();
      const session = toAppRef(original.target);
      await handle.service.control.readSession(context, { session, view: "summary" });
      await checkEnabled();
      // 修复原因：与自动跟进的 createReportPreparation 对齐，恢复目标会话期间也携带 hostCommandDispatch，
      // 确保能力协商与存储启动后再次复核开关与代次，避免跨窗口停用后仍冷唤醒 CLI 会话。
      const prepareDispatch = checkedZbotDispatch(ports.root, checkEnabled, ports.assertOpen);
      const readyTarget = { ...original.target };
      hostCommandDispatch.set(readyTarget, prepareDispatch);
      await prepareDispatch(() => ports.ensureSessionReady(readyTarget));
      await checkEnabled();
      const result = await handle.service.control.sendToSession(context, {
        session,
        prompt: input.text,
        requestId: input.requestId,
      });
      // 命令发出后本窗口也可能观察到停用。旧代次不能再派发，但仍要按原命令
      // 登记已接纳或接纳未知的回执；Host 关闭时才停止写入。
      ports.assertOpen();
      // AppControl 对通用异常返回 unknown 和预先计算的命令 ID。只有本机明确确认
      // 仍未交给传输层时，才保留草稿并排除这个没有发出的命令。
      if (preparing && result.admission === "unknown")
        throw new SessionControlError("unavailable", "Zbot revision was not sent");
      // 同号冲突表明这次输入与原命令不一致。已有行由数据库去重保留，
      // 缺少原回执时只按原交付标识这次返工，不能用本次草稿或当前核心代替原命令的来源。
      const conflict = result.reason === "proto.commandConflict";
      const admission = needsCommandQuery(result.reason) ? "unknown" : result.admission;
      if (admission === "rejected")
        return { admission, ...(result.reason ? { reason: result.reason } : {}) };
      return record(store, key, {
        admission,
        ...(conflict ? { reason: result.reason } : {}),
        row: {
          assistantId: original.assistantId,
          reportTo: conflict ? null : reportTo,
          target: toRef(result.operation.session, handle.sourceServerId),
          commandId: result.operation.commandId,
          kind: "send",
          title: conflict ? original.title : ports.titleOf(input.text),
          revisionOf: original.id,
          createdAt: ports.now(),
        },
      });
    },
  };
}
