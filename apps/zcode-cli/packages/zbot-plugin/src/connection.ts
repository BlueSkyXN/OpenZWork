import { execFile } from "node:child_process";
import { join, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  identityProof,
  newSecret,
  readRuntimeAddress,
  sameSecret,
  type EndpointKind,
  type LocalRuntimeAddress,
} from "./local-access.js";

const run = promisify(execFile);
export function assistantDataPath(storageRoot: string) {
  const cli = basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
  return join(cli, "plugins", "data", "zbot@zcode-plugins-official");
}
export async function openLocalUrl(url: string, signal?: AbortSignal) {
  const options = { timeout: 15000, signal };
  if (process.platform === "darwin")
    await run("open", url.startsWith("openzwork:") ? ["-g", url] : [url], options);
  else if (process.platform === "win32")
    await run("rundll32.exe", ["url.dll,FileProtocolHandler", url], options);
  else await run("xdg-open", [url], options);
}
export async function connectAssistant(
  root: string,
  kind: EndpointKind = "assistant",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const address = await readRuntimeAddress(root, kind);
  const challenge = newSecret();
  const proof = await request(address, "/identify", { challenge }, false, 3000, signal);
  if (
    typeof proof.proof !== "string" ||
    !sameSecret(proof.proof, identityProof(address.secret, challenge))
  )
    throw new Error("Zbot 运行时身份不匹配");
  return {
    action: async (method: string, args: Record<string, unknown> = {}) =>
      (await request(address, "/action", { method, args }, true, 30000, signal)).result,
    webLink: async () => {
      const { ticket } = await request(address, "/ticket", {});
      if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/.test(ticket))
        throw new Error("Zbot 浏览器票据无效");
      return "http://127.0.0.1:" + address.port + "/#" + ticket;
    },
    watch: async (after: number) =>
      (await request(address, "/watch", { after }, true, 25000)).revision as number,
  };
}
const starting = new Map<string, { launch: Promise<void>; waiters: number }>();
/** 唤起只负责启动已安装的应用；业务请求仍走本机收件人和权限检查。 */
export async function connectOrWake(
  root: string,
  kind: EndpointKind,
  wake?: () => Promise<void>,
  timeout = 30000,
  signal?: AbortSignal,
) {
  try {
    return await connectAssistant(root, kind, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (!wake) throw error;
  }
  const id = kind + ":" + root;
  let attempt = starting.get(id);
  if (!attempt) {
    attempt = { launch: wake(), waiters: 0 };
    starting.set(id, attempt);
  }
  attempt.waiters++;
  try {
    await attempt.launch;
    const deadline = Date.now() + timeout;
    do {
      try {
        return await connectAssistant(root, kind, signal);
      } catch {
        signal?.throwIfAborted();
        await delay(250, undefined, { signal });
      }
    } while (Date.now() < deadline);
    throw new Error("OpenZWork 未就绪，请核对桌面是否已安装、Zbot 是否启用及私聊是否已配对。");
  } finally {
    if (--attempt.waiters === 0) starting.delete(id);
  }
}
async function request(
  address: LocalRuntimeAddress,
  path: string,
  body: unknown,
  auth = true,
  timeout = 30000,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(timeout);
  const res = await fetch("http://127.0.0.1:" + address.port + path, {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: "Bearer " + address.secret } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, any>;
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Zbot 请求失败");
  return data;
}
