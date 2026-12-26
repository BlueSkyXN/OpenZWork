import { mkdir, mkdtemp, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { enterpriseCurrentPath, enterpriseSkillDirectory } from "@zcode/shared/enterprise-node";
import {
  isIsolatedE2EHomeDir,
  resolveE2EHomeDir,
  resolveE2EStorageRoot,
} from "#e2e/helpers/e2e-runtime-paths";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { openSubagentHostWindow } from "#e2e/helpers/subagent-host-window";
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
    const server = createServer((req, res) => {
      requests++;
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/providers") {
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            items: [
              {
                id: "demo",
                name: "E2E Provider",
                api: { type: "openai-responses", baseUrl: "http://" + req.headers.host + "/v1" },
                models: [{ id: "demo", name: "Demo" }],
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/updates") {
        const items = [
          { product: "desktop", version: revision === 1 ? "999.0.0" : "0.0.1" },
          { product: "cli", version: "1.0.0" },
          { product: "server", version: "1000.0.0" },
        ].map((item) => ({
          ...item,
          id: item.product,
          platform: process.platform,
          arch: process.arch,
          channel: "beta",
          downloadUrl: "./" + item.product,
        }));
        res.end(JSON.stringify({ schemaVersion: 1, items }));
        return;
      }
      const items =
        req.url === "/commands"
          ? [{ id: "review", name: "E2E Review", content: "Review only" }]
          : req.url === "/features"
            ? [
                { id: "dynamicWorkflow", enabled: false },
                { id: "legacy.feature", enabled: true },
              ]
            : req.url === "/settings"
              ? [
                  { id: "updates.channel", value: "beta" },
                  { id: "legacy.setting", value: 0 },
                ]
              : undefined;
      if (items) {
        res.end(JSON.stringify({ schemaVersion: 1, items }));
        return;
      }
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          id: "demo",
          name: "E2E Enterprise " + revision,
          revision: String(revision),
          resources: {
            providers: { revision: "1", url: "./providers" },
            commands: { revision: "1", url: "./commands" },
            features: { revision: "1", url: "./features" },
            updates: { revision: String(revision), url: "./updates" },
            settings: { revision: "1", url: "./settings" },
          },
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      await prepareV4ConversationE2E({ skipProvider: true });
      await pinE2ELocale("zh-CN");
      await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
      await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "enterprise"));
      const source = () => $('[data-testid="enterprise-url"]');
      await source().waitForDisplayed();
      expect(requests).toBe(0);
      await source().setValue("http://127.0.0.1:" + address.port + "/manifest");
      await clickTestIdByDom("enterprise-connect");
      const name = () => $('[data-testid="enterprise-source-name"]');
      await browser.waitUntil(async () => (await name().getText()) === "E2E Enterprise 1");
      const sections = await browser.execute(() => {
        const rows = [...document.querySelectorAll("details")].filter((element) =>
          element.textContent?.includes("legacy."),
        );
        return rows.map((element) => {
          if (!element.open) element.querySelector("summary")?.click();
          return element.innerText;
        });
      });
      expect(sections).toHaveLength(2);
      for (const section of sections) expect(section).toMatch(/仅供查看|View only/);
      expect(sections.join(" ")).toMatch(/推荐关闭|Recommended off/);
      expect(sections.join(" ")).toContain("beta");
      const readUpdates = () =>
        browser.execute(() => {
          const section = [...document.querySelectorAll("details")].find((element) =>
            element.textContent?.includes("1000.0.0"),
          );
          if (!section) throw new Error("Missing enterprise downloads");
          if (!section.open) section.querySelector("summary")?.click();
          return section.innerText;
        });
      const mixed = await readUpdates();
      expect(mixed).toMatch(/桌面更新|Desktop updates/);
      expect(mixed).toMatch(
        /999\.0\.0[\s\S]*(其他产品下载|Other product downloads)[\s\S]*1\.0\.0[\s\S]*1000\.0\.0/,
      );
      revision++;
      await clickTestIdByDom("enterprise-sync");
      await browser.waitUntil(async () => (await name().getText()) === "E2E Enterprise 2");
      const downloads = await readUpdates();
      expect(downloads).not.toContain("999.0.0");
      expect(downloads).toMatch(/暂无桌面更新|No desktop updates/);
      expect(downloads).toMatch(/其他产品下载|Other product downloads/);
      // 刷新后仍能通过本机 RPC 采用当前连接展示的命令。
      await browser.execute(() => {
        const summary = [...document.querySelectorAll("summary")].find(
          (element) => element.textContent === "E2E Review",
        );
        if (!summary) throw new Error("Missing enterprise command");
        for (let parent = summary.parentElement; parent; parent = parent.parentElement) {
          if (parent instanceof HTMLDetailsElement) parent.open = true;
        }
        summary.parentElement!.querySelector("button")!.click();
      });
      await browser.waitUntil(async () =>
        browser.execute(() =>
          [...document.querySelectorAll("summary")].some(
            (element) =>
              element.textContent === "E2E Review" &&
              /停用|Disable/.test(
                element.parentElement?.querySelector("button")?.textContent ?? "",
              ),
          ),
        ),
      );
      // 旧窗口保持编辑。第二个真实 Host 首次写入后，旧表单不应有权清除这条新凭据。
      const key = () => $('input[name="enterprise-model"]');
      const action = async (label: string) => {
        await browser.waitUntil(async () =>
          browser.execute((text) => {
            const button = [...document.querySelectorAll("details button")].find(
              (item) =>
                item instanceof HTMLButtonElement &&
                !item.disabled &&
                item.textContent?.trim() === text,
            );
            if (!(button instanceof HTMLButtonElement)) return false;
            button.click();
            return true;
          }, label),
        );
      };
      const add = "填写 API Key";
      const remove = "清除本机密钥";
      const first = await browser.getWindowHandle();
      await action(add);
      await key().setValue("fixture-draft");
      const second = await openSubagentHostWindow();
      try {
        await pinE2ELocale("zh-CN");
        await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 30000 });
        await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "enterprise"));
        await action(add);
        await key().setValue("fixture-other-host");
        await action("保存");
        await key().waitForExist({ reverse: true });
        await browser.switchToWindow(first);
        await action(remove);
        await browser.waitUntil(async () =>
          /资源已变化|Resources have changed/.test(await $('[role="alert"]').getText()),
        );
        await action("重新读取模型");
        await action("更换 API Key");
        expect(await key().getValue()).toBe("");
        await action(remove);
        await key().waitForExist({ reverse: true });
        await action(add);
      } finally {
        await browser.electron.execute(
          (electron, id) => electron.BrowserWindow.fromId(id)?.close(),
          second.windowId,
        );
        await browser.switchToWindow(first);
      }
      // 仅在隔离 HOME 中移开测试凭据，用同名空目录模拟整库读取失败，原件不作改写。
      const home = resolveE2EHomeDir();
      if (!isIsolatedE2EHomeDir(home)) throw new Error("企业凭据夹具需要隔离 HOME");
      const root = join(resolveE2EStorageRoot(home), "v2");
      const file = join(root, "credentials.json");
      const backup = await mkdtemp(join(root, "enterprise-e2e-"));
      const saved = join(backup, "store");
      await key().setValue("fixture-discarded");
      await rename(file, saved);
      try {
        await mkdir(file);
        try {
          await browser.waitUntil(async () =>
            browser.execute(() => document.body.innerText.includes("无法使用本机凭据存储")),
          );
          await key().waitForExist({ reverse: true });
          await action("重新读取模型");
          expect(await key().isExisting()).toBe(false);
        } finally {
          await rmdir(file);
        }
      } finally {
        await rename(saved, file);
        await rmdir(backup);
      }
      await action(add);
      expect(await key().getValue()).toBe("");
      await clickTestIdByDom("enterprise-disconnect");
      const confirmation = $('[role="dialog"]:has([data-testid="enterprise-confirm-disconnect"])');
      await confirmation.waitForDisplayed();
      const { width } = await confirmation.getSize();
      const viewport = await browser.execute(() => window.innerWidth);
      if (viewport >= 800) expect(width).toBeLessThan(viewport * 0.8);
      await clickTestIdByDom("enterprise-confirm-disconnect");
      await source().waitForDisplayed();
      await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it("停用企业依赖时保留各项开关，恢复时尊重单独停用的选择", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    const home = resolveE2EHomeDir();
    if (!isIsolatedE2EHomeDir(home)) throw new Error("企业技能夹具需要隔离 HOME");
    const root = join(resolveE2EStorageRoot(home), "v2");
    const items = ["base", "client", "consumer"].map((id, index, ids) => ({
      id,
      name: id,
      version: "1",
      downloadUrl: "./demo.zip",
      sha256: "a".repeat(64),
      dependencies: index ? [ids[index - 1]!] : [],
    }));
    for (const item of items) {
      const dir = enterpriseSkillDirectory(root, item);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), "---\nname: demo\ndescription: E2E demo\n---\nDemo");
    }
    await writeFile(
      enterpriseCurrentPath(root),
      JSON.stringify({
        id: "org",
        name: "Org",
        revision: "1",
        generation: "1",
        url: "https://example.invalid/",
        connectionId: "test",
        resources: { skills: { items } },
        installedSkills: items.map((item) => item.id),
      }),
    );
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "skill"));
    const scope = $('[data-testid="plugin-settings-scope-trigger"]');
    await scope.waitForDisplayed();
    if ((await scope.getAttribute("data-plugin-scope-key")) !== "user") {
      await scope.click();
      await clickTestIdByDom("plugin-settings-scope-user-option");
    }
    const row = (id: string) => $(`[data-enterprise-skill="${id}"]`);
    const toggle = (id: string) => row(id).$('[role="switch"]');
    const paused = async (id: string) =>
      /依赖已停用|Dependency disabled/.test(await row(id).getText());
    await row("base").waitForDisplayed();
    await toggle("base").click();
    await browser.waitUntil(async () => (await paused("client")) && (await paused("consumer")));
    expect(await toggle("consumer").getAttribute("aria-checked")).toBe("true");
    await toggle("consumer").click();
    await browser.waitUntil(
      async () => (await toggle("consumer").getAttribute("aria-checked")) === "false",
    );
    await toggle("base").click();
    await browser.waitUntil(async () => !(await paused("client")));
    expect(await toggle("client").getAttribute("aria-checked")).toBe("true");
    expect(await toggle("consumer").getAttribute("aria-checked")).toBe("false");
  });
});
