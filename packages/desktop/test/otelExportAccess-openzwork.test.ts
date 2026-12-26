import { expect, it, vi } from "vitest";
import { createMessagePortServiceConnection } from "@zcode/client";
import { ChannelServer, MessagePortProtocol } from "@zcode/rpc";
import { IOtelExportService, ServiceCollection } from "@zcode/services";
import { otelConfigSchema } from "@zcode/shared/otel-export";
import { exposeWindowHostAttachmentServices } from "../src/host/windowHostAttachmentRpcPolicy.js";

it("OZ-F018 OT-06 仅桌面本机基础连接能通过 MessagePort 访问导出设置", async () => {
  const state = { config: otelConfigSchema.parse({}), revision: "missing", hasToken: false };
  const services = new ServiceCollection().register(IOtelExportService, {
    async getState() {
      return state;
    },
    save: vi.fn(),
    testConnection: vi.fn(),
  });
  for (const [clientMode, kind] of [
    ["web-remote-replayable", "local"],
    ["desktop-continuous", "remote"],
    ["desktop-continuous", "source-settings"],
  ] as const) {
    const registerChannel = vi.fn();
    exposeWindowHostAttachmentServices({
      server: { registerChannel },
      services,
      clientMode,
      attachmentScope: { kind },
    });
    expect(registerChannel).not.toHaveBeenCalled();
  }
  const { port1, port2 } = new MessageChannel();
  const protocol = new MessagePortProtocol(port1);
  const server = new ChannelServer(protocol, "host");
  const connection = createMessagePortServiceConnection(port2, { deviceSyncStateService: true });
  try {
    exposeWindowHostAttachmentServices({
      server,
      services,
      clientMode: "desktop-continuous",
      attachmentScope: { kind: "local" },
    });
    await expect(connection.services.otelExportService?.getState()).resolves.toEqual(state);
  } finally {
    connection.dispose();
    server.dispose();
    protocol.disconnect();
  }
});
