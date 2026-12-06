// 在 VM 的 Chromium 中驱动公开 Web 页面，截图和任务标识随运行证据返回。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { seedProject } from "./web-fixture.mjs";

const [playwright, url, marker, out, workspace, rpcSource] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(playwright).href);
const observation = {};
let browser;
let page;
try {
  const projectId = await seedProject(url, workspace, rpcSource, out, playwright);
  observation.projectId = projectId;
  browser = await chromium.launch({ headless: true });
  observation.chromiumVersion = browser.version();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: "en-US" });
  page.setDefaultTimeout(30_000);
  await page.goto(url);
  const composer = page.getByTestId("v4-composer-input").first();
  const onboarding = page.getByTestId("onboarding-page");
  await onboarding.or(composer).first().waitFor({ state: "visible" });
  // 新用户引导的职业、界面模式和偏好三个步骤各有自己的“跳过”。
  for (let step = 0; step < 3 && (await onboarding.isVisible()); step++) {
    await onboarding.getByRole("button", { name: /^(skip|跳过)$/i }).click();
  }
  await composer.waitFor({ state: "visible" });
  // 独立 Web 要求任务归属于单根项目。用户从公开页面选择准备好的测试项目。
  const project = page.getByTestId("composer-workspace-trigger");
  await project.click();
  await page.getByRole("menuitemcheckbox", { name: /Colab E2E/ }).click();
  // 项目切换会移交草稿，先等新工作区的项目与模型显示就绪，再输入测试内容。
  await project.filter({ hasText: "Colab E2E" }).waitFor();
  await page.getByTestId("chat-model-select-trigger").filter({ hasText: "gpt-4.1" }).waitFor();
  observation.composer = await composer.isEditable();
  await composer.fill("OZ_REMOTE_WEB: Read source.txt and return its marker.");
  await page.getByTestId("v4-composer-send").first().click();
  const answer = page
    .getByTestId("v4-timeline")
    .getByText("OZ_WEB_RESULT " + marker, { exact: true })
    .first();
  await answer.waitFor();
  observation.before = (await answer.innerText()).trim();
  const pane = page.locator('[data-testid^="v4-session-pane-"][data-session-id]:visible').first();
  observation.beforeId = await pane.getAttribute("data-session-id");
  if (!observation.beforeId || observation.beforeId === "draft")
    throw new Error("发送后仍未取得产品会话 ID");
  await page.screenshot({ path: join(out, "before.png") });
  await page.reload();
  const history = page.getByTestId("task-item-" + observation.beforeId);
  await history.click();
  await answer.waitFor();
  observation.after = (await answer.innerText()).trim();
  observation.afterId = await pane.getAttribute("data-session-id");
  await page.screenshot({ path: join(out, "after.png") });
} catch (error) {
  observation.error = String(error.message).slice(0, 900);
  if (page) {
    observation.visibleControls = await page
      .locator("[data-testid]:visible")
      .evaluateAll((nodes) => nodes.slice(0, 60).map((node) => node.dataset.testid))
      .catch(() => []);
    await page.screenshot({ path: join(out, "failure.png"), timeout: 3000 }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(join(out, "observations.json"), JSON.stringify(observation));
}
