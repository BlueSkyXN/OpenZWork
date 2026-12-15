// OZ-F015：Zbot 默认开启与设置开关（ZB-01），在 Zbot 里就地处理另一条会话的审批（ZB-05），助理的对话模型（docs/specs/zbot-openzwork.md
// 「助理的模型」ZB-11、ZB-12、ZB-16），以及网页远控打开同一个 Zbot（ZB-08）、面板在不同宽度、
// 主题与语言下的布局（ZB-09）。
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import {
  TID_CHAT_MODEL_SELECT_GROUP,
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  clickTestIdByDom,
  pinE2ELocale,
  waitForTestIdByDom,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import { getPluginList, setPluginPresentation } from "#e2e/helpers/plugin-management-lifecycle";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";
import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import {
  assertUpstreamRequestCapture,
  assertUpstreamThoughtLevelCapture,
  waitForUpstreamNetworkCapture,
} from "#e2e/helpers/upstream-capture";
import {
  UPSTREAM_MODEL,
  UPSTREAM_PROVIDER_ID,
  UPSTREAM_SECONDARY_MODEL,
  ensureUpstreamModelForE2E,
  getUpstreamProviderModelValues,
  getUpstreamThoughtLevelLabels,
} from "#e2e/helpers/upstream-provider";
import {
  E2E_REPLY_TOKEN,
  getV4ModelConfig,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4PermissionDialog,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const ZBOT_PLUGIN_ID = "zbot@zcode-plugins-official";
const FIRST_MARKER = "E2E_ZBOT_MODEL_FIRST";
const SECOND_MARKER = "E2E_ZBOT_MODEL_SECOND";
// 新选模型预选最高档；选一个非默认档位，才能区分「按所选档位」与「沿用默认」。
const FIRST_THOUGHT = "high";
const INLINE_MARKER = "E2E_ZBOT_INLINE";
const INLINE_TOOL_CALL = "toolu_zbot_inline_write";
const INLINE_TITLE = "Zbot inline approval";

const css = (value: string) => `[data-testid="${value}"]`;

/** 面板内容区可滚动；WebDriver 的 scrollIntoView 在 Electron 里不可用，先用页面脚本滚到可视区再点。 */
async function clickInPanel(testId: string): Promise<void> {
  const element = $(css(testId));
  await element.waitForDisplayed({ timeout: 30_000 });
  await browser.execute(
    (target) => (target as unknown as HTMLElement).scrollIntoView({ block: "center" }),
    await element,
  );
  await element.click();
}

async function zbotPluginEnabled(): Promise<boolean> {
  return (await getPluginList()).plugins.some(
    (plugin) => plugin.id === ZBOT_PLUGIN_ID && plugin.enabled,
  );
}

/** ZB-01：Zbot 默认开启；在「设置 → Zbot」关闭再打开，状态写入插件的用户级启用状态。 */
async function toggleZbotInSettings(): Promise<void> {
  if (!(await zbotPluginEnabled())) throw new Error("Zbot 应当默认开启");
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "无法打开设置",
  });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "zbot"), {
    timeout: 15_000,
    timeoutMsg: "设置里没有 Zbot 分区",
  });
  const toggle = $(css("zbot-settings-enabled"));
  for (const enabled of [false, true]) {
    // 保存期间开关先显示新状态、随后才解除禁用；两者都满足再点，避免点到禁用中的开关。
    await browser.waitUntil(
      async () =>
        (await toggle.getAttribute("aria-checked")) === String(!enabled) &&
        (await toggle.isEnabled()),
      { timeout: 15_000, timeoutMsg: "Zbot 开关没有显示当前状态" },
    );
    await toggle.click();
    await browser.waitUntil(async () => (await zbotPluginEnabled()) === enabled, {
      timeout: 30_000,
      timeoutMsg: `Zbot 开关没有写入${enabled ? "开启" : "关闭"}`,
    });
  }
  // 设置页整页显示，先退出才能回到侧栏的项目与 Zbot 入口。
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "无法退出设置",
  });
  await $(css(TID_SETTINGS_PAGE)).waitForExist({ reverse: true, timeout: 15_000 });
  await startDraftFromProject(DEFAULT_WORKSPACE);
  await prepareV4ConversationE2E({ skipProvider: true });
}

