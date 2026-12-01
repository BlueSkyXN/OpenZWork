import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CHANNEL_PROTOCOL,
  descriptorFor,
  type EndpointKind,
  identityProof,
  newSecret,
  readRuntimeAddress,
  sameSecret,
} from "./local-access.js";
import { record } from "./operations.js";

export interface LocalChannelPort {
  invoke(method: string, input: Record<string, unknown>): Promise<unknown>;
}
interface Lease {
  expires: number;
}
const bodyLimit = 96 * 1024;
const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
};
async function readBody(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Error("JSON required");
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    const buf = Buffer.from(part);
    bytes += buf.length;
    if (bytes > bodyLimit) throw new Error("Request too large");
    chunks.push(buf);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(value)) throw new Error("Expected an object");
  return value;
}
export async function startLocalChannel(
  root: string,
  assets: string,
  port: LocalChannelPort,
  kind: EndpointKind = "assistant",
) {
  const key = newSecret(),
    tickets = new Map<string, Lease>(),
    browsers = new Map<string, Lease>();
  const watchers = new Set<() => void>();
  let rev = 0,
    origin = "",
    closing = false,
    activeCalls = 0;
  function changed() {
    rev++;
    for (const wake of [...watchers]) wake();
  }
  function issue(map: Map<string, Lease>, ttl: number) {
    const now = Date.now();
    for (const [k, v] of map) if (v.expires <= now) map.delete(k);
    if (map.size >= 16) map.delete(map.keys().next().value!);
    const token = newSecret();
    map.set(token, { expires: now + ttl });
    return token;
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    if (
      closing ||
      !origin ||
      "http://" + req.headers.host !== origin ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return json(res, 403, { error: "Local origin required" });
    const path = req.url ?? "";
    if (kind === "assistant" && req.method === "GET" && path === "/") {
      const nonce = newSecret();
      res.setHeader(
        "content-security-policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      );
      const [page, adapter] = await Promise.all([
        readFile(join(assets, "view.html"), "utf8"),
        readFile(join(assets, "web-client.js"), "utf8"),
      ]);
      const markup = page.replace(
        "<script>",
        () => `<script nonce="${nonce}">${adapter}</script><script nonce="${nonce}">`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(markup);
      return;
    }
    if (req.method !== "POST") return json(res, 404, { error: "Not found" });
    let input: Record<string, unknown>;
    try {
      input = await readBody(req);
    } catch {
      return json(res, 400, { error: "Invalid or oversized JSON request" });
    }
    if (
      path === "/identify" &&
      typeof input.challenge === "string" &&
      /^[a-f0-9]{64}$/.test(input.challenge)
    )
      return json(res, 200, { proof: identityProof(key, input.challenge) });
    if (kind === "assistant" && path === "/login") {
      const ticket = typeof input.ticket === "string" ? input.ticket : "";
      const entry = tickets.get(ticket);
      tickets.delete(ticket);
      if (!entry || entry.expires <= Date.now())
        return json(res, 401, { error: "请重新运行 zcode zbot web 打开页面。" });
      return json(res, 200, { token: issue(browsers, 8 * 3600_000) });
    }
    const credential = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice(7)
      : "";
    const native = sameSecret(key, credential);
    const web = browsers.get(credential);
    if (!native && (!web || web.expires <= Date.now()))
      return json(res, 401, { error: "Zbot 连接已过期，请从本机入口重新打开。" });
    if (kind === "assistant" && path === "/ticket" && native)
      return json(res, 200, { ticket: issue(tickets, 60_000) });
    if (kind === "assistant" && path === "/watch") {
      if (input.after === rev && watchers.size >= 32)
        return json(res, 429, { error: "已达到 Zbot 监听连接上限，请稍后重试。" });
      if (input.after === rev) {
        await new Promise<void>((resolve) => {
          const done = () => {
            watchers.delete(done);
            clearTimeout(timer);
            res.off("close", done);
            resolve();
          };
          const timer = setTimeout(done, 20000);
          timer.unref();
          watchers.add(done);
          res.once("close", done);
        });
      }
      if (!res.destroyed) return json(res, 200, { revision: rev });
      return;
    }
    if (path !== "/action" || typeof input.method !== "string" || !record(input.args))
      return json(res, 404, { error: "Unknown action" });
    if (activeCalls >= 12) return json(res, 429, { error: "Zbot 正在处理其他请求，请稍后再试。" });
    activeCalls++;
    try {
      json(res, 200, { result: await port.invoke(input.method, input.args) });
    } catch (error) {
      json(res, 400, { error: error instanceof Error ? error.message : "Zbot request failed" });
    } finally {
      activeCalls--;
    }
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed)
        json(res, 500, { error: "Zbot local service unavailable" });
      else res.destroy();
    });
  });
  server.maxConnections = 48;
  server.keepAliveTimeout = 1500;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Zbot local port unavailable");
  }
  origin = "http://127.0.0.1:" + addr.port;
  const dest = join(root, descriptorFor(kind)),
    tmp = dest + "." + randomUUID() + ".tmp";
  try {
    await writeFile(
      tmp,
      JSON.stringify({ version: CHANNEL_PROTOCOL, port: addr.port, secret: key }),
      { mode: 0o600, flag: "wx" },
    );
    await rename(tmp, dest);
  } catch (error) {
    server.close();
    throw error;
  } finally {
    await rm(tmp, { force: true });
  }
  return {
    changed,
    async close() {
      if (closing) return;
      closing = true;
      tickets.clear();
      browsers.clear();
      changed();
      const stopped = new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      server.closeAllConnections();
      await stopped;
      try {
        if ((await readRuntimeAddress(root, kind)).secret === key) await rm(dest, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    },
  };
}
