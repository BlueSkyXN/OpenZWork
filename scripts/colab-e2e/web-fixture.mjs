// 通过项目的公开 RPC 在一次性 Web 服务中准备单根项目，再由浏览器发起测试任务。
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function seedProject(url, workspace, rpcSource, scratch, playwright) {
  const compiled = join(scratch, "fixture-rpc.mjs");
  const { build } = createRequire(playwright)("esbuild");
  await build({
    entryPoints: [join(rpcSource, "index.ts")],
    outfile: compiled,
    bundle: true,
    format: "esm",
    platform: "node",
  });
  const { Emitter, VSBuffer, SocketProtocol, ChannelClient } = await import(
    pathToFileURL(compiled).href
  );
  const endpoint = new URL("/ws", url);
  endpoint.protocol = "ws:";
  const ws = new WebSocket(endpoint);
  ws.binaryType = "arraybuffer";
  const data = new Emitter();
  const closed = new Emitter();
  ws.addEventListener("message", ({ data: bytes }) =>
    data.fire(VSBuffer.wrap(new Uint8Array(bytes))),
  );
  ws.addEventListener("close", () => closed.fire());
  const protocol = new SocketProtocol({
    onData: data.event,
    onClose: closed.event,
    onEnd: closed.event,
    write: (buffer) => ws.send(buffer.buffer),
    end: () => ws.close(),
    dispose: () => ws.close(),
    drain: async () => {},
  });
  const client = new ChannelClient(protocol);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("项目夹具 RPC 连接失败")), {
        once: true,
      });
    });
    const result = await Promise.race([
      client
        .getChannel("project")
        .call("saveProject", [{ name: "Colab E2E", roots: [workspace], primaryRoot: workspace }]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("项目夹具 RPC 超时")), 10000);
      }),
    ]);
    if (!result?.id || result.roots?.[0]?.rootPath !== workspace)
      throw new Error("项目服务未确认本次工作区");
    return result.id;
  } finally {
    clearTimeout(timer);
    client.dispose();
    ws.close();
  }
}