async function openZbotDialog(): Promise<void> {
  const entry = $(css("zbot-sidebar-open"));
  const sidebar = $('[data-workspace-sidebar-panel="true"] > aside');
  const toggle = $('button[aria-label="Toggle sidebar"], button[aria-label="切换侧边栏"]');
  // 窄窗口下侧栏默认收起，像用户一样先展开侧栏。修复原因：窗口刚缩小时侧栏还在 200ms 的宽度与
  // 淡出过渡中，入口一时判定为可点，点下去却落在主区时间线上（element click intercepted），或者
  // 淡出结束后再也点不到。改为轮询：侧栏过渡结束后再判断；入口可点就点，被拦截时下一轮重试
  // （拦截时 WebDriver 不会点到别的元素）；侧栏已收起（aside 的 aria-hidden 随收起立即设置）就点展开。
  await browser.waitUntil(
    async () => {
      const animating = await browser.execute(
        () =>
          (document.querySelector('[data-workspace-sidebar-panel="true"]')?.getAnimations()
            .length ?? 0) > 0,
      );
      if (animating) return false;
      if (await entry.isClickable()) {
        try {
          await entry.click();
          return true;
        } catch {
          return false;
        }
      }
      if ((await sidebar.getAttribute("aria-hidden")) === "true" && (await toggle.isClickable()))
        await toggle.click().catch(() => undefined);
      return false;
    },
    { timeout: 30_000, interval: 500, timeoutMsg: "侧栏没有出现 Zbot 入口" },
  );
  await $(css("zbot-dialog")).waitForDisplayed({ timeout: 15_000 });
}

async function openZbotModels(): Promise<void> {
  await openZbotDialog();
  await $(css("zbot-tab-models")).click();
  await $(css("zbot-model-chat")).waitForDisplayed({
    timeout: 15_000,
    timeoutMsg: "Zbot 面板没有显示对话模型",
  });
}

/** 在 Zbot 面板「待处理」里按会话标题展开就地处理。 */
/**
 * 在「需要你」分页展开一项待处理。会话卡在审批上时第一轮没结束、标题还没生成，列表里显示的是
 * 提示词，所以按提示词里的标记或生成后的标题匹配。
 */
async function handleAttentionInPanel(markers: readonly string[]): Promise<void> {
  await clickInPanel("zbot-tab-attention");
  await browser.waitUntil(
    () =>
      browser.execute((wanted) => {
        const item = Array.from(
          document.querySelectorAll<HTMLElement>('[data-testid="zbot-attention-list"] > li'),
        ).find((node) => wanted.some((marker) => node.textContent?.includes(marker)));
        const button = item?.querySelector<HTMLButtonElement>(
          '[data-testid="zbot-attention-handle"]',
        );
        button?.scrollIntoView({ block: "center" });
        button?.click();
        return Boolean(button);
      }, markers),
    { timeout: 30_000, timeoutMsg: `待处理里没有「${markers.join("」或「")}」` },
  );
}

/** 只在 Zbot 面板里找原会话的审批卡片并选第一个选项（允许本次）。 */
async function approveInZbotDialog(): Promise<void> {
  const pick = () =>
    browser.execute(() => {
      const listbox = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="zbot-dialog"] [role="listbox"]'),
      ).find((node) =>
        ["Permission required", "需要权限"].includes(node.getAttribute("aria-label") ?? ""),
      );
      const option = listbox?.querySelector<HTMLButtonElement>('button[role="option"]');
      option?.click();
      return Boolean(listbox);
    });
  await browser.waitUntil(pick, {
    timeout: 30_000,
    timeoutMsg: "Zbot 面板里没有出现原会话的审批卡片",
  });
  // 首次点击可能只是选中；卡片还在就再确认一次，直到原会话接受应答。
  await browser.waitUntil(async () => !(await pick()), {
    timeout: 15_000,
    timeoutMsg: "在 Zbot 面板里批准后审批卡片没有消失",
  });
}

