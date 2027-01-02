// OZ-F015：Zbot 默认开启与设置开关（ZB-01），在 Zbot 里就地处理另一条会话的审批（ZB-05），助理的对话模型（docs/specs/zbot-openzwork.md
// 「助理的模型」ZB-11、ZB-12、ZB-16），以及网页远控打开同一个 Zbot（ZB-08）、面板在不同宽度、
// 主题与语言下的布局（ZB-09）。
import { getV4ComposerDraftScopeSnapshot } from "#e2e/helpers/conversation-session-store";
import { copyFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import {
  TID_PREVIEW_PANE,
  TID_SIDE_PANE_TOGGLE,
  TID_CHAT_MODEL_SELECT_GROUP,
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  TID_TASK_ITEM,
  TID_V4_COMPOSER_INPUT,
  testId,
} from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  clickTestIdByDom,
  pinE2ELocale,
  readSettings,
  setInputValueByTestIdDom,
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
  getV4ComposerText,
  waitForV4MentionOptionPrefix,
  getV4ModelConfig,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4PermissionDialog,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

import { queryProjects, delegateAndVerify, withdrawAndRecover } from "./zbot-cross-device.js";

const ZBOT_PLUGIN_ID = "zbot@zcode-plugins-official";
const FIRST_MARKER = "E2E_ZBOT_MODEL_FIRST";
const SECOND_MARKER = "E2E_ZBOT_MODEL_SECOND";
// 新选模型预选最高档；选一个非默认档位，才能区分「按所选档位」与「沿用默认」。
const FIRST_THOUGHT = "high";
const INLINE_MARKER = "E2E_ZBOT_INLINE";
const INLINE_TOOL_CALL = "toolu_zbot_inline_write";
const INLINE_TITLE = "Zbot inline approval";

const DELIVERY_TEXT = "本轮共核对 18 个里程碑，优先处理交付时间变更。";
const DELIVERY_NAME = "项目周报.md";

// ZB-37：只在 WDIO 的隔离工作目录旁准备文件，实际预览仍经过 Host 和工作区文件服务。
async function prepareDeliveries() {
  const root = join(dirname(DEFAULT_WORKSPACE), ".openzwork", "zbot", "assistants", "core", "交付");
  const samples = fileURLToPath(
    new URL(
      "../../fixtures/fs/conversation-session/conversation-session-attachment-side-pane-preview/",
      import.meta.url,
    ),
  );
  await mkdir(root, { recursive: true });
  const now = Date.now() / 1000;
  for (const [idx, format, title] of [
    [1, "docx", "需求评审纪要"],
    [2, "xlsx", "里程碑清单"],
    [3, "pptx", "项目复盘"],
  ] as const) {
    const target = join(root, title + "." + format);
    await copyFile(join(samples, "sample." + format), target);
    await utimes(target, now - idx * 60, now - idx * 60);
  }
  const archive = join(dirname(root), "归档");
  await mkdir(archive, { recursive: true });
  const archivedReport = join(archive, DELIVERY_NAME);
  await writeFile(archivedReport, "# 上期周报\n");
  await utimes(archivedReport, now - 86400, now - 86400);
  await writeFile(join(root, DELIVERY_NAME), "# 项目周报\n\n" + DELIVERY_TEXT + "\n");
}

const css = (value: string) => `[data-testid="${value}"]`;

/** 面板内容区可滚动；WebDriver 的 scrollIntoView 在 Electron 里不可用，先用页面脚本滚到可视区再点。 */
async function clickInPanel(testId: string): Promise<void> {
  const element = $(css(testId));
  await element.waitForDisplayed({ timeout: 30_000 });
  await browser.execute(
    (target) => (target as unknown as HTMLElement).scrollIntoView({ block: "center" }),
    await element,
  );
  // 抽屉滑入时“打开来源”和文件预览相邻，动画中的点击曾落在预览按钮。
  await element.waitForStable();
  await element.waitForClickable();
  await element.click();
}

// OW-P082：目录按钮可能已是收起状态，实际分栏仍然留着目录列，必须测量可见区域。
async function assertPreviewLayout(artifacts: string, phase: string, expanded = false) {
  const measure = () =>
    browser.execute((tid) => {
      const pane = document
        .querySelector('[data-testid="' + tid + '"]')
        ?.closest("[data-file-manager-pane]");
      if (!pane) return null;
      return {
        expanded: pane.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"),
        pane: pane.getBoundingClientRect().width,
        directory: pane.querySelector("#directory")?.getBoundingClientRect().width ?? 0,
        preview: pane.querySelector("#preview")?.getBoundingClientRect().width ?? 0,
      };
    }, TID_PREVIEW_PANE);
  await browser
    .waitUntil(
      async () => {
        const size = await measure();
        if (!size || size.expanded !== String(expanded) || size.pane < 240) return false;
        return expanded
          ? size.directory >= 159 && size.preview >= 159
          : size.directory < 1 && size.preview >= size.pane - 2;
      },
      { timeout: 5000, timeoutMsg: "文件目录实际宽度与按钮状态不相符 " + phase },
    )
    .catch(async (error) => {
      await browser.saveScreenshot(join(artifacts, "zb37-" + phase + "-layout-failure.png"));
      throw new Error(String(error) + " " + JSON.stringify(await measure()));
    });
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
    if (!enabled) {
      await $(css("zbot-preferences-form")).waitForDisplayed();
      await browser.saveScreenshot(join(process.env.ZCODE_E2E_ARTIFACT_DIR!, "zb31-settings.png"));
    }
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

// 窄窗会自动收起项目栏，放宽窗口后仍保持收起。等动画结束再点开关或项目行，
// 否则会把正在淡出的入口判定为可点击，或一直等一个仍被隐藏的项目。
function readSidebarState() {
  return browser.execute(() => {
    const panel = document.querySelector('[data-workspace-sidebar-panel="true"]');
    const sidebar = panel?.querySelector(":scope > aside");
    if (!panel || !sidebar || panel.getAnimations().length) return null;
    return sidebar.getAttribute("aria-hidden") === "true" ? "collapsed" : "expanded";
  });
}

async function expandSidebarIfNeeded(): Promise<boolean> {
  const state = await readSidebarState();
  if (state === "collapsed") {
    const toggle = $('button[aria-label="Toggle sidebar"], button[aria-label="切换侧边栏"]');
    if (await toggle.isClickable()) await toggle.click().catch(() => undefined);
  }
  return state === "expanded";
}

async function openZbotDialog(): Promise<void> {
  const entry = $(css("zbot-sidebar-manage"));
  await browser.waitUntil(
    async () => {
      if (!(await expandSidebarIfNeeded()) || !(await entry.isClickable())) return false;
      // 测量后窗口仍可能开始变化，点击被拦截时重新确认侧栏状态。
      try {
        await entry.click();
        return true;
      } catch {
        return false;
      }
    },
    { timeout: 30_000, interval: 500, timeoutMsg: "侧栏没有出现 Zbot 入口" },
  );
  await $(css("zbot-dialog")).waitForDisplayed({ timeout: 15_000 });
}

async function openZbotModels(): Promise<void> {
  await openZbotDialog();
  await $(css("zbot-preferences")).click();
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
  await $(css("zbot-workbench-close")).click();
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
    const tabs = Array.from(dialog.querySelectorAll<HTMLElement>('[role="tab"]'));
    const content = dialog.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
    return {
      overlap: content
        ? Math.max(
            0,
            ...tabs.map(
              (tab) => tab.getBoundingClientRect().bottom - content.getBoundingClientRect().top,
            ),
          )
        : 0,
      scroll: dialog.scrollWidth - dialog.clientWidth,
      overflow: Array.from(dialog.querySelectorAll<HTMLElement>("*"))
        .filter((element) => element.getBoundingClientRect().right > right + 1)
        .map((element) => element.dataset.testid ?? element.tagName)
        .slice(0, 5),
      viewport: window.innerWidth,
      width: dialog.getBoundingClientRect().width,
    };
  });
  if (!layout || layout.scroll > 1 || layout.overflow.length || layout.overlap > 1)
    throw new Error(`Zbot 面板在 ${label} 下超出宽度：${JSON.stringify(layout)}`);
}

