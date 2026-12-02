import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const DESCRIPTOR_FILE = "local-runtime.json";
export type EndpointKind = "assistant" | "private-channel";
export const descriptorFor = (kind: EndpointKind) =>
  kind === "assistant" ? DESCRIPTOR_FILE : "private-channel.json";
export const CHANNEL_PROTOCOL = 1;
export interface LocalRuntimeAddress {
  version: 1;
  port: number;
  secret: string;
}
export const newSecret = () => randomBytes(32).toString("hex");
export function identityProof(secret: string, challenge: string) {
  return createHmac("sha256", secret)
    .update("openzwork-zbot/1:" + challenge)
    .digest("hex");
}
export function sameSecret(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export async function readRuntimeAddress(
  root: string,
  kind: EndpointKind = "assistant",
): Promise<LocalRuntimeAddress> {
  const v = JSON.parse(await readFile(join(root, descriptorFor(kind)), "utf8"));
  if (
    v?.version !== CHANNEL_PROTOCOL ||
    !Number.isInteger(v.port) ||
    v.port < 1 ||
    v.port > 65535 ||
    typeof v.secret !== "string" ||
    !/^[a-f0-9]{64}$/.test(v.secret)
  )
    throw new Error("Zbot 本机连接资料无效，请从当前配置重新启动。");
  return { version: 1, port: v.port, secret: v.secret };
}
