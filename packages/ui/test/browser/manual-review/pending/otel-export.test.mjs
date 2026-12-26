import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/otel-export.fixture.tsx";
const artifacts = join(root, "local", "otel", "output", "playwright");
const probes = [];
const httpProbes = [];
let server, browser, origin, service, data, sockets;
let saves = 0;
before(async () => {
  data = await mkdtemp(join(tmpdir(), "oz-otel-ui-"));
  await mkdir(artifacts, { recursive: true });
  server = await createServer({
    root,
    configFile: false,
    resolve: { alias: { "@": root + "packages/ui/src" } },
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    optimizeDeps: { entries: [entry.slice(1)], include: ["@radix-ui/react-radio-group"] },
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
            if (req.url.startsWith("/collector/v1/") || req.url.startsWith("/proxy/")) {
              let body = "";
              for await (const chunk of req) body += chunk;
              probes.push({
                path: req.url,
                body,
                project: req.headers["langfuse-project-id"],
                version: req.headers["x-langfuse-ingestion-version"],
                hasAuth: !!req.headers.authorization,
                usesDirectKey:
                  req.headers.authorization ===
                  "Basic " + Buffer.from("project-b:fixture-direct").toString("base64"),
              });
              res.setHeader("content-type", "application/json");
              res.end("{}");
              return;
            }
            next();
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
    // 只有现有回环夹具进入网络。非回环 HTTP 验收只观察 Host 交给 fetch 的合成请求。
    fetch: async (input, init) => {
      const url = new URL(input);
      if (url.origin === new URL(origin).origin) return fetch(input, init);
      httpProbes.push({
        url: url.href,
        body: init.body,
        bearer: init.headers.authorization === "Bearer fixture-http",
        basic:
          init.headers.authorization ===
          "Basic " + Buffer.from("project-b:fixture-http").toString("base64"),
        project: init.headers["langfuse-project-id"],
      });
      return Response.json({});
    },
    credentials: {
      loadMany: async (keys) => Object.fromEntries(keys.map((k) => [k, secrets.get(k) ?? null])),
      updateMany: async (changes) => {
        for (const [k, v] of Object.entries(changes)) secrets.set(k, v);
        return true;
      },
    },
  });
  const { serveOtel } = await server.ssrLoadModule("/packages/client/test/otelWebSocketFixture.ts");
  sockets = new WebSocketServer({ noServer: true });
  server.httpServer.on("upgrade", (request, stream, head) => {
    const url = new URL(request.url, origin);
    if (url.pathname !== "/otel-fixture") return;
    sockets.handleUpgrade(request, stream, head, (socket) => {
      const disconnect = url.searchParams.get("disconnect");
      serveOtel(socket, {
        ...service,
        async save(edit) {
          saves++;
          const state = await service.save(edit);
          if (disconnect === "save") socket.close();
          return state;
        },
      });
    });
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
after(async () => {
  await browser?.close();
  sockets?.close();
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
    assert.deepEqual(probes.map((probe) => probe.path).sort(), [
      "/collector/v1/metrics",
      "/collector/v1/traces",
    ]);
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
    await dialog.getByText(/目标已更改/).waitFor();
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

test("OT-06 普通 Web 保存已提交但回执丢失时，可核对草稿、退出并重新读取", async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const beforeSave = saves;
  try {
    await page.goto(origin + "fixture?disconnect=save");
    const trigger = page.locator('[data-settings-search-id="settings.otel"]').getByRole("button");
    await trigger.click();
    const dialog = page.getByRole("dialog");
    const name = dialog.getByLabel("服务名称");
    await name.fill("pending-receipt");
    const save = dialog.getByRole("button", { name: "保存", exact: true });
    await save.click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /无法确认.*刷新页面/ })
      .waitFor();
    assert.equal(await name.inputValue(), "pending-receipt");
    assert.equal(await save.isEnabled(), true);
    assert.equal(await dialog.getByRole("button", { name: "测试连接" }).isEnabled(), true);
    await dialog.getByRole("button", { name: "取消" }).click();
    await dialog.waitFor({ state: "hidden" });
    await trigger.click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /检查连接.*刷新页面/ })
      .waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await trigger.click();
    assert.equal(await name.inputValue(), "pending-receipt");
    assert.equal(saves, beforeSave + 1);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("OT-07 搜索 Langfuse 与 Collector 定位同一设置行，缺少管理能力时隐藏", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  try {
    for (const mode of ["local", "remote"]) {
      await page.goto(origin + "fixture?search=" + mode);
      await page.getByTestId("settings-search-open").click();
      for (const query of ["langfuse", "Collector"]) {
        await page.getByTestId("settings-search-input").fill(query);
        if (mode === "remote") await page.getByTestId("settings-search-empty").waitFor();
        else await page.locator('[data-settings-search-result="settings.otel"]').waitFor();
      }
    }
  } finally {
    await page.close();
  }
});

test("OT-07 切换目标隔离令牌，直连试连、重开、换项目、停用和切回 Collector", async () => {
  const current = await service.getState();
  const stored = await service.save({
    revision: current.revision,
    config: {
      ...current.config,
      enabled: true,
      endpoint: origin + "collector",
      signals: ["logs"],
      serviceName: "openzwork-agent",
    },
    token: "fixture-collector",
  });
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const count = probes.length;
  try {
    await page.goto(origin + "fixture?theme=light");
    const open = () =>
      page.locator('[data-settings-search-id="settings.otel"]').getByRole("button").click();
    await open();
    const dialog = page.getByRole("dialog");
    const collector = dialog.getByRole("radio", { name: "Collector" });
    const direct = dialog.getByRole("radio", { name: "Langfuse" });
    const enabled = dialog.getByRole("switch");
    const endpoint = dialog.getByLabel("Langfuse 实例地址", { exact: true });
    const project = dialog.getByLabel("项目 ID", { exact: true });
    const secret = dialog.getByLabel("Secret Key", { exact: true });
    const connect = () => dialog.getByRole("button", { name: "测试连接" }).click();
    const save = () => dialog.getByRole("button", { name: "保存", exact: true }).click();
    const close = () => dialog.waitFor({ state: "hidden" });
    const passed = () => dialog.getByText("测试通过").waitFor();
    assert.equal(await collector.isChecked(), true);
    await dialog.getByLabel("Bearer 令牌", { exact: true }).fill("fixture-draft");
    await direct.click();
    assert.equal(await endpoint.inputValue(), "");
    assert.equal(await secret.inputValue(), "");
    assert.equal(await secret.getAttribute("type"), "password");
    assert.equal(await dialog.getByRole("checkbox").count(), 1);
    await endpoint.fill(origin + "proxy/api/public/otel/v1/traces");
    await project.fill("invalid project");
    await connect();
    await dialog.getByRole("alert").filter({ hasText: "项目 ID" }).waitFor();
    await project.fill("project-a");
    await save();
    await dialog.getByRole("alert").filter({ hasText: "Secret Key" }).waitFor();
    await secret.fill("fixture-discard");
    await project.fill("project-b");
    assert.equal(await secret.inputValue(), "");
    await secret.fill("fixture-discard");
    await endpoint.fill(origin + "another");
    assert.equal(await secret.inputValue(), "");
    await connect();
    await dialog.getByRole("alert").filter({ hasText: "Secret Key" }).waitFor();
    await endpoint.fill(origin + "proxy/api/public/otel/v1/traces");
    await secret.fill("fixture-discard");
    await collector.click();
    assert.equal(await dialog.getByLabel("Bearer 令牌", { exact: true }).inputValue(), "");
    assert.equal(await dialog.getByRole("checkbox", { name: "日志" }).isChecked(), true);
    assert.equal(await dialog.getByRole("checkbox", { name: "指标" }).isChecked(), false);
    await direct.click();
    assert.equal(await project.inputValue(), "project-b");
    assert.equal(await secret.inputValue(), "");
    await enabled.click();
    await connect();
    await dialog.getByRole("alert").filter({ hasText: "Secret Key" }).waitFor();
    assert.equal(probes.length, count);
    await enabled.click();
    await secret.fill("fixture-direct");
    await connect();
    await passed();
    assert.deepEqual(probes.slice(count), [
      {
        path: "/proxy/api/public/otel/v1/traces",
        body: "{}",
        project: "project-b",
        version: "4",
        hasAuth: true,
        usesDirectKey: true,
      },
    ]);
    assert.equal((await service.getState()).revision, stored.revision);
    await save();
    await close();
    const saved = await service.getState();
    assert.equal(saved.hasToken, true);
    assert.deepEqual(saved.config.signals, ["traces"]);
    assert.deepEqual(saved.config.langfuse, { projectId: "project-b" });
    assert.equal(saved.config.endpoint, origin + "proxy");
    await page.reload();
    await open();
    assert.equal(await direct.isChecked(), true);
    assert.equal(await secret.inputValue(), "");
    await endpoint.fill(origin + "proxy/api/public/otel");
    await project.fill(" project-b ");
    await connect();
    await passed();
    assert.deepEqual(probes[count + 1], probes[count]);
    await page.screenshot({ path: join(artifacts, "langfuse-saved-light.png") });
    await project.fill("project-c");
    await connect();
    await dialog.getByRole("alert").filter({ hasText: "Secret Key" }).waitFor();
    assert.equal(probes.length, count + 2);
    await project.fill("project-b");
    await dialog.getByRole("button", { name: "移除已存密钥" }).click();
    await save();
    await dialog.getByRole("alert").filter({ hasText: "Secret Key" }).waitFor();
    await dialog.getByRole("button", { name: "保留已存密钥" }).click();
    await enabled.click();
    await save();
    await close();
    assert.equal((await service.getState()).hasToken, true);
    await open();
    await enabled.click();
    await save();
    await close();
    assert.equal((await service.getState()).config.enabled, true);
    await open();
    await enabled.click();
    await dialog.getByRole("button", { name: "移除已存密钥" }).click();
    await save();
    await close();
    assert.equal((await service.getState()).hasToken, false);
    await open();
    await secret.fill("fixture-direct");
    await collector.click();
    await dialog.getByLabel("接收地址", { exact: true }).fill(origin + "proxy");
    await connect();
    await dialog.getByText("测试通过").first().waitFor();
    const switched = probes.slice(count + 2);
    assert.ok(switched.length > 0);
    for (const probe of switched) {
      assert.match(probe.path, /^\/proxy\/v1\/(traces|metrics|logs)$/);
      assert.equal(probe.hasAuth, false);
      assert.equal(probe.version, undefined);
      assert.equal(probe.project, undefined);
    }
    await save();
    await close();
    const generic = await service.getState();
    assert.equal(generic.config.langfuse, undefined);
    assert.deepEqual(generic.config.signals, ["traces", "metrics"]);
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
      await dialog.getByRole("radio", { name: "Collector" }).click();
      await dialog.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      );
      await page.evaluate(() => document.fonts.ready);
      const overflow = () =>
        dialog.evaluate((el) =>
          [el, ...el.querySelectorAll("form, form > div")]
            .filter(
              (part) =>
                part.scrollWidth > part.clientWidth + 1 ||
                part.getBoundingClientRect().width > innerWidth,
            )
            .map((part) => [part.className, part.scrollWidth, part.clientWidth]),
        );
      assert.deepEqual(await overflow(), []);
      assert.equal(await dialog.getByRole("checkbox").count(), 4);
      assert.doesNotMatch(await dialog.innerText(), /settings\.otel\./);
      await page.screenshot({ path: join(artifacts, "settings-" + theme + "-" + locale + ".png") });
      await dialog.getByRole("radio", { name: "Collector" }).focus();
      // Radix 在方向键按下期间移动焦点并选中目标，等待可观察的选中状态后再松开。
      await page.keyboard.down("ArrowRight");
      await dialog.getByRole("radio", { name: "Langfuse", checked: true }).waitFor();
      await page.keyboard.up("ArrowRight");
      assert.equal(await dialog.getByRole("checkbox").count(), 1);
      assert.doesNotMatch(await dialog.innerText(), /settings\.otel\./);
      await page.screenshot({ path: join(artifacts, "langfuse-" + theme + "-" + locale + ".png") });
      assert.deepEqual(await overflow(), []);
      await dialog.getByRole("textbox").first().fill("http://receiver.invalid");
      const consent = dialog.getByRole("checkbox", { name: /HTTP/ });
      assert.equal(await consent.isChecked(), false);
      await consent.focus();
      await page.keyboard.press("Space");
      assert.equal(await consent.isChecked(), true);
      await consent.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      );
      assert.deepEqual(await overflow(), []);
      assert.doesNotMatch(await dialog.innerText(), /settings\.otel\./);
      await page.screenshot({ path: join(artifacts, "http-" + theme + "-" + locale + ".png") });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);
    } finally {
      await page.close();
    }
  });
}

