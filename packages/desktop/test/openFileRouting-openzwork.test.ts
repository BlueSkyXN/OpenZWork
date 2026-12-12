// OW-P068：真实文件校验与窗口就绪交错时，同一批目录和附件只能交给一个业务窗口。
import { fileURLToPath } from "node:url";
import type { BrowserWindow } from "electron";
import { PlatformChannels } from "@zcode/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearDeepLinkRoutesForWindow,
  deliverPendingDeepLink,
  handleOpenAttachmentPaths,
} from "../src/main/desktopOAuthDeepLink.js";

vi.mock("electron", () => ({ app: { show: vi.fn() }, BrowserWindow: {}, dialog: {} }));

const file = fileURLToPath(import.meta.url);
const logger = { info: vi.fn(), warn: vi.fn() };
let nextId = 0;
function target(ready = true) {
  const send = vi.fn();
  const destroyed = vi.fn(() => false);
  const win = {
    webContents: { id: ++nextId, send },
    isDestroyed: destroyed,
    isVisible: () => true,
    isMinimized: () => false,
    focus: vi.fn(),
  } as unknown as BrowserWindow;
  if (ready) deliverPendingDeepLink(win.webContents);
  return { win, send, destroyed };
}
afterEach(() => {
  for (let id = 1; id <= nextId; id++) clearDeepLinkRoutesForWindow(id);
  // 失败路径也清空没有绑定窗口的请求，防止下一个场景消费。
  const drain = target();
  clearDeepLinkRoutesForWindow(drain.win.webContents.id);
});

it.each(["接管工作区", "原窗口关闭", "首窗已就绪", "只变更焦点"] as const)(
  "预览授权完成前%s",
  async (scenario) => {
    const first = target();
    const next = target(false);
    const workspacePath = scenario === "只变更焦点" ? undefined : "/project";
    let current = scenario === "首窗已就绪" ? null : first.win;
    await handleOpenAttachmentPaths([file], logger, {
      workspacePath,
      resolveApplicationWindow: () => current,
      authorizePreviewPath: async () => {
        if (scenario === "原窗口关闭") {
          first.destroyed.mockReturnValue(true);
          clearDeepLinkRoutesForWindow(first.win.webContents.id);
        }
        current = next.win;
        deliverPendingDeepLink(next.win.webContents);
        return file;
      },
    });
    if (!workspacePath) {
      expect(first.send).toHaveBeenCalledWith(PlatformChannels.OpenAttachmentPaths, [file]);
      expect(next.send).not.toHaveBeenCalled();
    } else {
      expect(first.send).not.toHaveBeenCalled();
      expect(next.send).toHaveBeenCalledWith(PlatformChannels.OpenWorkspacePath, {
        path: workspacePath,
        attachmentPaths: [file],
      });
      deliverPendingDeepLink(next.win.webContents);
      expect(next.send).toHaveBeenCalledTimes(1);
    }
  },
);

it("未就绪窗口关闭后，另一窗口无需再次报告就绪即可接收同批文件", async () => {
  const first = target(false);
  const next = target();
  let current = first.win;
  await handleOpenAttachmentPaths([file], logger, {
    workspacePath: "/project",
    resolveApplicationWindow: () => current,
    authorizePreviewPath: async () => file,
  });
  expect(next.send).not.toHaveBeenCalled();
  current = next.win;
  first.destroyed.mockReturnValue(true);
  clearDeepLinkRoutesForWindow(first.win.webContents.id);
  expect(next.send).toHaveBeenCalledWith(PlatformChannels.OpenWorkspacePath, {
    path: "/project",
    attachmentPaths: [file],
  });
  deliverPendingDeepLink(next.win.webContents);
  expect(next.send).toHaveBeenCalledTimes(1);
  expect(first.send).not.toHaveBeenCalled();
});
