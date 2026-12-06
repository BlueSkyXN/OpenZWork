import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  zbotDispatchPolicySchema,
  type ZbotDispatchScope,
  type ZbotDispatchPolicy,
} from "@zcode/shared/extension-host";
import type { ZbotDispatchJob } from "@zcode/shared";
import type { CredentialCipher } from "@zcode/shared/credential-security";

type Source = ZbotDispatchPolicy["source"];
type Actor = Source & { connectionId: string; callId: string };

export function createZbotDispatchAuthority() {
  const signingKey = randomBytes(32);
  let policy: ZbotDispatchPolicy | null = null;
  function issue(actor: Actor, job: ZbotDispatchJob): string | null {
    if (
      !policy ||
      policy.source.sessionId !== actor.sessionId ||
      resolve(policy.source.workspacePath) !== resolve(actor.workspacePath) ||
      !policy.jobs.some(
        (row) =>
          row.action === job.action &&
          row.target === job.target &&
          (row.prompt === undefined || row.prompt === job.prompt),
      )
    )
      return null;
    return createHmac("sha256", signingKey)
      .update(
        JSON.stringify([
          policy.revision,
          actor.sessionId,
          actor.workspacePath,
          actor.connectionId,
          actor.callId,
          job.action,
          job.target,
          job.prompt,
        ]),
      )
      .digest("hex");
  }
  return {
    load(value: ZbotDispatchPolicy | null) {
      policy = value;
    },
    set(source: Source, jobs: ZbotDispatchScope[]) {
      policy = zbotDispatchPolicySchema.parse({ source, jobs, revision: randomUUID() });
      return policy;
    },
    issue,
  };
}

/** 授权正文只由原生窗口提交，经本机既有凭据服务封装。普通插件存储的资料不能授予权限。 */
export function zbotDispatchPolicyFile(file: string, cipher: CredentialCipher) {
  return {
    async read(): Promise<ZbotDispatchPolicy | null> {
      try {
        const envelope = await readFile(file, "utf8");
        const plaintext = await cipher.decrypt(envelope);
        if (plaintext === envelope) throw new Error("请在桌面重新保存派工授权。");
        const value = JSON.parse(plaintext);
        if (value.kind !== "openzwork.zbot.native-dispatch.v1")
          throw new Error("派工授权记录无法核对，请从桌面重新保存。");
        return zbotDispatchPolicySchema.parse(value.policy);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async write(policy: ZbotDispatchPolicy) {
      const sealed = await cipher.encrypt(
        JSON.stringify({
          kind: "openzwork.zbot.native-dispatch.v1",
          policy: zbotDispatchPolicySchema.parse(policy),
        }),
      );
      await atomicWritePrivateTextFile(file, sealed);
    },
  };
}