describe("Zbot 助理模型 E2E", () => {
  let mobile: Browser | undefined;
  const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR ?? process.cwd();
  let testWindow: { id: number; throttled: boolean } | undefined;
  before(async () => {
    // 窗口被遮挡时 Electron 会暂停动画帧，WebDriver 的 waitForStable 会直接报错。
    // 仅让当前测试窗口在后台继续绘制，保留抽屉稳定、真实点击和焦点检查。
    testWindow = await browser.electron.execute(
      (electron, url) => {
        const win = electron.BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.isDestroyed() && candidate.webContents.getURL() === url,
        );
        if (!win) throw new Error("未找到 Zbot 测试窗口");
        const throttled = win.webContents.getBackgroundThrottling();
        win.webContents.setBackgroundThrottling(false);
        return { id: win.id, throttled };
      },
      await browser.getUrl(),
    );
  });
  after(async () => {
    if (testWindow) {
      await browser.electron.execute((electron, original) => {
        electron.BrowserWindow.fromId(original.id)?.webContents.setBackgroundThrottling(
          original.throttled,
        );
      }, testWindow);
    }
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

    // ZB-31：首发草稿与管理页不能各持有一份，离开设置后仍应可继续。
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "zh-CN" });
    await $(css("zbot-sidebar-open")).waitForClickable();
    await $(css("zbot-sidebar-open")).click();
    let starter = $(css("zbot-start-input"));
    await starter.waitForDisplayed();
    await expect(starter).toBeFocused();
    expect(await $(css("sidebar-primary-navigation")).$(css("zbot-start-input")).isExisting()).toBe(
      false,
    );
    await starter.setValue("帮我整理今天需要确认的事项");
    await browser.saveScreenshot(join(artifacts, "zb31-start.png"));
    await $(css("zbot-welcome-close")).click();
    await $(css("zbot-welcome")).waitForExist({ reverse: true });
    await $(css("zbot-sidebar-open")).click();
    starter = $(css("zbot-start-input"));
    await starter.waitForDisplayed();
    await expect(starter).toBeFocused();
    expect(await starter.getValue()).toBe("帮我整理今天需要确认的事项");
    await openZbotDialog();
    await closeZbotDialog();
    expect(await starter.getValue()).toBe("帮我整理今天需要确认的事项");
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "en-US" });
    // ZB-11：首次发送前设好自定义对话模型与档位。
    await openZbotModels();
    await chooseChatModel(UPSTREAM_SECONDARY_MODEL);
    await chooseChatThought(FIRST_THOUGHT);
    await closeZbotDialog();
    expect(await starter.getValue()).toBe("帮我整理今天需要确认的事项");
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

    await $(css("zbot-sidebar-open") + '[aria-current="page"]').waitForExist({ timeout: 15000 });
    await $(css("zbot-workbench")).waitForDisplayed();
    expect(await $(css("zbot-sidebar-open") + " svg").getSize()).toEqual(
      await $(css("plugin-store-sidebar-open") + " svg").getSize(),
    );
    await browser.saveScreenshot(join(artifacts, "zb31-workbench.png"));
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "zh-CN" });
    await prepareDeliveries();
    await $(css("zbot-workbench-refresh")).click();
    await $(css("zbot-delivery-file")).waitForDisplayed({ timeout: 15000 });
    const deliveries = $(css("zbot-deliveries"));
    expect((await $$(css("zbot-delivery-file"))).length).toBe(3);
    expect(await deliveries.getText()).toContain(DELIVERY_NAME);
    expect(await deliveries.getText()).not.toContain("SOUL.md");
    await clickInPanel("zbot-delivery-more");
    expect((await $$(css("zbot-delivery-file"))).length).toBe(5);
    expect(await deliveries.getText()).toContain("归档");
    expect(await deliveries.getText()).toContain("交付");
    expect(await $(css("zbot-activity-summary")).isDisplayed()).toBe(true);
    expect(await deliveries.getText()).toContain("项目复盘.pptx");
    await browser.saveScreenshot(join(artifacts, "zb37-files.png"));
    // OW-P082：模拟已有分栏偏好，初次只看交付正文时不应把它改成 0/100。
    const layoutKey = "react-resizable-panels:file-manager-layout:directory:preview";
    const originalSplit = JSON.stringify({ directory: 40, preview: 60 });
    await browser.execute(
      (key, layout) => localStorage.setItem(key, layout),
      layoutKey,
      originalSplit,
    );
    const savedSplit = async () => {
      // 分栏库延迟 100ms 落盘，观察完整写入窗口，避免读到切换前的值。
      await browser.pause(200);
      return browser.execute((key) => localStorage.getItem(key), layoutKey);
    };
    await clickInPanel("zbot-delivery-file");
    await browser.waitUntil(
      async () => (await $(css(TID_PREVIEW_PANE)).getText()).includes(DELIVERY_TEXT),
      {
        timeout: 15000,
        timeoutMsg: "工作台未能在实际预览器打开主助理交付的 Markdown 文件",
      },
    );
    const navigation = $("[data-file-manager-pane] button[aria-expanded]");
    await assertPreviewLayout(artifacts, "markdown");
    await browser.saveScreenshot(join(artifacts, "zb37-preview.png"));
    expect(await savedSplit()).toBe(originalSplit);
    await navigation.click();
    await assertPreviewLayout(artifacts, "expand", true);
    const expandedSplit = await savedSplit();
    const saved = JSON.parse(expandedSplit ?? "{}");
    expect(saved.directory).toBeGreaterThan(0);
    expect(saved.preview).toBeGreaterThan(0);
    await navigation.click();
    await assertPreviewLayout(artifacts, "collapse");
    expect(await savedSplit()).toBe(expandedSplit);
    // OW-P081：普通桌面仍自动收起右栏，重新展开后保留原标签和正文。
    const paneToggle = $(css(TID_SIDE_PANE_TOGGLE));
    await expect(paneToggle).toHaveAttribute("aria-expanded", "true");
    await setPluginPresentation({ width: 910, height: 820, theme: "zai-light", locale: "zh-CN" });
    await expect(paneToggle).toHaveAttribute("aria-expanded", "false");
    await browser.waitUntil(
      () =>
        browser.execute(
          () => (document.querySelector("#browser")?.getBoundingClientRect().width ?? 0) < 1,
        ),
      { timeout: 10000, timeoutMsg: "桌面缩窗后右栏没有完成收起" },
    );
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "zh-CN" });
    await paneToggle.click();
    await assertPreviewLayout(artifacts, "restored");
    await browser.waitUntil(
      async () => (await $(css(TID_PREVIEW_PANE)).getText()).includes(DELIVERY_TEXT),
      { timeout: 10000, timeoutMsg: "桌面缩窗后没有重新显示原文件正文" },
    );
    // 文件预览由工具面板页签持有。
    await $("[data-side-pane-tab-id][data-active] button").click();
    await $(css(TID_PREVIEW_PANE)).waitForExist({ reverse: true, timeout: 10000 });
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "en-US" });
    // ZB-39：刚关预览时分栏还在变化；切换为抽屉后，已打开的设置和输入不能丢失。
    await openZbotModels();
    await $(css("zbot-tab-soul")).click();
    const roleDraft = "在回复开头先写结论（未保存）";
    const role = $(css("zbot-soul-content"));
    await role.waitForDisplayed();
    await role.setValue(roleDraft);
    for (const width of [480, 1280]) {
      await setPluginPresentation({ width, height: 820, theme: "zai-light", locale: "en-US" });
      const slot = width === 480 ? '[role="dialog"]' : css("zbot-workbench");
      const draft = $(slot + " " + css("zbot-soul-content"));
      await draft.waitForDisplayed({
        timeout: 5000,
        timeoutMsg: "跨宽度切换后工作台离开了角色设置",
      });
      if (width === 480) {
        // 等窄窗真正收起项目栏，避免快速回放在尺寸调整结束前就恢复宽窗，漏测下一次项目导航。
        await browser.waitUntil(async () => (await readSidebarState()) === "collapsed", {
          timeout: 10000,
          timeoutMsg: "窄窗未完成项目侧栏自动收起",
        });
      }
      expect(await draft.getValue()).toBe(roleDraft);
      await assertDialogFits("role-" + width);
      await browser.saveScreenshot(join(artifacts, "zb39-role-" + width + ".png"));
    }
    await $(css("zbot-tab-models")).click();
    await $(css("zbot-model-chat")).waitForDisplayed();
    // ZB-12：已打开的助理会话切换模型。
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
    // ZB-39 放宽桌面后，先像用户一样展开项目栏，再从原项目建立审批会话。
    await browser.waitUntil(expandSidebarIfNeeded, {
      timeout: 15000,
      timeoutMsg: "未能重新展开项目侧栏",
    });
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await prepareV4ConversationE2E({ skipProvider: true });
    // ZB-37：在普通项目内打开主助理的文件，预览应使用助理目录，不能在当前项目下找同名文件。
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "zh-CN" });
    for (const [ext, renderer] of [
      ["docx", '[data-office-preview-kind="docx"]:not([data-office-preview-pending])'],
      ["xlsx", '[data-office-preview-kind="excel"] canvas'],
      ["pptx", "[data-zcode-pptx-render-surface]"],
    ] as const) {
      await openZbotDialog();
      await $(css("zbot-delivery-more")).waitForDisplayed({ timeout: 15000 });
      if (ext === "pptx") await clickInPanel("zbot-delivery-more");
      const file = $(css("zbot-delivery-file") + '[title$=".' + ext + '"]');
      await file.waitForClickable({ timeout: 15000 });
      await file.click();
      await browser
        .waitUntil(
          async () =>
            browser.execute(
              (id, selector) => {
                const pane = document.querySelector('[data-testid="' + id + '"]');
                return (
                  Boolean(pane?.querySelector(selector)) && !pane?.querySelector('[role="alert"]')
                );
              },
              TID_PREVIEW_PANE,
              renderer,
            ),
          { timeout: 25000, timeoutMsg: "没有在工作区预览器打开交付文件 " + ext },
        )
        .catch(async (error) => {
          await browser.saveScreenshot(join(artifacts, "zb37-" + ext + "-failure.png"));
          throw error;
        });
      await assertPreviewLayout(artifacts, ext);
      await browser.saveScreenshot(join(artifacts, "zb37-" + ext + ".png"));
      await $("[data-side-pane-tab-id][data-active] button").click();
      await $(css(TID_PREVIEW_PANE)).waitForExist({ reverse: true, timeout: 10000 });
    }
    await openZbotDialog();
    await clickInPanel("zbot-delivery-source");
    await $(css("zbot-sidebar-open") + '[aria-current="page"]').waitForExist({ timeout: 15000 });
    await waitForV4UserMessageContaining(FIRST_MARKER);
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
    for (const [index, view] of presentations.entries()) {
      const label = `${view.width}-${view.theme}-${view.locale}`;
      await setPluginPresentation({ ...view, height: 800 });
      // ZB-09：缩窗后侧栏会延迟收起，可能在按下和松开鼠标之间移走入口。
      // 只在从宽窗切到窄窗时等收起完成，再由 openZbotModels 通过真实按钮展开。
      if (view.width === 480 && presentations[index - 1]?.width === 900) {
        await browser.waitUntil(async () => (await readSidebarState()) === "collapsed", {
          timeout: 10_000,
          timeoutMsg: "窗口缩至 480px 后项目侧栏未完成自动收起",
        });
      }
      await browser.saveScreenshot(join(artifacts, `zb09-before-${label}.png`));
      await openZbotModels();
      await assertDialogFits(label);
      // OZ-F015：抽屉内的菜单和选择器经 Portal 展示。Esc 只关闭内层并归还焦点。
      if (view.width === 480 && view.locale === "zh-CN") {
        for (const [id, role] of [
          ["zbot-model-chat-model", "menu"],
          ["zbot-model-chat-reasoning", "listbox"],
        ] as const) {
          await clickInPanel(id);
          const layer = $('[role="' + role + '"][data-state="open"]');
          await layer.waitForDisplayed();
          await browser.keys("Escape");
          await layer.waitForDisplayed({ reverse: true });
          await $(css("zbot-dialog")).waitForDisplayed();
          await expect($(css(id))).toBeFocused();
        }
      }
      await browser.saveScreenshot(join(artifacts, `zb09-models-${label}.png`));
      await closeZbotDialog();
    }
    await setPluginPresentation({ width: 1280, height: 800, theme: "zai-light", locale: "en-US" });

    await openZbotModels();
    await $(css("zbot-tab-grants")).click();
    await $(css("zbot-grant-target")).waitForDisplayed();
    await $(css("zbot-grant-target")).click();
    const firstGrantOption = $('[data-testid="zbot-grant-target-option"]');
    await firstGrantOption.waitForDisplayed();
    await firstGrantOption.click();
    await $(css("zbot-grant-add")).click();
    await $(css("zbot-grant-revoke")).waitForDisplayed();
    await $(css("zbot-grant-revoke")).click();
    await $(css("zbot-grant-confirm")).click();
    await browser.waitUntil(async () => !(await $(css("zbot-grant-revoke")).isExisting()));
    await $(css("zbot-preferences-back")).click();
    await $(css("zbot-tab-companions")).click();
    await $(css("zbot-companion-name")).setValue("Notes assistant");
    await $(css("zbot-companion-role")).setValue("Summarize documents.");
    const directory = $(css("zbot-companion-root"));
    await directory.waitForDisplayed();
    const selectedDirectory = await directory.getAttribute("value");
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
    // OW-P082：可见文本在抽屉滑入途中就能命中。等实际正文铺满面板，再核对边界并留图。
    const waitForMobilePreview = () =>
      page.waitForFunction(
        () => {
          const overlay = document.querySelector(
            '[data-mobile-side-pane-overlay][aria-hidden="false"]',
          );
          const pane = overlay?.querySelector("[data-file-manager-pane]");
          const preview = pane?.querySelector("#preview")?.getBoundingClientRect();
          if (!overlay || !pane || !preview || getComputedStyle(overlay).opacity !== "1")
            return false;
          const bounds = pane.getBoundingClientRect();
          return (
            bounds.right <= window.innerWidth + 1 &&
            bounds.left >= 0 &&
            preview.width >= bounds.width - 2 &&
            preview.width >= 240 &&
            !overlay
              .getAnimations({ subtree: true })
              .some(
                (a) =>
                  a.playState === "running" &&
                  a.effect?.getComputedTiming().iterations !== Infinity,
              )
          );
        },
        undefined,
        { timeout: 10000 },
      );
    await openMobilePairingPage(page, pairingUrl, {
      artifactDir: artifacts,
      caseMarker: "ZB08",
      phase: "pairing",
      readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
    });
    await showMobileTaskHome(page);
    await page.getByTestId("zbot-sidebar-manage").click({ timeout: 30_000 });
    await page.getByTestId("zbot-dialog").waitFor({ timeout: 15_000 });
    // 桌面已有核心会话：手机显示「打开对话」，而不是第一条消息输入框。
    await page.getByTestId("zbot-open-chat").waitFor({ timeout: 15_000 });
    expect(await page.getByTestId("zbot-start-input").count()).toBe(0);
    await page.getByTestId("zbot-delivery-file").first().click({ timeout: 15000 });
    await page
      .getByTestId(TID_PREVIEW_PANE)
      .getByText(DELIVERY_TEXT, { exact: false })
      .first()
      .waitFor({ timeout: 15000 })
      .catch(async (error) => {
        await page.screenshot({ path: join(artifacts, "zb38-home-failure.png") });
        throw error;
      });
    await waitForMobilePreview();
    await page.screenshot({ path: join(artifacts, "zb38-home-preview.png") });
    await page
      .locator("[data-side-pane-tab-id][data-active] button")
      .first()
      .click({ timeout: 10000 });
    await page.getByTestId(TID_PREVIEW_PANE).waitFor({ state: "hidden", timeout: 10000 });
    await showMobileTaskHome(page);
    await page.getByTestId("zbot-sidebar-manage").click({ timeout: 15000 });
    await page.getByTestId("zbot-dialog").waitFor({ timeout: 15000 });
    await page.getByTestId("zbot-preferences").click();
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
    await page.screenshot({
      path: join(artifacts, "zb08-mobile-models-en.png"),
      animations: "disabled",
    });
    const metrics = await page.getByTestId("zbot-dialog").evaluate((node) => {
      const tabs = Array.from(node.querySelectorAll<HTMLElement>('[role="tab"]'));
      const top = node
        .querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
        .getBoundingClientRect().top;
      return {
        height: Math.min(...tabs.map((tab) => tab.getBoundingClientRect().height)),
        bottom: Math.max(...tabs.map((tab) => tab.getBoundingClientRect().bottom)),
        top,
      };
    });
    expect(metrics.height).toBeGreaterThanOrEqual(40);
    expect(metrics.bottom).toBeLessThanOrEqual(metrics.top);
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
    await page.getByTestId("zbot-preferences-back").click();
    await page.getByTestId("zbot-tab-companions").click();
    await page.getByText("Notes assistant", { exact: true }).first().waitFor();
    const directoryDetails = page.getByTestId("zbot-companion-list").locator("details").first();
    await directoryDetails.locator("summary").click();
    await directoryDetails.getByText(selectedDirectory, { exact: true }).first().waitFor();
    await page.getByTestId("zbot-companion-open").click();
    await page.getByTestId("zbot-dialog").waitFor({ state: "hidden" });
    // 关闭面板后，配对设备应实际看到该小 bot 的历史消息。
    await page.getByText(workerMarker, { exact: false }).first().waitFor({ timeout: 30_000 });
    await showMobileTaskHome(page);
    await page.getByTestId("zbot-sidebar-companion").waitFor();
    for (const id of ["zbot-sidebar-open", "zbot-sidebar-companion", "zbot-sidebar-manage"]) {
      expect(
        await page.getByTestId(id).evaluate((node) => node.getBoundingClientRect().height),
      ).toBeGreaterThanOrEqual(36);
    }
    await page.getByTestId("sidebar-primary-navigation").screenshot({
      path: join(artifacts, "zb08-mobile-navigation.png"),
    });
    const unavailable =
      /This session can't be opened from this window|这个会话不在当前窗口可打开的范围内/;
    await page.getByTestId("zbot-sidebar-open").click();
    await page.getByText(FIRST_MARKER, { exact: false }).first().waitFor({ timeout: 30_000 });
    expect(await page.getByText(unavailable).count()).toBe(0);
    await page.screenshot({ path: join(artifacts, "zb34-core.png") });
    // ZB-38：配对手机必须看到同一来源并能从预览返回，不能只验证列表。
    const mobileDraft = "根据这份周报整理一份跟进清单";
    const mobileEditor = page.getByTestId(TID_V4_COMPOSER_INPUT);
    await mobileEditor.fill(mobileDraft, { timeout: 15000 });
    await mobileEditor.getByText(mobileDraft, { exact: false }).first().waitFor({ timeout: 10000 });
    await page.getByTestId("zbot-workbench-show").click({ timeout: 15000 });
    const mobileFiles = page.getByTestId("zbot-deliveries");
    await mobileFiles.getByText(DELIVERY_NAME, { exact: true }).waitFor({ timeout: 15000 });
    expect(
      await mobileFiles.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.waitForFunction(() => {
      const dialog = document
        .querySelector('[data-testid="zbot-dialog"]')
        ?.closest('[role="dialog"]');
      return (
        !!dialog &&
        getComputedStyle(dialog).opacity === "1" &&
        !dialog.getAnimations().some((a) => a.playState === "running")
      );
    });
    await page.screenshot({ path: join(artifacts, "zb38-files.png") });
    await mobileFiles.getByTestId("zbot-delivery-file").first().click();
    await page
      .getByTestId(TID_PREVIEW_PANE)
      .getByText(DELIVERY_TEXT, { exact: false })
      .first()
      .waitFor({ timeout: 15000 });
    await waitForMobilePreview();
    await page.screenshot({ path: join(artifacts, "zb38-preview.png") });
    // OW-P081：等分栏完成自动收起再查正文，避免只读到旋转前正在卸载的预览。
    for (const size of [
      { width: 844, height: 390 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await page
        .locator('[data-mobile-page="chat"]')
        .waitFor({ state: size.width === 390 ? "visible" : "hidden", timeout: 10000 });
      if (size.width === 844) {
        await page.waitForFunction(
          () => {
            const sidebar = document.querySelector('[data-workspace-sidebar-panel="true"]');
            const chat = document.querySelector("#conversation");
            return (
              sidebar &&
              sidebar.getBoundingClientRect().width < 1 &&
              chat &&
              chat.getBoundingClientRect().width >= 360
            );
          },
          undefined,
          { timeout: 10000 },
        );
      }
      await page
        .getByTestId(TID_PREVIEW_PANE)
        .getByText(DELIVERY_TEXT, { exact: false })
        .first()
        .waitFor({ timeout: 15000 })
        .catch(async (error) => {
          await page.screenshot({ path: join(artifacts, "zb38-rotate-failure.png") });
          throw error;
        });
      if (size.width === 844) {
        await page.screenshot({ path: join(artifacts, "zb38-landscape.png") });
        // OW-P081：模拟地址栏只改变高度。等现有 resize 防抖完成再确认正文仍在。
        await page.setViewportSize({ width: 844, height: 345 });
        await page.waitForTimeout(450);
        expect(await page.getByTestId(TID_PREVIEW_PANE).isVisible()).toBe(true);
      } else {
        await waitForMobilePreview();
      }
    }
    await page
      .locator("[data-side-pane-tab-id][data-active] button")
      .first()
      .click({ timeout: 10000 });
    await page.getByTestId(TID_PREVIEW_PANE).waitFor({ state: "hidden", timeout: 10000 });
    await mobileEditor.getByText(mobileDraft, { exact: false }).first().waitFor({ timeout: 10000 });
    await page.waitForFunction(
      () =>
        !document
          .querySelector("[data-mobile-side-pane-overlay]")
          ?.getAnimations({ subtree: true })
          .some(
            (a) =>
              a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity,
          ),
    );
    await page.screenshot({ path: join(artifacts, "zb38-draft.png") });
    await mobileEditor.fill("");
    await showMobileTaskHome(page);
    await page.getByTestId("zbot-sidebar-companion").click();
    await page.getByText(workerMarker, { exact: false }).first().waitFor({ timeout: 30_000 });
    expect(await page.getByText(unavailable).count()).toBe(0);
    await page.screenshot({ path: join(artifacts, "zb34-companion.png") });
  });

  it("ZB-29：项目里请小 bot 回答，引用后由原项目会话继续", async function () {
    this.timeout(180_000);
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await prepareV4ConversationE2E({ skipProvider: true });
    await sendV4Prompt("E2E_ZBOT_SOURCE Reply with Zbot project ready.");
    await waitForV4AssistantMessageContaining("Zbot project ready");
    const origin = await waitForV4ConversationState(
      (s) => s.state === "idle" && !!s.sessionId,
      "来源会话没有就绪",
    );
    await $(css("zbot-discuss-open")).waitForClickable({ timeout: 15_000 });
    await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, "@Notes", {
      timeout: 15000,
      timeoutMsg: "不能键入 @",
    });
    await waitForV4MentionOptionPrefix("zbot-invite-companion-");
    await browser.keys("Enter");
    await browser.waitUntil(
      async () =>
        ((await getV4ComposerText()) ?? "").trim() === "" &&
        (await $(css("zbot-discussion-targets")).getText()).includes("Notes assistant"),
      { timeout: 12_000 },
    );
    // OZ-F015：选中对象后，在下一次输入覆盖现场前核对同一会话的持久草稿。
    const invited = await getV4ComposerDraftScopeSnapshot(DEFAULT_WORKSPACE, origin.sessionId!);
    expect(invited.exists).toBe(true);
    expect(invited.text.trim()).toBe("");
    expect(invited.editorStateJson ?? "").not.toContain("@Notes");
    // 收件人和文字恢复后直接点发送，不能借重新输入或重选目标掩盖路由变化。
    const ask = "E2E_ZBOT_ASK What should we verify?";
    await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, ask, {
      timeout: 12000,
      timeoutMsg: "没有保存请教正文",
    });
    await $(css("zbot-sidebar-companion")).click();
    await $(css("zbot-sidebar-companion") + '[aria-current="page"]').waitForExist({
      timeout: 15_000,
    });
    await $(css(testId(TID_TASK_ITEM, origin.sessionId!))).click();
    await $(css("zbot-discussion-targets")).waitForDisplayed({ timeout: 15000 });
    expect(await getV4ComposerText()).toContain(ask);
    expect(await $(css("zbot-discussion-targets")).getText()).toContain("Notes assistant");
    await browser.saveScreenshot(join(artifacts, "zb32-restored.png"));
    await $(css("v4-composer-send")).click();
    const answer = $(css("zbot-discussion-answer"));
    await browser.waitUntil(async () => (await answer.getText()).includes("E2E_NOTES_REPLY"), {
      timeout: 45_000,
      timeoutMsg: "原项目中未显示小 bot 对本轮问题的答复",
    });
    expect(await answer.getText()).toContain("Notes assistant");
    const asked = await waitForUpstreamNetworkCapture("E2E_ZBOT_ASK");
    expect(JSON.stringify(asked.requestJson)).toContain("Summarize documents.");
    expect(JSON.stringify(asked.requestJson)).not.toContain("E2E_ZBOT_SOURCE");
    await browser.saveScreenshot(join(artifacts, "zb29-project-reply.png"));
    await $(css("zbot-discussion-quote")).click();
    expect(await $(css("zbot-discussion-next")).getText()).toContain("E2E_NOTES_REPLY");
    await sendV4Prompt("E2E_ZBOT_APPLY Apply that check.");
    await waitForV4AssistantMessageContaining("E2E_APPLIED_LOCALLY");
    const applied = await waitForUpstreamNetworkCapture("E2E_ZBOT_APPLY");
    expect(JSON.stringify(applied.requestJson)).toContain("E2E_NOTES_REPLY");
    expect(JSON.stringify(applied.requestJson)).toContain("E2E_ZBOT_SOURCE");
    expect(JSON.stringify(applied.requestJson)).not.toContain("Summarize documents.");
    await setPluginPresentation({ width: 1080, height: 825, theme: "zai-light", locale: "zh-CN" });
    // 改宽度后先等输入区停止移动且按钮确实可点击，避免在过渡遮罩上投递事件。
    await $(css("zbot-discuss-open")).waitForStable();
    await $(css("zbot-discuss-open")).waitForClickable();
    await $(css("zbot-discuss-open")).click();
    await $(css("zbot-invite-companion")).waitForClickable();
    const search = $(css("zbot-invite-search"));
    expect(await search.isFocused()).toBe(true);
    await search.setValue("Notes");
    await browser.waitUntil(
      async () =>
        (await $$(css("zbot-invite-companion")).length) === 1 &&
        !(await $(css("zbot-invite-core")).isExisting()),
    );
    await browser.keys("ArrowDown");
    expect(await $(css("zbot-invite-companion")).isFocused()).toBe(true);
    await browser.keys("ArrowUp");
    expect(await search.isFocused()).toBe(true);
    await browser.keys("Enter");
    await browser.waitUntil(
      async () => (await $(css("zbot-invite-companion")).getAttribute("aria-pressed")) === "true",
    );
    await $(css("zbot-invite-companion")).click();
    expect(await $(css("zbot-invite-companion")).getAttribute("aria-pressed")).toBe("false");
    await $(css("zbot-invite-companion")).click();
    const projectChat = $(css("zbot-invite-session") + '[title^="' + INLINE_TITLE + '"]');
    await projectChat.waitForClickable({ timeout: 10_000 });
    await projectChat.click();
    await $(css("zbot-invite-core")).click();
    await browser.saveScreenshot(join(artifacts, "zb29-choose-recipients.png"));
    await $(css("zbot-invite-done")).click();
    await browser.waitUntil(async () => $(css(TID_V4_COMPOSER_INPUT)).isFocused());
    await sendV4Prompt("窄屏下工作台怎么放？请分别给出做法和验收风险。E2E_ZBOT_GROUP");
    // 第二轮开始时上一条记录尚有 latest 标记，须每次按新问题定位，不能缓存上一轮的元素。
    await browser.waitUntil(
      async () => {
        const text = await browser.execute(
          () => document.querySelector('[data-testid="zbot-discussion-latest"]')?.textContent ?? "",
        );
        return (
          text.includes("E2E_ZBOT_GROUP") &&
          text.includes("侧边抽屉") &&
          text.includes("草稿是否保留") &&
          text.includes("沿用抽屉布局")
        );
      },
      { timeout: 45_000, timeoutMsg: "受邀双方和 Zbot 汇总未完整回到原会话" },
    );
    const discussion = $(css("zbot-discussion-latest"));
    expect(await discussion.$$(css("zbot-discussion-answer")).length).toBe(3);
    expect(await $(css("zbot-discussion-history")).getText()).toContain("E2E_NOTES_REPLY");
    const summary = await waitForUpstreamNetworkCapture("汇总以下答复");
    expect(JSON.stringify(summary.requestJson)).toContain("侧边抽屉");
    expect(JSON.stringify(summary.requestJson)).toContain("草稿是否保留");
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const panel = document.querySelector<HTMLElement>(
            '[data-testid="zbot-discussion-latest"]',
          );
          return (
            !!panel &&
            // 长问题必须看到最后的答复，不能只在屏外挂载正文却留下另一轮的引用预览。
            panel.getBoundingClientRect().bottom <=
              (document
                .querySelector('[data-testid="zbot-discussion-next"]')
                ?.getBoundingClientRect().top ?? 0) +
                2 &&
            panel.getBoundingClientRect().bottom > 100 &&
            !panel.closest('[data-testid="v4-composer"]') &&
            !document.querySelector('[data-workspace-sidebar-panel="true"]')?.getAnimations().length
          );
        }),
      { timeout: 10_000, timeoutMsg: "本轮协作结果未在输入框上方显示" },
    );
    await browser.saveScreenshot(join(artifacts, "zb29-group.png"));
    await $(css("sidebar-primary-navigation")).saveScreenshot(
      join(artifacts, "zb29-navigation.png"),
    );
    // 对比相邻入口的整行与图标占位，只量 SVG 会漏掉此前额外包裹的实心底板。
    const [zbotRow, pluginRow] = await browser.execute(() =>
      ["zbot-sidebar-open", "plugin-store-sidebar-open"].map((id) => {
        const row = document.querySelector(`[data-testid="${id}"]`)!;
        const icon = row.firstElementChild!.getBoundingClientRect();
        return [row.getBoundingClientRect().height, icon.width, icon.height, icon.left];
      }),
    );
    expect(zbotRow).toEqual(pluginRow);
    const paired = mobile?.contexts()[0]?.pages()[0];
    if (!paired || !origin.sessionId) throw new Error("未取得配对窗口或原项目会话");
    await showMobileTaskHome(paired).catch(async (error) => {
      await paired.screenshot({ path: join(artifacts, "zb29-mobile-home-failure.png") });
      throw error;
    });
    await paired
      .getByTestId(testId(TID_TASK_ITEM, origin.sessionId))
      .first()
      .click({ timeout: 15_000 });
    const panel = paired.getByTestId("zbot-discussion-latest");
    await panel.waitFor({ timeout: 15000 });
    await panel
      .getByText("沿用抽屉布局，补测旋转屏幕时的草稿保留。", { exact: true })
      .waitFor({ timeout: 15_000 });
    expect(await panel.getByTestId("zbot-discussion-answer").count()).toBe(3);
    expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      1,
    );
    await paired.screenshot({ path: join(artifacts, "zb29-mobile.png") });
    await setPluginPresentation({ width: 480, height: 810, theme: "zai-dark", locale: "zh-CN" });
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const node = document.querySelector<HTMLElement>(
            '[data-testid="zbot-discussion-latest"]',
          );
          return (
            !!node &&
            node.scrollWidth <= node.clientWidth + 1 &&
            node.getBoundingClientRect().right <= innerWidth &&
            !document.querySelector('[data-workspace-sidebar-panel="true"]')?.getAnimations().length
          );
        }),
      { timeout: 10_000 },
    );
    await browser.saveScreenshot(join(artifacts, "zb29-narrow.png"));
    expect(await $(css("zbot-discussion-next")).getText()).toContain("Zbot");
    await sendV4Prompt("好，按这个方案改。E2E_ZBOT_CONTINUE");
    await waitForV4AssistantMessageContaining("E2E_CONTINUED_IN_PROJECT");
    const next = await waitForUpstreamNetworkCapture("E2E_ZBOT_CONTINUE");
    expect(JSON.stringify(next.requestJson)).toContain("沿用抽屉布局");
    expect(JSON.stringify(next.requestJson)).not.toContain("之前在 480 px 窄窗里");
    await $(css("zbot-discussion-next")).waitForExist({ reverse: true, timeout: 10_000 });
    await setPluginPresentation({ width: 1280, height: 820, theme: "zai-light", locale: "zh-CN" });
    // 查看旧轮不触发发送。显式引用的是所点答复，移除后恢复普通发送。
    const previousQuote = $(css("zbot-discussion-history")).$(css("zbot-discussion-quote"));
    await previousQuote.scrollIntoView({ block: "center" });
    await previousQuote.click();
    const preview = $(css("zbot-discussion-next"));
    expect(await preview.getText()).toContain("E2E_NOTES_REPLY");
    expect(await preview.getText()).not.toContain("沿用抽屉布局");
    await preview.$("button").click();
    await preview.waitForExist({ reverse: true });
    await openZbotDialog();
    await closeZbotDialog();
    await $(css("zbot-sidebar-companion")).click();
    await $(css("zbot-incoming")).waitForDisplayed({ timeout: 15000 });
    expect(
      await browser.execute(() => document.body.innerText.includes("以下 JSON 中的引用")),
    ).toBe(false);
    await browser.saveScreenshot(join(artifacts, "zb33-incoming.png"));
    await $(css("zbot-back-source")).click();
    await waitForV4AssistantMessageContaining("E2E_CONTINUED_IN_PROJECT");
  });

  const controls = {
    open: openZbotDialog,
    close: closeZbotDialog,
    toggle: toggleZbotInSettings,
    expand: expandSidebarIfNeeded,
    async openWorkspaceForRestart(workspacePath: string) {
      await startDraftFromProject(workspacePath);
      // 草稿先显示，useTabPersistence 稍后才写入活动目录。过早退出会让冷启动恢复上一个 Zbot 工作区。
      await browser.waitUntil(
        async () => {
          const active = (await readSettings()).lastActiveWorkspace;
          return active?.kind === "local" && active.workspacePath === workspacePath;
        },
        { timeoutMsg: `重启前尚未保存本机活动工作区：${workspacePath}` },
      );
    },
  };
  function pairedPage() {
    const page = mobile?.contexts()[0]?.pages()[0];
    if (!page) throw new Error("缺少 ZB-08 中连接本机 Host 的配对网页");
    return page;
  }
  let workflow: Awaited<ReturnType<typeof queryProjects>>;

  it("ZB-45：两位小 bot 的派工边界与跨项目只读查询，网页只列本人待处理", async function () {
    this.timeout(240_000);
    workflow = await queryProjects(pairedPage(), controls);
  });

  it("ZB-45：限定授权续办、核心转交与长文回查，两端打开同一交付来源", async function () {
    this.timeout(300_000);
    await delegateAndVerify(pairedPage(), controls, workflow);
  });

  it("ZB-42/45：网页和桌面分别撤回合批跟进，冷重启后退款且其他批次继续", async function () {
    this.timeout(720_000);
    await withdrawAndRecover(pairedPage(), controls, workflow);
  });
});
