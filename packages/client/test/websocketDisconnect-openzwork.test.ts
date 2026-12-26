import { once } from "node:events";
import { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { otelConfigSchema } from "@zcode/shared/otel-export";
import { connectViaWebSocket } from "../src/index.js";
import { serveOtel } from "./otelWebSocketFixture.js";

// OW-P089：使用实际 WebSocket 和 ChannelClient，覆盖 Initialize 前与已发出但未收到回执的请求。
it.each(["before-init", "after-save", "error"] as const)(
  "普通 Web 结束挂起的 RPC：%s",
  async (phase) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("缺少测试端口");
      const connected = once(server, "connection");
      const onClose = vi.fn();
      let browserSocket!: WebSocket;
      const services = await connectViaWebSocket("ws://127.0.0.1:" + address.port, {
        onClose,
        onOpenSocket: (socket) => {
          browserSocket = socket;
        },
      });
      const [peer] = await connected;
      const service = services.otelExportService!;
      const edit = { config: otelConfigSchema.parse({}), revision: "start" };
      const state = { ...edit, hasToken: false };
      const save = vi.fn(async () => {
        peer.close(1000, "finished");
        return state;
      });
      if (phase === "after-save") {
        serveOtel(peer, { getState: async () => state, save, testConnection: vi.fn() });
        await expect(service.getState()).resolves.toEqual(state);
      }
      const closed = once(browserSocket, "close");
      const pending = phase === "after-save" ? service.save(edit) : service.getState();
      const rejected = expect(pending).rejects.toMatchObject({ name: "ConnectionClosed" });
      if (phase === "before-init") peer.close(1000, "finished");
      // error 可能先于 close。先验证请求已结束，再发 close，确保只通知一次。
      if (phase === "error") browserSocket.dispatchEvent(new Event("error"));
      await rejected;
      if (phase === "error") peer.close(1000, "finished");
      await closed;
      expect(onClose).toHaveBeenCalledExactlyOnceWith({
        code: 1000,
        reason: "finished",
        wasClean: true,
      });
      await expect(service.getState()).rejects.toThrow(/disposed/);
      expect(save).toHaveBeenCalledTimes(phase === "after-save" ? 1 : 0);
    } finally {
      for (const peer of server.clients) peer.terminate();
      server.close();
    }
  },
);