for (const direct of [false, true]) {
  test("OT-09 " + (direct ? "Langfuse" : "Collector") + " 按目标确认和撤销 HTTP", async () => {
    const { revision } = await service.getState();
    const initial = await service.save({
      revision,
      config: { enabled: false, endpoint: "", signals: ["traces"] },
      token: null,
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 740 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const count = httpProbes.length;
    const base = direct ? "http://receiver.invalid/proxy" : "http://192.168.1.10:4318/otel";
    try {
      await page.addInitScript(() => Reflect.deleteProperty(URL, "parse"));
      await page.goto(origin + "fixture?theme=light");
      const open = () =>
        page.locator('[data-settings-search-id="settings.otel"]').getByRole("button").click();
      const dialog = page.getByRole("dialog");
      const enabled = dialog.getByRole("switch");
      const endpoint = dialog.getByLabel(direct ? "Langfuse 实例地址" : "接收地址", {
        exact: true,
      });
      const project = dialog.getByLabel("项目 ID", { exact: true });
      const token = dialog.getByLabel(direct ? "Secret Key" : "Bearer 令牌", { exact: true });
      const consent = dialog.getByRole("checkbox", { name: "允许此目标使用 HTTP" });
      const save = () => dialog.getByRole("button", { name: "保存", exact: true }).click();
      const connect = () => dialog.getByRole("button", { name: "测试连接" }).click();
      const blocked = () =>
        dialog
          .getByRole("alert")
          .filter({ hasText: /勾选.*HTTP/ })
          .waitFor();
      const close = () => dialog.waitFor({ state: "hidden" });
      await open();
      if (direct) await dialog.getByRole("radio", { name: "Langfuse" }).click();
      for (const value of [
        "https://receiver.invalid",
        "http://localhost",
        "http://127.0.0.1",
        "http://[::1]",
        "http://[",
        "http://receiver.invalid?q=1",
      ]) {
        await endpoint.fill(value);
        assert.equal(await consent.count(), 0, value);
      }
      await endpoint.fill(base);
      if (direct) await project.fill("project-b");
      assert.equal(await consent.isChecked(), false);
      await dialog.getByText(/明文.*凭据/).waitFor();
      await token.fill("fixture-http");
      await connect();
      await blocked();
      await enabled.click();
      await save();
      await blocked();
      assert.equal(httpProbes.length, count);
      assert.equal((await service.getState()).revision, initial.revision);
      await consent.click();
      await endpoint.fill(base + (direct ? "/api/public/otel/v1/traces" : "/"));
      if (direct) await project.fill(" project-b ");
      assert.equal(await consent.isChecked(), true);
      await connect();
      await dialog.getByText("测试通过").waitFor();
      assert.deepEqual(httpProbes.slice(count), [
        {
          url: base + (direct ? "/api/public/otel/v1/traces" : "/v1/traces"),
          body: "{}",
          bearer: !direct,
          basic: direct,
          project: direct ? "project-b" : undefined,
        },
      ]);
      assert.equal((await service.getState()).revision, initial.revision);
      await save();
      await close();
      assert.equal((await service.getState()).config.allowInsecureHttp, true);
      await open();
      assert.equal(await consent.isChecked(), true);
      assert.equal(await token.inputValue(), "");
      await connect();
      await dialog.getByText("测试通过").waitFor();
      assert.deepEqual(httpProbes[count + 1], httpProbes[count]);
      if (direct) {
        await project.fill("project-c");
        assert.equal(await consent.isChecked(), false);
        await project.fill("project-b");
        assert.equal(await consent.isChecked(), false);
        await consent.click();
      }
      await endpoint.fill(base + "/different");
      assert.equal(await consent.isChecked(), false);
      await endpoint.fill(base);
      await consent.click();
      await dialog.getByRole("radio", { name: direct ? "Collector" : "Langfuse" }).click();
      await dialog.getByRole("radio", { name: direct ? "Langfuse" : "Collector" }).click();
      assert.equal(await consent.isChecked(), false);
      await connect();
      await blocked();
      await dialog.getByRole("button", { name: "取消" }).click();
      await close();
      await open();
      assert.equal(await consent.isChecked(), true);
      await consent.click();
      await save();
      await blocked();
      await enabled.click();
      await save();
      await close();
      const off = await service.getState();
      assert.equal(off.config.enabled, false);
      assert.equal(off.config.endpoint, base);
      assert.ok(!off.config.allowInsecureHttp);
      await open();
      assert.equal(await consent.isChecked(), false);
      await connect();
      await blocked();
      assert.equal(httpProbes.length, count + 2);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });
}
