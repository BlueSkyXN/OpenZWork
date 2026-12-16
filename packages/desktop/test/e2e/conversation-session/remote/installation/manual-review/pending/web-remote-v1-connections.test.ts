import {
  openRemoteControlSettings,
  leaveRemoteControlSettings,
} from "#e2e/helpers/web-remote-control-settings";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve, extname, sep } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { createLocalPairingRelay } from "../../../../../helpers/local-pairing-relay.js";
import { openMobilePairingPage } from "../../../../../helpers/mobile-pairing.js";
import { skipOccupationOnboardingIfPresent } from "../../../../../helpers/occupation-onboarding.js";
import type { WebRemoteControlStatus, IPlatformService } from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import {
  callHandoffHost,
  installHandoffRpcProbe,
  restoreHandoffProbes,
} from "../../../../../helpers/remote-project-handoff-probe.js";
import { resolveE2EStorageRoot } from "../../../../../helpers/e2e-runtime-paths.js";
import {
  setCurrentRendererViewport,
  clearCurrentRendererViewport,
} from "../../../../../helpers/renderer-viewport.js";
import {
  selectV4TaskById,
  waitForV4ConversationState,
} from "../../../../../helpers/v4-conversation.js";

const artifacts = resolve(process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/v1-connections");
let mobile: Browser | undefined;
const closes: Array<() => Promise<unknown>> = [];

async function status() {
  return JSON.parse(
    await browser.execute(async () => {
      const result = await (
        window as unknown as { zcode: IPlatformService }
      ).zcode.getWebRemoteControlStatus();
      // 配对链接只经临时 loopback 接收器传递，不进入 WebDriver 返回值和日志。
      return JSON.stringify({
        status: result.status,
        mobileConnected: result.mobileConnected,
        mode: result.connection?.mode,
      });
    }),
  ) as Pick<WebRemoteControlStatus, "status" | "mobileConnected"> & { mode?: string };
}
async function clickButton(pattern: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (text) =>
          Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[data-testid="remote-control-settings"] button',
            ),
          ).some((item) => new RegExp(text).test(item.innerText.trim()) && !item.disabled),
        pattern,
      ),
    { timeout: 10_000 },
  );
  await browser.execute((text) => {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="remote-control-settings"] button',
      ),
    ).find((item) => new RegExp(text).test(item.innerText.trim()));
    if (!button || button.disabled) throw new Error("Remote control action unavailable");
    button.click();
  }, pattern);
}
async function openSettings() {
  await skipOccupationOnboardingIfPresent();
  await showRemoteSettings();
  await $('[data-testid="web-remote-start"]').waitForEnabled({ timeout: 10_000 });
}
async function ensureSidebarOpen() {
  // 窄屏布局会收起工作区侧栏；恢复视口后通过真实按钮展开，再访问设置与任务。
  if (!(await $('[data-testid="task-settings-button"]').isDisplayed())) {
    await $('button[aria-label="Toggle sidebar"], button[aria-label="切换侧边栏"]').click();
    await $('[data-testid="task-settings-button"]').waitForDisplayed();
  }
}
async function showRemoteSettings() {
  if (!(await $('[data-testid="settings-page"]').isExisting())) await ensureSidebarOpen();
  await openRemoteControlSettings();
}
async function pairingLink(): Promise<string> {
  let receive!: (url: string) => void;
  const pairing = new Promise<string>((done) => {
    receive = done;
  });
  const receiver = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    if (request.method === "OPTIONS") {
      response.end();
      return;
    }
    let link = "";
    for await (const chunk of request) link += String(chunk);
    receive(link);
    response.end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("Pairing receiver unavailable");
  try {
    await browser.execute((port) => {
      const original = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async (link) => {
        navigator.clipboard.writeText = original;
        await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: link });
      };
    }, address.port);
    await clickButton("^(复制链接|Copy link)$");
    return await pairing;
  } finally {
    receiver.closeAllConnections();
    await new Promise<void>((done) => receiver.close(() => done()));
  }
}
async function maskedDesktopScreenshot(name: string) {
  await browser.execute(() => {
    for (const image of document.querySelectorAll<HTMLImageElement>(
      '[data-testid="web-remote-control-scan-card"] img',
    ))
      image.style.visibility = "hidden";
  });
  try {
    await browser.saveScreenshot(join(artifacts, name));
  } finally {
    await browser.execute(() => {
      for (const image of document.querySelectorAll<HTMLImageElement>(
        '[data-testid="web-remote-control-scan-card"] img',
      ))
        image.style.visibility = "";
    });
  }
}

