import { ChannelServer, Emitter, Event, ProxyChannel, SocketProtocol, VSBuffer } from "@zcode/rpc";
import { IOtelExportService } from "@zcode/services";
import type { WebSocket } from "ws";

// 用普通 Web 的真实帧协议和服务代理，允许测试控制服务提交与响应之间的断开时机。
export function serveOtel(socket: WebSocket, service: IOtelExportService) {
  const data = new Emitter<VSBuffer>();
  socket.on("message", (message: Buffer) => data.fire(VSBuffer.wrap(message)));
  const protocol = new SocketProtocol({
    onData: data.event,
    onClose: Event.None,
    onEnd: Event.None,
    write(buffer) {
      if (socket.readyState === socket.OPEN) socket.send(buffer.buffer);
    },
    end: () => socket.close(),
    dispose: () => socket.close(),
    drain: async () => {},
  });
  const server = new ChannelServer(protocol, "server");
  server.registerChannel(IOtelExportService.channelName, ProxyChannel.fromService(service));
  socket.once("close", () => {
    server.dispose();
    protocol.dispose();
    data.dispose();
  });
}