async function closeZbotDialog(): Promise<void> {
  await browser.keys("Escape");
  await $(css("zbot-dialog")).waitForDisplayed({ reverse: true, timeout: 10_000 });
}

/** 在 Zbot 面板的对话模型控件里选模型；模型可能在服务商二级菜单中。 */
async function chooseChatModel(modelId: string): Promise<void> {
  const items = getUpstreamProviderModelValues(modelId, {
    includePlainModelFallback: false,
    providerId: UPSTREAM_PROVIDER_ID,
  }).map((value) => testId(TID_CHAT_MODEL_SELECT_ITEM, value));
  const group = testId(TID_CHAT_MODEL_SELECT_GROUP, `registry-provider:${UPSTREAM_PROVIDER_ID}`);
  await $(css("zbot-model-chat-model")).click();
  await browser.waitUntil(
    () =>
      browser.execute(
        (itemIds: string[], groupId: string) => {
          const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
          for (const id of itemIds) {
            const item = find(id);
            if (item) {
              item.click();
              return true;
            }
          }
          const groupElement = find(groupId);
          if (groupElement) {
            for (const name of ["pointerenter", "mouseenter", "mousemove"])
              groupElement.dispatchEvent(new MouseEvent(name, { bubbles: true, view: window }));
            groupElement.click();
          }
          return false;
        },
        items,
        group,
      ),
    { timeout: 30_000, timeoutMsg: `Zbot 对话模型菜单里没有 ${modelId}` },
  );
}