async function runningProfileIds() {
  return browser.execute(async () => {
    const result = await (
      window as unknown as { zcode: IPlatformService }
    ).zcode.getWebRemoteControlStatus();
    return (result.instances ?? []).map((instance) => instance.profileId ?? "default");
  });
}

describe("E2E_V1_CONNECTIONS", () => {
  before(async () => {
    await mkdir(artifacts, { recursive: true });
    mobile = await chromium.launch({
      channel: "chrome",
      headless: true,
      args: ["--host-resolver-rules=MAP openzwork.test 127.0.0.1", "--no-proxy-server"],
    });
  });
  afterEach(async () => {
    await clearCurrentRendererViewport();
    await browser.execute(async () => {
      await (window as unknown as { zcode: IPlatformService }).zcode.stopWebRemoteControl();
    });
  });
  after(async () => {
    await browser
      .execute(async () => {
        await (window as unknown as { zcode: IPlatformService }).zcode.stopWebRemoteControl();
      })
      .catch(() => {});
    await mobile?.close();
    for (const close of closes.reverse()) await close();
  });
  it("V1-01: mode guidance in both languages, themes and viewport sizes", async function () {
    this.timeout(120_000);
    await openSettings();
    const layouts: Array<{ width: number; locale: string; theme: string; mode: string }> = [];
    try {
      for (const width of [1400, 390]) {
        await setCurrentRendererViewport(width, 844);
        for (const locale of ["zh-CN", "en-US"]) {
          for (const theme of ["zai-light", "zai-dark"]) {
            await browser.execute(
              (locale, theme) => {
                const actions = (
                  window as unknown as {
                    __testActions: {
                      setLocale(value: string): void;
                      setTheme(value: string): void;
                    };
                  }
                ).__testActions;
                actions.setLocale(locale);
                actions.setTheme(theme);
              },
              locale,
              theme,
            );
            await browser.waitUntil(() =>
              browser.execute(
                (theme) => document.documentElement.classList.contains("theme-" + theme),
                theme,
              ),
            );
            for (const mode of ["direct", "self-hosted"]) {
              await $(`[data-testid="web-remote-mode-${mode}"]`).click();
              const help = $('[data-testid="web-remote-mode-help"]');
              await help.waitForDisplayed();
              const content = await help.getText();
              expect(content).toContain(mode === "direct" ? "OpenZWork" : "V1");
              expect(
                await browser.execute(() => {
                  const card = document.querySelector<HTMLElement>(
                    '[data-testid="web-remote-control-scan-card"]',
                  )!;
                  return card.scrollWidth <= card.clientWidth + 1;
                }),
              ).toBe(true);
              expect((await status()).status).toBe("idle");
              layouts.push({ width, locale, theme, mode });
              await browser.saveScreenshot(
                join(artifacts, `mode-${mode}-${width}-${locale}-${theme}.png`),
              );
            }
          }
        }
      }
      await writeFile(join(artifacts, "mode-layouts.json"), JSON.stringify(layouts, null, 2));
    } finally {
      await clearCurrentRendererViewport();
      await browser.execute(() => {
        const actions = (
          window as unknown as {
            __testActions: { setLocale(value: string): void; setTheme(value: string): void };
          }
        ).__testActions;
        actions.setLocale("en-US");
        actions.setTheme("zai-light");
      });
      await $('[data-testid="web-remote-mode-direct"]').click();
    }
  });
  it("V1-01/02/04/07: HTTP entry, pairing, task draft and stop", async function () {
    this.timeout(180_000);
    await openSettings();
    expect((await status()).status).toBe("idle");
    expect(
      await $(
        'button[aria-label="移动端远程控制"], button[aria-label="Mobile remote control"]',
      ).isExisting(),
    ).toBe(false);
    await $('[data-testid="web-remote-control-open-bots"]').click();
    await $('[data-testid="bots-settings"]').waitForDisplayed();
    expect(await $('[role="dialog"]').isExisting()).toBe(false);
    await $('[data-testid="settings-breadcrumb-section"]').click();
    await $('[data-testid="remote-control-settings"]').waitForDisplayed();
    expect(await $('[data-testid="web-remote-mode-official"]').isExisting()).toBe(false);
    expect((await status()).status).toBe("idle");
    await $('[data-testid="web-remote-mode-self-hosted"]').click();
    expect(await $('[data-testid="web-remote-relay-url"]').isDisplayed()).toBe(true);
    await $('[data-testid="web-remote-mode-direct"]').click();
    await $('[data-testid="web-remote-listen-host"]').setValue("127.0.0.1");
    await $('[data-testid="web-remote-start"]').click();
    await browser.waitUntil(async () => (await status()).status === "running", { timeout: 35_000 });
    const pairing = new URL(await pairingLink());
    await leaveRemoteControlSettings();
    expect((await status()).status).toBe("running");
    await showRemoteSettings();
    const loopbackUrl = pairing.origin;
    pairing.hostname = "openzwork.test";
    const context = await mobile!.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    await page.goto(pairing.origin);
    await page.getByRole("textbox").waitFor();
    expect(await page.evaluate(() => isSecureContext)).toBe(false);
    expect(await page.evaluate(() => Boolean(globalThis.crypto?.subtle))).toBe(false);
    await page.screenshot({ path: join(artifacts, "http-entry.png") });
    await page.getByRole("textbox").fill(pairing.toString());
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await browser.waitUntil(async () => (await status()).mobileConnected === true, {
      timeout: 30_000,
    });
    await openMobilePairingPage(page, pairing.toString(), {
      artifactDir: artifacts,
      caseMarker: "E2E_V1_CONNECTIONS",
      phase: "direct",
      readySelector: '[data-testid="virtual-project-new-task"]',
    });
    await browser.waitUntil(async () => (await status()).mobileConnected === true);
    await page.getByTestId("virtual-project-new-task").click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    await page.getByTestId("v4-composer-input").fill("E2E_V1_HTTP_DRAFT");
    expect(await page.getByTestId("v4-composer-input").innerText()).toContain("E2E_V1_HTTP_DRAFT");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: join(artifacts, "http-mobile-draft.png") });
    await maskedDesktopScreenshot("direct-connected.png");
    await clickButton("^(关闭远程控制|停止|Stop.*)$");
    await browser.waitUntil(async () => (await status()).status === "idle");
    await expect(fetch(loopbackUrl)).rejects.toThrow();
    await context.close();
    await writeFile(
      join(artifacts, "direct-result.json"),
      JSON.stringify({ insecureHttp: true, paired: true, draft: true, portClosed: true }),
    );
  });

  it("V1-04: two access profiles can run together and stopping one keeps the other", async function () {
    this.timeout(120_000);
    await openSettings();
    await $('[data-testid="web-remote-start"]').click();
    await browser.waitUntil(async () => (await runningProfileIds()).length === 1, {
      timeout: 35_000,
    });
    const firstProfileId = (await runningProfileIds())[0]!;

    await $('[data-testid="web-remote-add-profile"]').click();
    await $('[data-testid="web-remote-profile-name"]').setValue("Second access");
    await $('[data-testid="web-remote-start"]').click();
    await browser.waitUntil(async () => (await runningProfileIds()).length === 2, {
      timeout: 35_000,
    });
    const secondProfileId = (await runningProfileIds()).find((id) => id !== firstProfileId)!;

    await $(`[data-testid="web-remote-profile-${firstProfileId}"]`).click();
    await clickButton("^(关闭远程控制|停止|Stop.*)$");
    await browser.waitUntil(async () => (await runningProfileIds()).join("\n") === secondProfileId);
    await maskedDesktopScreenshot("two-access-profiles-one-running.png");
    await writeFile(
      join(artifacts, "two-access-profiles.json"),
      JSON.stringify({ firstProfileId, remainingProfileId: secondProfileId }),
    );
  });
  it("V1-MA-02: starting from an old settings list preserves a separately added profile", async function () {
    this.timeout(120_000);
    await openSettings();
    // 设置页已经载入；独立 IPC 写入模拟另一个窗口新增档案，保留当前 UI 的旧草稿。
    const profileId = "e2e-other-window";
    await browser.execute(async (profileId) => {
      const platform = (window as unknown as { zcode: IPlatformService }).zcode;
      const [current] = await platform.getWebRemoteControlConnections!();
      await platform.updateWebRemoteControlConnectionProfile!({
        kind: "upsert",
        profile: { ...current!, profileId, name: "E2E_OTHER_WINDOW" },
      });
    }, profileId);
    try {
      await $('[data-testid="web-remote-start"]').click();
      await browser.waitUntil(async () => (await runningProfileIds()).length === 1, {
        timeout: 35_000,
      });
      const savedIds = await browser.execute(async () =>
        (
          await (window as unknown as { zcode: IPlatformService }).zcode
            .getWebRemoteControlConnections!()
        ).map((profile) => profile.profileId),
      );
      expect(savedIds).toContain(profileId);
      await writeFile(
        join(artifacts, "stale-profile-start.json"),
        JSON.stringify({ preservedOtherProfile: true }),
      );
    } finally {
      await browser.execute(async (profileId) => {
        await (window as unknown as { zcode: IPlatformService }).zcode
          .updateWebRemoteControlConnectionProfile!({ kind: "remove", profileId });
      }, profileId);
    }
  });
  it("V1-05/06/08: self-hosted V1 relay with a separately hosted page", async function () {
    this.timeout(150_000);
    const relay = await createLocalPairingRelay();
    closes.push(relay.close);
    const root = resolve("out/web-remote");
    const assets = createServer((request, response) => {
      void (async () => {
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        const relative =
          pathname === "/remote/" || pathname === "/remote"
            ? "index.html"
            : pathname.replace(/^\/remote\//, "");
        const file = resolve(root, relative);
        if (!file.startsWith(root + sep)) {
          response.writeHead(404).end();
          return;
        }
        const mime: Record<string, string> = {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
          ".woff2": "font/woff2",
        };
        response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream");
        response.end(await readFile(file));
      })().catch(() => response.writeHead(404).end());
    });
    assets.listen(0, "127.0.0.1");
    await once(assets, "listening");
    const address = assets.address();
    if (!address || typeof address === "string") throw new Error("Static fixture unavailable");
    closes.push(async () => {
      assets.closeAllConnections();
      await new Promise<void>((done) => assets.close(() => done()));
    });
    await openSettings();
    await $('[data-testid="web-remote-mode-self-hosted"]').click();
    await $('[data-testid="web-remote-relay-url"]').setValue(relay.wsUrl);
    await $('[data-testid="web-remote-page-url"]').setValue(
      `http://127.0.0.1:${address.port}/remote/`,
    );
    await $('[data-testid="web-remote-start"]').click();
    await browser.waitUntil(async () => (await status()).status === "running", { timeout: 35_000 });
    const link = await pairingLink();
    expect(new URL(link).searchParams.get("relay")).toBe(relay.wsUrl);
    const context = await mobile!.newContext({
      viewport: { width: 1280, height: 900 },
      locale: "en-US",
    });
    const page = await context.newPage();
    await openMobilePairingPage(page, link, {
      artifactDir: artifacts,
      caseMarker: "E2E_V1_CONNECTIONS",
      phase: "self-hosted",
      readySelector: '[data-testid="virtual-project-new-task"]',
    });
    await browser.waitUntil(async () => (await status()).mobileConnected === true);
    expect((await status()).mode).toBe("self-hosted");
    await page.screenshot({ path: join(artifacts, "self-hosted-mobile.png") });
    await maskedDesktopScreenshot("self-hosted-connected.png");
    await clickButton("^(关闭远程控制|停止|Stop.*)$");
    await context.close();
  });
  it("TPM01/02/03: historical tasks move between projects through desktop and touch menus", async function () {
    this.timeout(180_000);
    await skipOccupationOnboardingIfPresent();
    await leaveRemoteControlSettings();
    await ensureSidebarOpen();
    await restoreHandoffProbes();
    await installHandoffRpcProbe();
    const taskId = "sess_e2e_v1_closed";
    const cwd = join(resolveE2EStorageRoot(), "workspace/closed-history");
    const otherPath = join(resolveE2EStorageRoot(), "workspace/move-target");
    await mkdir(otherPath, { recursive: true });
    const createProject = (name: string, roots: string[]) =>
      callHandoffHost<VirtualProject>(ServiceChannels.Project, "saveProject", [{ name, roots }]);
    const first = await createProject("E2E_TASK_MOVE_A", [cwd]);
    const second = await createProject("E2E_TASK_MOVE_B", [otherPath]);
    const emptyTarget = await createProject("E2E_TASK_MOVE_EMPTY", []);
    await browser.execute(() => {
      const actions = (
        window as unknown as {
          __testActions: { setLocale(value: string): void; setTheme(value: string): void };
        }
      ).__testActions;
      actions.setLocale("zh-CN");
      actions.setTheme("zai-light");
    });
    await selectV4TaskById(taskId, 30_000);
    const readTask = () => {
      const db = new DatabaseSync(join(resolveE2EStorageRoot(), "v2/tasks-index.sqlite"), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            "SELECT task_id,workspace_key,root_path,project_id,cli_created_at,cli_updated_at,pinned,archived FROM tasks WHERE task_id=?",
          )
          .get(taskId)!;
      } finally {
        db.close();
      }
    };
    const transcriptHash = () => {
      const db = new DatabaseSync(join(resolveE2EStorageRoot(), "cli/db/db.sqlite"), {
        readOnly: true,
      });
      try {
        return createHash("sha256")
          .update(
            JSON.stringify([
              db.prepare("SELECT * FROM message WHERE session_id=? ORDER BY id").all(taskId),
              db.prepare("SELECT * FROM part WHERE session_id=? ORDER BY id").all(taskId),
            ]),
          )
          .digest("hex");
      } finally {
        db.close();
      }
    };
    const original = readTask();
    const originalTranscript = transcriptHash();
    expect(original.project_id).toBeNull();
    const row = () => $(`[data-testid="task-item-${taskId}"]`);
    const reveal = async (projectId?: string) => {
      if (projectId) {
        // 归属已落库时列表可能还在刷新。按项目实际展开状态操作，避免把已展开的目标折叠。
        const project = `[data-project-id="${projectId}"]`;
        const toggle = $(`${project} [data-testid="virtual-project-toggle"]`);
        await toggle.waitForDisplayed();
        if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
        await $(`${project} [data-testid="task-item-${taskId}"]`).waitForDisplayed({
          timeout: 15_000,
        });
        return;
      }
      await row().waitForDisplayed({ timeout: 15_000 });
    };
    const choose = async (targetId: string) => {
      // 项目展开期间行仍在移动；等原 Collapsible 动效结束，再由 WebDriver 按稳定位置右键。
      await browser.execute(async (id) => {
        const item = document.querySelector(`[data-testid="task-item-${id}"]`);
        const scope = item?.closest("[data-project-id]") ?? item;
        const animations =
          scope
            ?.getAnimations({ subtree: true })
            .filter((animation) => animation.effect?.getTiming().iterations !== Infinity) ?? [];
        await Promise.all(animations.map((animation) => animation.finished.catch(() => {})));
      }, taskId);
      await browser.execute(() => {
        const target = window as unknown as { __projectMoveProbe: unknown[] };
        target.__projectMoveProbe = [];
        for (const name of ["pointerdown", "contextmenu"])
          document.addEventListener(
            name,
            (event) => {
              const element = event.target as HTMLElement;
              target.__projectMoveProbe.push({
                type: name,
                tag: element.tagName,
                testId: element.getAttribute("data-testid"),
                row: element.closest("li")?.getAttribute("data-testid"),
                x: (event as MouseEvent).clientX,
                y: (event as MouseEvent).clientY,
              });
            },
            { once: true, capture: true },
          );
      });
      await row().click({ button: "right" });
      const menu = $('[data-testid="task-project-move-menu"]');
      try {
        await menu.waitForDisplayed();
      } catch (cause) {
        await browser.saveScreenshot(join(artifacts, "task-project-menu-failed.png"));
        const details = await browser.execute(() => ({
          events: (window as unknown as { __projectMoveProbe: unknown[] }).__projectMoveProbe,
          pointerEvents: getComputedStyle(document.body).pointerEvents,
          menus: [...document.querySelectorAll('[data-slot="context-menu-content"]')].map(
            (element) => ({
              text: element.textContent,
              rect: element.getBoundingClientRect().toJSON(),
            }),
          ),
        }));
        await writeFile(join(artifacts, "task-project-menu-failed.json"), JSON.stringify(details));
        throw cause;
      }
      // 菜单入场时悬停命中的目标可能随动画变化，子菜单刚挂载就被关闭。按真实点击展开。
      await menu.click();
      const target = $(`[data-task-project-target="${targetId}"]`);
      await target.waitForDisplayed();
      await target.click();
    };
    await reveal();
    await choose(first.id);
    await browser.waitUntil(() => readTask().project_id === first.id);
    await reveal(first.id);
    await expect(
      $(`[data-project-id="${first.id}"] [data-testid="task-item-${taskId}"]`),
    ).toBeDisplayed();
    await choose(second.id);
    await $('[data-testid="task-project-move-confirm"]').waitForDisplayed();
    await browser.saveScreenshot(join(artifacts, "task-project-move-confirm.png"));
    await browser.keys("Escape");
    expect(readTask().project_id).toBe(first.id);
    let projects = await callHandoffHost<VirtualProject[]>(ServiceChannels.Project, "readProjects");
    expect(
      projects.find((project) => project.id === second.id)!.roots.map((root) => root.rootPath),
    ).toEqual([otherPath]);
    await choose(second.id);
    await $('[data-testid="task-project-move-confirm"]').waitForDisplayed();
    await $('[data-testid="confirm-dialog-confirm"]').click();
    await browser.waitUntil(() => readTask().project_id === second.id);
    await reveal(second.id);
    projects = await callHandoffHost<VirtualProject[]>(ServiceChannels.Project, "readProjects");
    const target = projects.find((project) => project.id === second.id)!;
    expect(target.roots.map((root) => root.rootPath)).toEqual([otherPath, cwd]);
    expect(target.roots.find((root) => root.isPrimary)?.rootPath).toBe(otherPath);
    expect(readTask()).toEqual({ ...original, project_id: second.id });
    expect(transcriptHash()).toBe(originalTranscript);
    await browser.saveScreenshot(join(artifacts, "task-project-move-desktop.png"));

    await $('[data-testid="sidebar-view-menu"]').click();
    await $('[data-testid="sidebar-view-grouped"]').click();
    await reveal();
    await choose(emptyTarget.id);
    await $('[data-testid="task-project-move-confirm"]').waitForDisplayed();
    await $('[data-testid="confirm-dialog-confirm"]').click();
    await browser.waitUntil(() => readTask().project_id === emptyTarget.id);
    projects = await callHandoffHost<VirtualProject[]>(ServiceChannels.Project, "readProjects");
    expect(projects.find((project) => project.id === emptyTarget.id)!.roots).toEqual([
      { rootPath: cwd, position: 0, isPrimary: true },
    ]);
    await waitForV4ConversationState(
      (state) => state.taskId === taskId,
      "项目移动改变了当前会话",
      15_000,
    );
    await $('[data-testid="sidebar-view-menu"]').click();
    await $('[data-testid="sidebar-view-projects"]').click();

    await openSettings();
    await $('[data-testid="web-remote-mode-direct"]').click();
    await $('[data-testid="web-remote-listen-host"]').setValue("127.0.0.1");
    await $('[data-testid="web-remote-start"]').click();
    await browser.waitUntil(async () => (await status()).status === "running", { timeout: 35_000 });
    const link = new URL(await pairingLink());
    link.hostname = "openzwork.test";
    const context = await mobile!.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    try {
      await openMobilePairingPage(page, link.toString(), {
        artifactDir: artifacts,
        caseMarker: "E2E_V1_CONNECTIONS",
        phase: "project-move",
        readySelector: '[data-testid="virtual-project-new-task"]',
      });
      const mobileRow = page.getByTestId(`task-item-${taskId}`);
      const toggle = page.locator(
        `[data-project-id="${emptyTarget.id}"] [data-testid="virtual-project-toggle"]`,
      );
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.tap();
      await mobileRow.waitFor();
      const bounds = await mobileRow.boundingBox();
      if (!bounds) throw new Error("Mobile task row is not visible");
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }],
      });
      try {
        await page.getByTestId("task-project-move-menu").waitFor({ timeout: 5_000 });
      } finally {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
      // 长按后继续用触摸操作，混用鼠标会在菜单移位时触发 hover 并关闭子菜单。
      await page.getByTestId("task-project-move-menu").tap();
      const targets = page.getByTestId("task-project-move-targets");
      // 子菜单碰撞定位会替换入场动画。等真实目标稳定且能接收点击，再测量最终位置。
      const mobileTarget = targets.locator(`[data-task-project-target="${first.id}"]`);
      await mobileTarget.tap({ trial: true });
      const menuBounds = await targets.boundingBox();
      expect(menuBounds).toBeTruthy();
      expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
      expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(390);
      expect(menuBounds!.y + menuBounds!.height).toBeLessThanOrEqual(844);
      await page.screenshot({ path: join(artifacts, "task-project-move-mobile-menu.png") });
      await mobileTarget.tap();
      await browser.waitUntil(() => readTask().project_id === first.id);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(`[data-project-id="${first.id}"]`).waitFor();
      expect(readTask()).toEqual({ ...original, project_id: first.id });
      expect(transcriptHash()).toBe(originalTranscript);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await writeFile(
        join(artifacts, "task-project-move-result.json"),
        JSON.stringify({
          desktopMove: true,
          cancelPreserved: true,
          addedRoot: true,
          primaryRootPreserved: true,
          touchMove: true,
          reloadPreserved: true,
          transcriptPreserved: true,
        }),
      );
    } finally {
      await context.close();
    }
  });
});
