import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/otel-export.fixture.tsx";
const artifacts = join(root, "local", "otel", "output", "playwright");
const received = [];
let server, browser, origin, service, data;
before(async () => {
  data = await mkdtemp(join(tmpdir(), "oz-otel-ui-"));
  await mkdir(artifacts, { recursive: true });
  server = await createServer({
    root,
    configFile: false,
    resolve: { alias: { "@": root + "packages/ui/src" } },
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    optimizeDeps: { entries: [entry.slice(1)] },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "otel-export-fixture",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (req.url.startsWith("/fixture?")) {
              res.setHeader("content-type", "text/html");
              res.end(
                await vite.transformIndexHtml(
                  req.url,
                  '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="' +
                    entry +
                    '"></script></body></html>',
                ),
              );
              return;
            }
            if (req.url.startsWith("/collector/v1/")) {
              received.push(req.url);
              res.setHeader("content-type", "application/json");
              res.end("{}");
              return;
            }
            if (!req.url.startsWith("/otel-fixture/")) return next();
            const method = req.url.split("/").at(-1);
            if (!["save", "getState", "testConnection"].includes(method)) return next();
            try {
              const chunks = [];
              for await (const chunk of req) chunks.push(chunk);
              const value = await service[method](JSON.parse(Buffer.concat(chunks).toString()));
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(value));
            } catch (error) {
              res.statusCode = 400;
              res.end(error.message);
            }
          });
        },
      },
    ],
  });
  const { createOtelExportService } = await server.ssrLoadModule(
    "/packages/services/src/otel-export/node.ts",
  );
  const secrets = new Map();
  service = createOtelExportService({
    root: data,
    fetch,
    credentials: {
      loadMany: async (keys) => Object.fromEntries(keys.map((k) => [k, secrets.get(k) ?? null])),
      updateMany: async (changes) => {
        for (const [k, v] of Object.entries(changes)) secrets.set(k, v);
        return true;
      },
    },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
after(async () => {
  await browser?.close();
  await server?.close();
  if (data) await rm(data, { recursive: true, force: true });
});

test("OT-06 配置、校验、试连、放弃草稿、保存与关闭", async () => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(12000);
  try {
    await page.goto(origin + "fixture?theme=light");
    const row = page.locator('[data-settings-search-id="settings.otel"]');
    const open = () => row.getByRole("button").click();
    await open();
    const dialog = page.getByRole("dialog");
    const endpoint = dialog.getByLabel("接收地址", { exact: true });
    const enabled = dialog.getByRole("switch", { name: "启用导出" });
    assert.equal(await enabled.getAttribute("aria-checked"), "false");
    await enabled.click();
    await endpoint.fill("http://example.invalid");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    assert.equal((await service.getState()).config.enabled, false);
    await endpoint.fill(origin + "collector/");
    await dialog.getByLabel("Bearer 令牌", { exact: true }).fill("fixture-value");
    await dialog.getByRole("button", { name: "测试连接" }).click();
    await dialog
      .getByText(/测试通过/)
      .first()
      .waitFor();
    assert.deepEqual(received.sort(), ["/collector/v1/metrics", "/collector/v1/traces"]);
    assert.equal((await service.getState()).config.enabled, false);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await open();
    assert.equal(await enabled.getAttribute("aria-checked"), "true");
    assert.equal(await endpoint.inputValue(), origin + "collector");
    assert.equal(await dialog.getByLabel("Bearer 令牌", { exact: true }).inputValue(), "");
    assert.equal((await service.getState()).hasToken, true);
    await dialog.evaluate((el) =>
      Promise.all(el.getAnimations().map((animation) => animation.finished)),
    );
    await page.screenshot({ path: join(artifacts, "settings-light.png") });
    await endpoint.fill("https://new.example.org");
    await dialog.getByText("新地址不会沿用原令牌。").waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await open();
    assert.equal(await endpoint.inputValue(), origin + "collector");
    const current = await service.getState();
    await service.save({
      revision: current.revision,
      config: { ...current.config, serviceName: "another-window" },
    });
    await enabled.click();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.getByRole("alert").getByRole("button", { name: "重新加载" }).click();
    assert.equal(await dialog.getByLabel("服务名称").inputValue(), "another-window");
    assert.equal(await enabled.getAttribute("aria-checked"), "true");
    await dialog.getByRole("button", { name: "移除已存令牌" }).click();
    await enabled.click();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal((await service.getState()).config.enabled, false);
    assert.equal((await service.getState()).hasToken, false);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("OT-06 缺少 URL.parse 时也能读取、编辑和校验接收地址", async () => {
  const current = await service.getState();
  await service.save({
    revision: current.revision,
    config: { ...current.config, endpoint: origin + "collector/" },
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(12000);
  try {
    await page.addInitScript(() => Reflect.deleteProperty(URL, "parse"));
    await page.goto(origin + "fixture?theme=light");
    assert.equal(await page.evaluate(() => typeof URL.parse), "undefined");
    await page.locator('[data-settings-search-id="settings.otel"]').getByRole("button").click();
    const dialog = page.getByRole("dialog");
    const endpoint = dialog.getByLabel("接收地址", { exact: true });
    assert.equal(await endpoint.inputValue(), origin + "collector");
    await endpoint.fill("https://[");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    await endpoint.fill("https://example.org/otlp/");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal((await service.getState()).config.endpoint, "https://example.org/otlp");
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

for (const [theme, locale, width] of [
  ["dark", "en-US", 390],
  ["light", "ru-RU", 360],
  ["dark", "zh-CN", 1200],
]) {
  test("OT-06 " + locale + " " + theme + " " + width + " 键盘与布局", async () => {
    const page = await browser.newPage({ viewport: { width, height: 780 } });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(origin + "fixture?theme=" + theme + "&locale=" + locale);
      const trigger = page.locator('[data-settings-search-id="settings.otel"]').getByRole("button");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("switch").waitFor();
      await dialog.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      );
      await page.evaluate(() => document.fonts.ready);
      assert.equal(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width <= innerWidth,
        ),
        true,
      );
      assert.equal(await dialog.getByRole("checkbox").count(), 4);
      assert.doesNotMatch(await dialog.innerText(), /settings\.otel\./);
      await page.screenshot({ path: join(artifacts, "settings-" + theme + "-" + locale + ".png") });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);
    } finally {
      await page.close();
    }
  });
}