async function chooseChatThought(level: string): Promise<void> {
  const labels = getUpstreamThoughtLevelLabels(level);
  await $(css("zbot-model-chat-reasoning")).click();
  let seen: string[] = [];
  try {
    await browser.waitUntil(
      async () => {
        const result = await browser.execute((wanted: string[]) => {
          const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
          const option = options.find((element) =>
            wanted.some((label) => element.textContent?.trim().startsWith(label)),
          );
          option?.click();
          return {
            found: Boolean(option),
            texts: options.map((element) => element.textContent?.trim() ?? ""),
          };
        }, labels);
        seen = result.texts;
        return result.found;
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    throw new Error(`Zbot 对话模型没有 ${level} 档位；菜单选项：${JSON.stringify(seen)}`, {
      cause: error,
    });
  }
  await browser.waitUntil(
    async () => {
      const text = (await $(css("zbot-model-chat-reasoning")).getText()).trim();
      return labels.some((label) => text.startsWith(label));
    },
    { timeout: 15_000, timeoutMsg: `Zbot 对话模型的档位没有保存为 ${level}` },
  );
}

/** 思考参数断言失败时带上请求里的相关字段，便于区分「没带档位」与「档位不对」。 */
function assertThought(
  record: Parameters<typeof assertUpstreamThoughtLevelCapture>[0],
  level: string,
) {
  try {
    assertUpstreamThoughtLevelCapture(record, level);
  } catch (error) {
    const body = (record.requestJson ?? {}) as Record<string, unknown>;
    const fields = Object.fromEntries(
      ["model", "thinking", "output_config", "reasoning_effort", "max_tokens"].map((key) => [
        key,
        body[key],
      ]),
    );
    throw new Error(
      `请求的思考参数不是 ${level}：${JSON.stringify({ path: record.path, ...fields })}`,
      {
        cause: error,
      },
    );
  }
}

/** 面板内没有超出面板宽度的元素（不出现横向滚动）。 */
async function assertDialogFits(label: string): Promise<void> {
  const layout = await browser.execute(() => {
    const dialog = document.querySelector<HTMLElement>('[data-testid="zbot-dialog"]');
    if (!dialog) return null;
    const right = dialog.getBoundingClientRect().right;
    return {
      scroll: dialog.scrollWidth - dialog.clientWidth,
      overflow: Array.from(dialog.querySelectorAll<HTMLElement>("*"))
        .filter((element) => element.getBoundingClientRect().right > right + 1)
        .map((element) => element.dataset.testid ?? element.tagName)
        .slice(0, 5),
      viewport: window.innerWidth,
      width: dialog.getBoundingClientRect().width,
    };
  });
  if (!layout || layout.scroll > 1 || layout.overflow.length)
    throw new Error(`Zbot 面板在 ${label} 下超出宽度：${JSON.stringify(layout)}`);
}

describe("Zbot 助理模型 E2E", () => {
  let mobile: Browser | undefined;
  const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR ?? process.cwd();
  after(async () => {
    await mobile?.close();
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("ZB-11/12/16：自定义模型与档位用于第一条消息；会话开着时修改，下一条消息使用新模型", async function () {
    this.timeout(420_000);
    await prepareV4ConversationE2E();
    await pinE2ELocale("en-US");
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30_000);
    await ensureUpstreamModelForE2E(UPSTREAM_SECONDARY_MODEL);
    await toggleZbotInSettings();

    // ZB-11：首次发送前设好自定义对话模型与档位。
    await openZbotModels();
    await chooseChatModel(UPSTREAM_SECONDARY_MODEL);
    await chooseChatThought(FIRST_THOUGHT);
    const runId = Date.now();
    const firstPrompt = `${FIRST_MARKER}_${runId}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`;
    await $(css("zbot-start-input")).setValue(firstPrompt);
    await $(css("zbot-start-send")).click();
    const first = await waitForUpstreamNetworkCapture(`${FIRST_MARKER}_${runId}`);
    assertUpstreamRequestCapture(first, {
      expectedText: firstPrompt,
      model: UPSTREAM_SECONDARY_MODEL,
    });
    assertThought(first, FIRST_THOUGHT);
    await waitForV4UserMessageContaining(`${FIRST_MARKER}_${runId}`);
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "Zbot 第一轮没有回到 idle",
      90_000,
    );

    // ZB-12：会话开着时修改对话模型，会话随即切换。
    await openZbotModels();
    await chooseChatModel(UPSTREAM_MODEL);
    await closeZbotDialog();
    let config = await getV4ModelConfig();
    await browser.waitUntil(
      async () => {
        config = await getV4ModelConfig();
        return config.model === UPSTREAM_MODEL && Boolean(config.thought);
      },
      {
        timeout: 30_000,
        timeoutMsg: `助理会话没有切到 ${UPSTREAM_MODEL}：${JSON.stringify(config)}`,
      },
    );

    // ZB-16：输入框没有另选，发送使用切换后的模型与档位。
    const secondPrompt = `${SECOND_MARKER}_${runId}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`;
    await sendV4Prompt(secondPrompt);
    const second = await waitForUpstreamNetworkCapture(`${SECOND_MARKER}_${runId}`);
    assertUpstreamRequestCapture(second, { expectedText: secondPrompt, model: UPSTREAM_MODEL });
    assertThought(second, config.thought!);
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
  });

  it("ZB-05：在 Zbot 里就地允许另一条会话的写文件审批，原会话随之继续", async function () {
    this.timeout(240_000);
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await prepareV4ConversationE2E({ skipProvider: true });
    await sendV4Prompt(`${INLINE_MARKER} 写文件`);
    await waitForV4PermissionDialog();
    // 主区换到新草稿，审批卡片只在 Zbot 面板里出现，避免点到主区那一张。
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await prepareV4ConversationE2E({ skipProvider: true });
    await openZbotDialog();
    await handleAttentionInPanel([INLINE_MARKER, INLINE_TITLE]);
    await approveInZbotDialog();
    // 带 tool_result 的请求只在原会话接受批准后出现：应答确实写回了原会话。
    await waitForUpstreamNetworkCapture(INLINE_TOOL_CALL);
    // 处理完面板重读待处理列表，这一项随之移出；展开区随条目一起消失，所以按列表判断。
    await browser.waitUntil(
      () =>
        browser.execute(
          (wanted) =>
            !Array.from(document.querySelectorAll('[data-testid="zbot-attention-list"] > li')).some(
              (node) => wanted.some((marker) => node.textContent?.includes(marker)),
            ),
          [INLINE_MARKER, INLINE_TITLE],
        ),
      { timeout: 30_000, timeoutMsg: "批准后这一项仍留在 Zbot 待处理里" },
    );
    await closeZbotDialog();
    // 重新打开会并行触发侧栏和面板刷新；已处理的会话应持续从待处理列表移除。
    await openZbotDialog();
    await clickInPanel("zbot-tab-attention");
    await browser.waitUntil(
      () =>
        browser.execute(
          (wanted) => {
            const tab = document.querySelector('[data-testid="zbot-tab-attention"]');
            const panel = document.getElementById(tab?.getAttribute("aria-controls") ?? "");
            if (tab?.getAttribute("aria-selected") !== "true" || !panel?.textContent?.trim())
              return false;
            return !Array.from(
              panel.querySelectorAll('[data-testid="zbot-attention-list"] > li'),
            ).some((node) => wanted.some((marker) => node.textContent?.includes(marker)));
          },
          [INLINE_MARKER, INLINE_TITLE],
        ),
      { timeout: 15_000, timeoutMsg: "刷新后重新出现已处理的审批" },
    );
    await closeZbotDialog();
  });

  it("ZB-09/08：面板在不同宽度、主题与语言下不超宽；网页远控打开同一个 Zbot", async function () {
    this.timeout(300_000);
    const presentations = [
      { width: 900, theme: "zai-light", locale: "en-US" },
      { width: 900, theme: "zai-dark", locale: "zh-CN" },
      { width: 480, theme: "zai-light", locale: "zh-CN" },
      { width: 480, theme: "zai-dark", locale: "en-US" },
    ] as const;
    for (const view of presentations) {
      const label = `${view.width}-${view.theme}-${view.locale}`;
      await setPluginPresentation({ ...view, height: 800 });
      await browser.saveScreenshot(join(artifacts, `zb09-before-${label}.png`));
      await openZbotModels();
      await assertDialogFits(label);
      await browser.saveScreenshot(join(artifacts, `zb09-models-${label}.png`));
      await closeZbotDialog();
    }
    await setPluginPresentation({ width: 1280, height: 800, theme: "zai-light", locale: "en-US" });

    await openZbotModels();
    await $(css("zbot-tab-grants")).click();
    await $(css("zbot-grant-target")).waitForDisplayed();
    await $(css("zbot-grant-target")).selectByIndex(1);
    await $(css("zbot-grant-add")).click();
    await $(css("zbot-grant-revoke")).waitForDisplayed();
    await $(css("zbot-grant-revoke")).click();
    await $(css("zbot-grant-confirm")).click();
    await browser.waitUntil(async () => !(await $(css("zbot-grant-revoke")).isExisting()));
    await $(css("zbot-tab-companions")).click();
    await $(css("zbot-companion-name")).setValue("Notes assistant");
    await $(css("zbot-companion-role")).setValue("Summarize documents.");
    const directory = $(css("zbot-companion-root"));
    await directory.waitForDisplayed();
    const selectedDirectory = await directory.getValue();
    await directory.click();
    await $(css("zbot-companion-create")).click();
    await clickInPanel("zbot-companion-open");
    const workerMarker = `E2E_ZBOT_COMPANION_${Date.now()}`;
    const workerPrompt = `${workerMarker}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`;
    await sendV4Prompt(workerPrompt);
    const worker = await waitForUpstreamNetworkCapture(workerMarker);
    assertUpstreamRequestCapture(worker, { expectedText: workerPrompt, model: UPSTREAM_MODEL });
    expect(JSON.stringify(worker.requestJson)).toContain("Summarize documents.");
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await openZbotModels();
    await $(css("zbot-tab-automatic")).click();
    const dailyLimit = $(css("zbot-automatic-limit"));
    await dailyLimit.waitForDisplayed();
    expect(await dailyLimit.getValue()).toBe("50");
    await dailyLimit.setValue("37");
    const minimumInterval = $(css("zbot-minimum-interval"));
    expect(await minimumInterval.getValue()).toBe("15");
    await minimumInterval.setValue("23");
    await $(css("zbot-automatic-save")).click();
    await browser.waitUntil(async () => !(await $(css("zbot-automatic-save")).isEnabled()), {
      timeout: 10_000,
    });
    await closeZbotDialog();

    // ZB-08：网页远控经已配对桌面的 attachment 使用同一个 Zbot 服务。
    const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
    if (!endpoint) throw new Error("本用例需要手机 Web 远控夹具");
    const pairingUrl = await obtainUnreadPairingUrl(new URL(endpoint).origin);
    mobile = await chromium.launch({
      ...(process.env.ZCODE_E2E_MOBILE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ZCODE_E2E_MOBILE_BROWSER_EXECUTABLE }
        : { channel: "chrome" }),
      headless: true,
    });
    const context = await mobile.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: "en-US",
    });
    await seedMobileFixtureLogin(context);
    const page = await context.newPage();
    await openMobilePairingPage(page, pairingUrl, {
      artifactDir: artifacts,
      caseMarker: "ZB08",
      phase: "pairing",
      readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
    });
    await showMobileTaskHome(page);
    await page.getByTestId("zbot-sidebar-open").click({ timeout: 30_000 });
    await page.getByTestId("zbot-dialog").waitFor({ timeout: 15_000 });
    // 桌面已有核心会话：手机显示「打开对话」，而不是第一条消息输入框。
    await page.getByTestId("zbot-open-chat").waitFor({ timeout: 15_000 });
    expect(await page.getByTestId("zbot-start-input").count()).toBe(0);
    await page.getByTestId("zbot-tab-models").click();
    const reasoning = page.getByTestId("zbot-model-chat-reasoning");
    await reasoning.waitFor({ timeout: 15_000 });
    // 桌面上最后保存的是主模型及其预选的最高档。
    expect((await reasoning.textContent())?.trim()).toBe("Max");
    // 选中态与内容一致后再截图，避免截到标签切换的过渡帧。
    await page.waitForFunction(() => {
      const tabs = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]'));
      const active = tabs.filter((tab) => tab.getAttribute("aria-selected") === "true");
      return active.length === 1 && active[0]!.dataset.testid === "zbot-tab-models";
    });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(artifacts, "zb08-mobile-models-en-light.png") });
    const fits = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('[data-testid="zbot-dialog"]');
      return dialog ? dialog.scrollWidth - dialog.clientWidth : -1;
    });
    expect(fits).toBeLessThanOrEqual(1);
    await page.getByTestId("zbot-tab-automatic").click();
    expect(await page.getByTestId("zbot-tab-grants").count()).toBe(0);
    await page.getByTestId("zbot-automatic-limit").waitFor();
    expect(await page.getByTestId("zbot-automatic-limit").inputValue()).toBe("37");
    expect(await page.getByTestId("zbot-minimum-interval").inputValue()).toBe("23");
    await page.getByTestId("zbot-tab-companions").click();
    await page.getByText("Notes assistant", { exact: true }).first().waitFor();
    await page
      .getByTestId("zbot-companion-list")
      .getByText(selectedDirectory, { exact: true })
      .first()
      .waitFor();
    await page.getByTestId("zbot-companion-open").click();
    await page.getByTestId("zbot-dialog").waitFor({ state: "hidden" });
    // 关闭面板后，配对设备应实际看到该小 bot 的历史消息。
    await page.getByText(workerMarker, { exact: false }).first().waitFor({ timeout: 30_000 });
  });
});
