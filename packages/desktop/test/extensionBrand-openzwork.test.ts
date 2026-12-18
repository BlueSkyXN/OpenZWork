// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it("OZ-C001 · 扩展弹窗按连接显示名称，重名按端口区分，未知名称及断开不留旧值", async () => {
  const read = (name: string) =>
    readFile(resolve(import.meta.dirname, "../resources/chrome-extension", name), "utf8");
  document.body.innerHTML = await read("popup.html");
  const zh = JSON.parse(await read("_locales/zh_CN/messages.json"));
  const onSnapshot = vi.fn();
  const chrome = {
    runtime: {
      connect: () => ({
        onMessage: { addListener: onSnapshot },
        onDisconnect: { addListener: vi.fn() },
      }),
      sendMessage: vi.fn(async () => ({})),
    },
    i18n: { getMessage: (key: string) => zh[key]?.message },
  };
  runInNewContext(await read("popup.js"), { document, chrome, window: new EventTarget() });
  const update = onSnapshot.mock.calls[0][0];
  const text = () => document.querySelector("#status")!.textContent;
  update({ links: [] });
  expect(text()).toBe(zh.statusDisconnected.message);
  update({ links: [{ state: "awaitingWelcome" }] });
  expect(text()).toBe(zh.statusConnecting.message);
  update({
    links: ["OpenZWork", "ZCode", "OpenZWork", undefined, "<b>Dev</b>"].map((appName, i) => ({
      state: "open",
      port: 47821 + i,
      appName,
    })),
  });
  expect(text()).toContain("OpenZWork");
  expect(text()).toContain("ZCode");
  expect(text()).toContain("47821");
  expect(text()).toContain("47823");
  expect(text()).toContain(zh.statusUnknown.message);
  expect(text()).toContain("<b>Dev</b>");
  expect(document.querySelector("#status b")).toBeNull();
  update({ links: [{ state: "open", appName: "OpenZWork", port: 47821 }] });
  expect(text()).not.toContain("ZCode");
  expect(text()).not.toContain("47821");
  update({ links: [] });
  expect(text()).toBe(zh.statusDisconnected.message);
});

it("OZ-C001 · worker 重启后恢复订阅，重连不重复订阅，弹窗关闭后不再连接", async () => {
  const read = (name: string) =>
    readFile(resolve(import.meta.dirname, "../resources/chrome-extension", name), "utf8");
  document.body.innerHTML = await read("popup.html");
  const window = new EventTarget();
  const ports: Array<{
    update: (snapshot: unknown) => void;
    drop: () => void;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const connect = vi.fn(() => {
    const port = { update: vi.fn(), drop: vi.fn(), disconnect: vi.fn() };
    ports.push(port);
    return {
      onMessage: {
        addListener: (callback: typeof port.update) => Object.assign(port, { update: callback }),
      },
      onDisconnect: {
        addListener: (callback: typeof port.drop) => Object.assign(port, { drop: callback }),
      },
      disconnect: port.disconnect,
    };
  });
  const sendMessage = vi.fn(async (_message: unknown) => ({ ok: true }));
  const chrome = {
    runtime: { connect, sendMessage },
    i18n: { getMessage: (key: string) => key },
  };
  runInNewContext(await read("popup.js"), { document, chrome, window });
  const text = () => document.querySelector("#status")!.textContent;
  const snapshot = (appName: string) => ({ links: [{ state: "open", appName }] });
  const reconnect = () => document.querySelector<HTMLButtonElement>("#reconnect")!.click();
  window.dispatchEvent(new Event("pageshow"));
  expect(connect).toHaveBeenCalledTimes(1);
  ports[0]!.update(snapshot("ZCode"));
  ports[0]!.drop();
  expect(text()).toBe("statusDisconnected");
  expect(connect).toHaveBeenCalledTimes(2);
  ports[1]!.update(snapshot("OpenZWork"));
  ports[0]!.update(snapshot("late"));
  ports[0]!.drop();
  expect(text()).toContain("OpenZWork");
  reconnect();
  expect(sendMessage).toHaveBeenCalledWith({ type: "zcode-bridge-reconnect" });
  expect(connect).toHaveBeenCalledTimes(2);
  // 恢复端口在收到任何消息前又断开，禁止无限重建。
  ports[1]!.drop();
  ports[2]!.drop();
  expect(connect).toHaveBeenCalledTimes(3);
  reconnect();
  expect(connect).toHaveBeenCalledTimes(4);
  ports[3]!.update(snapshot("OpenZWork Preview"));
  expect(text()).toContain("OpenZWork Preview");
  window.dispatchEvent(new Event("pagehide"));
  expect(ports[3]!.disconnect).toHaveBeenCalledTimes(1);
  ports[3]!.drop();
  await Promise.resolve();
  expect(connect).toHaveBeenCalledTimes(4);
  window.dispatchEvent(new Event("pageshow"));
  expect(connect).toHaveBeenCalledTimes(5);
  expect(text()).toBe("statusDisconnected");
  ports[4]!.update(snapshot("OpenZWork Dev"));
  expect(text()).toContain("OpenZWork Dev");
});
