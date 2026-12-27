import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer, normalizePath } from "vite";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const fixture = normalizePath(
  fileURLToPath(new URL("./short-viewport-openzwork.fixture.tsx", import.meta.url)),
);
let vite, server, origin, browser, artifacts;

before(async () => {
  const dir = join(root, "local", "short-viewport");
  await mkdir(dir, { recursive: true });
  artifacts = await mkdtemp(join(dir, "run-"));
  console.log(artifacts);
  vite = await createServer({
    root: join(root, "packages/web"),
    logLevel: "error",
    cacheDir: join(artifacts, "vite-cache"),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { entries: ["index.html", fixture] },
  });
  server = createHttpServer(async (req, res) => {
    if (!req.url.startsWith("/models?")) return vite.middlewares(req, res);
    res.setHeader("Content-Type", "text/html");
    res.end(
      await vite.transformIndexHtml(
        req.url,
        `<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/@fs/${fixture}"></script></body></html>`,
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch(
    process.env.CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROME_EXECUTABLE_PATH, headless: true }
      : { channel: "chrome", headless: true },
  );
});
after(async () => {
  server?.close();
  await Promise.all([browser?.close(), vite?.close()]);
});

// 在点击前检查真实可见区域，避免自动滚动把视口外的按钮带回来。
async function inView(locator) {
  const bounds = await locator.evaluate((el) => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return {
      top,
      bottom,
      left,
      right,
      width: innerWidth,
      height: innerHeight,
      hit: el.contains(hit),
    };
  });
  const { top, bottom, left, right, width, height } = bounds;
  assert.ok(
    bounds.hit && top >= 0 && bottom <= height && left >= 0 && right <= width,
    JSON.stringify(bounds),
  );
}

for (const [width, height, query] of [
  [740, 360, ""],
  [844, 390, "dark&en&truncated"],
  [390, 420, "truncated"],
  [480, 640, "desktop&dark"],
]) {
  test("MD07 模型勾选后缩小窗口 " + width, async (t) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    t.after(() => page.close());
    await page.goto(origin + "/models?" + query);
    const dialog = page.getByRole("dialog");
    const first = page.getByRole("checkbox", { name: "example-0", exact: true });
    await first.press("Space");
    await page.setViewportSize({ width, height });
    const add = page.getByTestId("provider-model-discovery-add");
    await page.screenshot({
      path: join(artifacts, "models-" + width + ".png"),
      animations: "disabled",
    });
    await inView(add);
    await inView(dialog.locator('[data-slot="dialog-footer"] button').first());
    await inView(dialog.locator('[data-slot="dialog-close"]'));
    const last = page.getByRole("checkbox", { name: "example-34" });
    for (let i = 1; i < 35; i++) await page.keyboard.press("Tab");
    assert.ok(await last.evaluate((el) => el === document.activeElement));
    await inView(last);
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(await add.evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("output").innerText(), "example-0,example-34");
  });
}

for (const locale of ["zh-CN", "en-US"]) {
  test("V1-UI-01 扫码页出错后仍能滚动并重试 " + locale, async (t) => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 420 },
      locale,
      hasTouch: true,
      isMobile: true,
    });
    t.after(() => page.close());
    await page.addInitScript(
      (theme) => localStorage.setItem("zcode-theme", theme),
      locale === "zh-CN" ? "zai-light" : "zai-dark",
    );
    await page.goto(origin + "/remote/v4");
    const field = page.getByRole("textbox");
    const connect = page.getByRole("button");
    await field.fill("invalid");
    await connect.tap();
    await page.getByRole("alert").waitFor();
    await inView(connect);
    await page.setViewportSize({ width: 390, height: 300 });
    await page.mouse.move(10, 150);
    await page.mouse.wheel(0, 600);
    try {
      await page.waitForFunction(
        () => document.querySelector("form button").getBoundingClientRect().bottom <= innerHeight,
        undefined,
        { timeout: 3000 },
      );
    } finally {
      await page.screenshot({ path: join(artifacts, "scan-" + locale + ".png") });
    }
    await inView(connect);
    await inView(page.getByRole("alert"));
    await page.keyboard.press("Shift+Tab");
    assert.ok(await field.evaluate((el) => el === document.activeElement));
    await page.keyboard.type("-again");
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.keyboard.press("Tab");
    assert.ok(await connect.evaluate((el) => el === document.activeElement));
    await inView(connect);
    await page.keyboard.press("Enter");
    await page.getByRole("alert").waitFor();
  });
}
