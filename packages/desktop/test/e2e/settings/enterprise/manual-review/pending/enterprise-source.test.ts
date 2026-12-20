import { createServer } from "node:http";
import { once } from "node:events";
import { TID_SETTINGS_SECTION_NAV, TID_TASK_SETTINGS_BUTTON, testId } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

describe("OZ-F017 企业服务", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("仅主动连接时拉取，支持手动刷新和退出", async function () {
    this.timeout(150_000);
    let revision = 1;
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          id: "demo",
          name: "E2E Enterprise " + revision,
          revision: String(revision),
          resources: {},
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      await prepareV4ConversationE2E({ skipProvider: true });
      await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
      await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "enterprise"));
      const source = () => $('[data-testid="enterprise-url"]');
      await source().waitForDisplayed();
      expect(requests).toBe(0);
      await source().setValue("http://127.0.0.1:" + address.port + "/manifest");
      await clickTestIdByDom("enterprise-connect");
      const name = () => $('[data-testid="enterprise-source-name"]');
      await browser.waitUntil(async () => (await name().getText()) === "E2E Enterprise 1");
      revision++;
      await clickTestIdByDom("enterprise-sync");
      await browser.waitUntil(async () => (await name().getText()) === "E2E Enterprise 2");
      await clickTestIdByDom("enterprise-disconnect");
      const confirmation = $('[role="dialog"]:has([data-testid="enterprise-confirm-disconnect"])');
      await confirmation.waitForDisplayed();
      const { width } = await confirmation.getSize();
      const viewport = await browser.execute(() => window.innerWidth);
      if (viewport >= 800) expect(width).toBeLessThan(viewport * 0.8);
      await clickTestIdByDom("enterprise-confirm-disconnect");
      await source().waitForDisplayed();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
