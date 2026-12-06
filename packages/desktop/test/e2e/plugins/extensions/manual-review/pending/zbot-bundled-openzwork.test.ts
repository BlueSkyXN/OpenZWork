import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, realpath } from "node:fs/promises";
import { AutomationRepo } from "@zcode/services/node";
import type {
  ExtensionNotificationPayload,
  NotificationsShowResult,
} from "@zcode/shared/extension-host";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { join } from "node:path";
import {
  TID_CONFIRM_DIALOG_CONFIRM,
  TID_EXTENSION_GRANT_DIALOG,
  TID_EXTENSION_PERMISSIONS_REVOKE,
  TID_NAV_PRIMARY_ITEM,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_MEMORY_SWITCH,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  DEFAULT_WORKSPACE,
  getE2EAppDataPaths,
} from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  startNewV4Draft,
  getV4ConversationState,
  getV4ModelConfig,
  sendV4PromptAndWaitAccepted,
  waitForV4AssistantMessageContaining,
  approveV4Permission,
} from "#e2e/helpers/v4-conversation";
import { getUpstreamRequestEvidence } from "#e2e/helpers/conversation-session-network";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import {
  evaluateInViewPage,
  readViewPane,
  waitWithEvidence,
  waitForViewPage,
  waitForViewPane,
} from "#e2e/helpers/extension-host-views";
import {
  capturePluginManualReview,
  getPluginList,
  clickPluginControl,
  openInstalledPluginSettingsDetail,
  openPluginManagementSettings,
  setPluginEnabledThroughUi,
  setPluginPresentation,
} from "#e2e/helpers/plugin-management-lifecycle";

const pluginId = "zbot@zcode-plugins-official";
async function waitForCreatedCompanion(name: string) {
  let message = "";
  await browser.waitUntil(
    async () => {
      const panel = await $("[data-zbot-companions]");
      const status = await panel.$('[role="status"]');
      message = (await status.isExisting()) ? await status.getText() : "";
      const names = await panel
        .$$("[data-zbot-bot-name]")
        .map((row) => row.getAttribute("data-zbot-bot-name"));
      return Boolean(message) || names.includes(name);
    },
    { timeout: 30000, timeoutMsg: "等待桌面名册显示 " + name },
  );
  if (message) throw new Error("创建 " + name + " 时 Host 返回 " + message);
}
async function verifyCompanionPlanReassignment(
  repo: AutomationRepo,
  planId: string,
  bot: { id: string; name: string; session: string },
  coreSession: string,
) {
  const records = await repo.zbotRoster();
  const original = records
    .recentRuns()
    .find((run) => run.plan === planId && run.outcome === "succeeded");
  if (!original) throw new Error("缺少小 bot 原计划的成功运行 " + planId);
  expect(original).toMatchObject({ bot: bot.id, session: bot.session });

  await openPluginManagementSettings();
  await openInstalledPluginSettingsDetail(pluginId);
  const panel = await $("[data-zbot-companions]");
  const botRow = await panel.$(`[data-zbot-bot-name="${bot.name}"]`);
  // 名册计划在其管理入口启停，普通运行设置不能再展示一个无法操作的开关。
  await panel.$(`[data-zbot-plan="${planId}"]`).waitForDisplayed({ timeout: 20000 });
  expect((await $$(`[data-zbot-plan="${planId}"]`)).length).toBe(1);
  await botRow.$("button=删除").click();
  // 删除在确认对话框里完成，默认保留本体资料。
  const removal = await $("[data-zbot-remove-dialog]");
  await removal.waitForDisplayed({ timeout: 20000 });
  await removal.$("button=删除").click();
  await removal.waitForDisplayed({ reverse: true, timeout: 20000 });

  const planRow = await panel.$('[data-zbot-plan-title="资料助手的定时"]');
  const experiment = panel.$("[data-zbot-companions-enabled]");
  await experiment.click();
  await browser.waitUntil(async () => (await experiment.getAttribute("aria-checked")) === "false");
  expect(await planRow.getText()).toContain(bot.name);
  const owner = planRow.$('button[name="zbotPlanOwner"]');
  await owner.waitForDisplayed({ timeout: 20000 });
  expect(await planRow.getText()).toContain("未归属");
  expect(await planRow.getText()).toContain(bot.session);
  expect(await repo.get(planId)).toMatchObject({ enabled: false, targetTaskId: bot.session });
  await owner.click();
  await $('[role="option"][data-value="core"]').click();
  await planRow.$('button[type="submit"]').click();

  const enabled = planRow.$('button[role="switch"]');
  await enabled.waitForDisplayed({ timeout: 20000 });
  expect(await enabled.getAttribute("aria-checked")).toBe("false");
  expect(await planRow.getText()).toContain("Zbot");
  expect(await repo.get(planId)).toMatchObject({ enabled: false, targetTaskId: coreSession });
  await enabled.click();
  await browser.waitUntil(async () => (await repo.get(planId))?.enabled === true);
  // 启用成功后走一次真实派发，确保新承接者能解析模型并完成原计划。
  const next = Date.now();
  await repo.update(planId, {}, { nextRunAt: next });
  await browser.waitUntil(
    async () => {
      const run = await repo.getRun(planId + ":" + next);
      return run?.sessionId === coreSession && run.outcome === "succeeded";
    },
    { timeout: 90000, timeoutMsg: "重新归属后核心未完成原计划" },
  );
  await experiment.click();
  await browser.waitUntil(async () => (await experiment.getAttribute("aria-checked")) === "true");
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
  expect(records.recentRuns().find((run) => run.id === original.id)).toMatchObject({
    bot: bot.id,
    session: bot.session,
    plan: planId,
  });
  await openView();
  // 核心接手原计划后会生成相同的交付文本。等原 run 的历史卡片同步完成，再从该卡片打开会话。
  const key = JSON.stringify("run/" + original.id);
  const card = await waitWithEvidence(
    async () => {
      const pane = await readViewPane(viewId);
      if (!pane?.sandbox || !pane.displayed || pane.phase !== "running") return null;
      const state = await evaluateInViewPage<{ clicked: boolean }>(
        pane.sandbox,
        `(() => {
          const section = document.getElementById("companions");
          const buttons = Array.from(document.querySelectorAll("#companionList button[data-companion-key]"));
          const button = buttons.find(b => b.dataset.companionKey === ${key});
          const hasDelivery = Boolean(button?.closest(".card")?.querySelector(".delivery")?.textContent.includes("ZBOT_PEER_SCHEDULE_RESULT"));
          if (section && !section.hidden && hasDelivery) {
            if (!section.open) section.querySelector("summary").click();
            if (button.checkVisibility()) { button.click(); return { clicked: true }; }
          }
          return { clicked: false, hasDelivery, keys: buttons.map(b => b.dataset.companionKey),
            runIds: typeof snapshot === "undefined" ? [] : snapshot.companions?.runs?.map(r => r.id),
            feedback: document.getElementById("err")?.textContent ?? "" };
        })()`,
      );
      return state && { ...state, sandbox: pane.sandbox };
    },
    (state) => state.clicked,
    "从原定时运行的历史卡片读取交付并打开会话 " + original.id,
    60000,
    500,
  );
  let activeSession: string | null = null;
  try {
    await browser.waitUntil(
      async () => {
        activeSession = (await getV4ConversationState()).sessionId;
        return activeSession === bot.session;
      },
      { timeout: 30000, timeoutMsg: "从原运行打开已归档会话" },
    );
  } catch (error) {
    const feedback = await evaluateInViewPage(
      card.sandbox,
      'document.getElementById("err")?.textContent',
    );
    const facts = await browser.execute(async (sessionId: string) => {
      type Row = {
        taskId: string;
        workspacePath: string;
        workspaceIdentity?: string;
        projectId?: string;
        archived: boolean;
      };
      const tree = await (
        window as Window & {
          __e2eProjectService?: {
            readTree(
              input: object,
            ): Promise<{ tasks: Row[]; projects: { id: string; deleted: boolean }[] }>;
          };
        }
      ).__e2eProjectService?.readTree({ includeDeleted: true });
      const row = tree?.tasks.find((r) => r.taskId === sessionId);
      return {
        indexed: !!row,
        archived: row?.archived,
        localIdentityMatchesPath: row?.workspaceIdentity === row?.workspacePath,
        projectDeleted: tree?.projects.find((p) => p.id === row?.projectId)?.deleted,
      };
    }, bot.session);
    throw new Error(
      "归档会话导航失败 " +
        JSON.stringify({ feedback, facts, activeSession, expected: bot.session }),
      { cause: error },
    );
  }
  await openPluginManagementSettings();
  await openInstalledPluginSettingsDetail(pluginId);
}
const viewId = pluginId + "/home";

async function zbotCli(...args: string[]) {
  const { homeDir, workspace } = getE2EAppDataPaths();
  const agent = join(
    process.cwd(),
    "bundled-agents",
    process.platform + "-" + process.arch,
    "glm",
    "zcode.cjs",
  );
  const result = await promisify(execFile)(process.execPath, [agent, "zbot", ...args], {
    cwd: workspace,
    env: { ...process.env, ZCODE_DATA_BASE_DIR: homeDir, HOME: homeDir, USERPROFILE: homeDir },
    // profile 先读后写，两次本机请求各有 30 秒期限。外层还需容纳进程冷启动和身份核验。
    timeout: 75_000,
  });
  return result.stdout.trim();
}
async function updateMemoryAndRetryInBrowser() {
  const link = await zbotCli("web", "--print-link");
  // WebDriver 只接收空白的本机跳转入口。一次性票据仅在隔离测试浏览器与本机服务间传递。
  const redirect = createServer((_req, res) => {
    res.writeHead(302, { location: link });
    res.end();
  });
  redirect.listen(0, "127.0.0.1");
  await once(redirect, "listening");
  const address = redirect.address();
  if (!address || typeof address === "string") throw new Error("missing test origin");
  let id: number | undefined;
  try {
    id = await browser.electron.execute(async (electron, url) => {
      const win = new electron.BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      await win.loadURL(url);
      return win.id;
    }, "http://127.0.0.1:" + address.port);
    const evalWeb = (source: string) =>
      browser.electron.execute(
        (electron, winId, js) =>
          electron.BrowserWindow.fromId(winId)?.webContents.executeJavaScript(js),
        id!,
        source,
      );
    await browser.waitUntil(
      async () => (await evalWeb('!document.getElementById("main").hidden')) === true,
      { timeout: 20000 },
    );
    await evalWeb('document.getElementById("settings").open=true;true');
    await evalWeb('document.getElementById("draftMemoryQuery").click();true');
    expect(await evalWeb('document.getElementById("prompt").value')).toContain("列出");
    await evalWeb(
      'const query = document.getElementById("prompt"); query.value="我已有的草稿"; query.dispatchEvent(new Event("input")); document.getElementById("draftMemoryQuery").click(); true',
    );
    expect(await evalWeb('document.getElementById("prompt").value')).toBe("我已有的草稿");
    await browser.waitUntil(
      async () =>
        (await evalWeb('document.getElementById("assistantName").value')) === "E2E_ZBOT_NAME",
      { timeout: 15000 },
    );
    await evalWeb(
      'document.getElementById("memory").value="E2E_ZBOT_REVISED_MEMORY";document.getElementById("profileForm").requestSubmit();true',
    );
    await browser.waitUntil(
      async () => JSON.parse(await zbotCli("profile")).memory === "E2E_ZBOT_REVISED_MEMORY",
      { timeout: 15000 },
    );
    // 收到真实 HTTP 接纳结果后丢弃响应，再刷新该独立网页。重试必须从本标签恢复原请求。
    await evalWeb(`const fetchResult = window.fetch.bind(window);
      window.fetch = async (url, options) => {
        const response = await fetchResult(url, options);
        if (url === "/action" && JSON.parse(options.body).method === "send") {
          const receipt = (await response.json()).result;
          if (!receipt?.accepted) throw Error("Expected accepted input");
          sessionStorage.setItem("testAcceptedId", receipt.requestId);
          throw Error("Dropped accepted response");
        }
        return response;
      };
      document.getElementById("prompt").value="E2E_ZBOT_LOOKUP";
      document.getElementById("composer").requestSubmit(); true`);
    await browser.waitUntil(
      async () =>
        (await evalWeb(
          'Boolean(sessionStorage.getItem("testAcceptedId")) && !document.getElementById("retry").hidden && document.getElementById("send").disabled',
        )) === true,
    );
    await evalWeb("setTimeout(() => location.reload(), 0); true");
    await browser.waitUntil(
      async () =>
        (await evalWeb(
          'performance.getEntriesByType("navigation")[0]?.type === "reload" && !document.getElementById("main")?.hidden && document.getElementById("retry")?.hidden === false',
        )) === true,
      { timeout: 15000 },
    );
    expect(
      await evalWeb(
        'JSON.parse(sessionStorage.getItem("openzwork.zbot.pendingInputs.v2"))[0].requestId === sessionStorage.getItem("testAcceptedId")',
      ),
    ).toBe(true);
    // 原回执留在本标签。另一个输入能经同一入口送达，之后仍按原 ID 核对第一条。
    await evalWeb(`const draft = document.getElementById("prompt");
      draft.value="E2E_ZBOT_INDEPENDENT"; draft.dispatchEvent(new Event("input"));
      document.getElementById("composer").requestSubmit(); true`);
    await browser.waitUntil(
      async () =>
        (await readState()).messages.some(
          (message) =>
            message.role === "assistant" && message.text.includes("ZBOT_INDEPENDENT_ACCEPTED"),
        ),
      { timeout: 30000 },
    );
    expect(
      await evalWeb(
        'JSON.parse(sessionStorage.getItem("openzwork.zbot.pendingInputs.v2"))[0].requestId === sessionStorage.getItem("testAcceptedId")',
      ),
    ).toBe(true);
    await evalWeb('document.getElementById("retry").click(); true');
    await browser.waitUntil(
      async () =>
        (await evalWeb(
          '!sessionStorage.getItem("openzwork.zbot.pendingInputs.v2") && document.getElementById("retry").hidden && !document.getElementById("send").disabled && !document.getElementById("err").textContent',
        )) === true,
      { timeout: 15000 },
    );
    expect(
      (await readState()).messages.filter(
        (message) => message.role === "user" && message.text === "E2E_ZBOT_LOOKUP",
      ),
    ).toHaveLength(1);
  } finally {
    if (id)
      await browser.electron.execute(
        (electron, winId) => electron.BrowserWindow.fromId(winId)?.destroy(),
        id,
      );
    redirect.close();
  }
}
async function openView() {
  const nav = await $(`[data-testid="${TID_NAV_PRIMARY_ITEM}"][data-extension-item="${viewId}"]`);
  await nav.waitForDisplayed({ timeout: 60000 });
  await nav.click();
  const pane = await waitForViewPane(
    viewId,
    (p) => p.phase === "running" && p.displayed && !!p.sandbox,
    "Zbot 面板运行",
  );
  return pane.sandbox!;
}
/** 在 Main 截获这一条系统通知并点击，使用真实 preload、视图打开和滚动链路。 */
async function clickAssignmentNotification(key: string, previousSandbox: string) {
  const anchor = createHash("sha256").update(key).digest("hex");
  await browser.electron.execute((electron) => {
    const scope = globalThis as typeof globalThis & { restoreZbotNotification?: () => void };
    const focused = electron.BrowserWindow.prototype.isFocused;
    const show = electron.Notification.prototype.show;
    electron.BrowserWindow.prototype.isFocused = () => false;
    electron.Notification.prototype.show = function () {
      if (this.title === "预算委托通知回放") this.emit("click");
    };
    scope.restoreZbotNotification = () => {
      electron.BrowserWindow.prototype.isFocused = focused;
      electron.Notification.prototype.show = show;
      delete scope.restoreZbotNotification;
    };
  });
  try {
    const result = await browser.execute(
      (plugin, view, target) =>
        (
          window as unknown as {
            zcode: {
              showExtensionNotification(
                input: ExtensionNotificationPayload,
              ): Promise<NotificationsShowResult>;
            };
          }
        ).zcode.showExtensionNotification({
          pluginId: plugin,
          viewId: view,
          anchor: target,
          title: "预算委托通知回放",
          body: "E2E",
        }),
      pluginId,
      viewId,
      anchor,
    );
    expect(result.shown).toBe(true);
    const pane = await waitForViewPane(
      viewId,
      (p) => p.phase === "running" && !!p.sandbox && p.sandbox !== previousSandbox,
      "通知打开原委托",
    );
    await browser.waitUntil(
      async () =>
        (await evaluateInViewPage(
          pane.sandbox!,
          "document.activeElement?.closest('[data-assignment]')?.dataset.assignment",
        )) === key,
      { timeout: 15000, timeoutMsg: "点旧委托的通知应聚焦旧委托" },
    );
    return pane.sandbox!;
  } finally {
    await browser.electron.execute(() =>
      (
        globalThis as typeof globalThis & { restoreZbotNotification?: () => void }
      ).restoreZbotNotification?.(),
    );
  }
}
async function send(sandbox: string, prompt: string) {
  await evaluateInViewPage(
    sandbox,
    `document.getElementById("prompt").value=${JSON.stringify(prompt)};document.getElementById("composer").requestSubmit();true`,
  );
}
async function approve(sandbox: string, label = "允许一次") {
  await waitForViewPage(viewId, (p) => p.text.includes(label), "Zbot 展示工具审批");
  await evaluateInViewPage(
    sandbox,
    `[...document.querySelectorAll("#attention button")].find(b=>b.textContent===${JSON.stringify(label)}).click();true`,
  );
}
function pluginDataPath() {
  return join(getE2EAppDataPaths().storageRoot, "cli", "plugins", "data", pluginId);
}
async function readState() {
  return JSON.parse(await zbotCli("status")) as {
    brainId: string;
    items: { key: string; status: string; sessionId: string }[];
    messages: { role: string; text: string }[];
  };
}
describe("Zbot 随包桌面助理", () => {
  afterEach(async function () {
    if (this.currentTest?.state !== "failed" || !process.env.E2E_PROVIDER_CAPTURE_PATH) return;
    const requests = await getUpstreamRequestEvidence({});
    console.info(
      "[zbot-replay]",
      requests.slice(-8).map(({ fixtureId, statusCode, requestJson }) => {
        const content = JSON.stringify(requestJson) ?? "";
        return { fixtureId, statusCode, rosterIncluded: content.includes("整理会议资料。") };
      }),
    );
  });
  after(async () => {
    await clearAppData();
  });
  it("启用授权，交办和续办同一任务，重启后恢复大脑和两个独立操作", async function () {
    this.timeout(480000);
    await prepareV4ConversationE2E();
    await setPluginPresentation({ locale: "zh-CN", theme: "zai-light", width: 1360, height: 900 });
    expect((await getPluginList()).plugins.find((p) => p.id === pluginId)?.enabled).toBe(false);
    await openPluginManagementSettings();
    await setPluginEnabledThroughUi(pluginId, true, "manage");
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    let sandbox = await openView();
    await waitForViewPage(viewId, (p) => p.text.includes("授予会话权限"), "待授权");
    await evaluateInViewPage(sandbox, 'document.getElementById("grant").click();true');
    const grant = await $(
      `[data-testid="${TID_EXTENSION_GRANT_DIALOG}"] [data-testid="${TID_CONFIRM_DIALOG_CONFIRM}"]`,
    );
    await grant.waitForDisplayed({ timeout: 20000 });
    await grant.click();
    await waitForViewPage(viewId, (p) => p.text.includes("交给 Zbot"), "授权完成");
    const autoControl = 'document.getElementById("automatic")';
    expect(await evaluateInViewPage(sandbox, autoControl + ".checked")).toBe(false);
    await evaluateInViewPage(
      sandbox,
      'document.getElementById("settings").open=true; ' + autoControl + ".click(); true",
    );
    await browser.waitUntil(
      async () => (await evaluateInViewPage(sandbox, autoControl + ".checked")) === true,
    );
    const initial = JSON.parse(
      await zbotCli(
        "profile",
        "--name",
        "E2E_ZBOT_NAME",
        "--role",
        "E2E_ZBOT_ROLE",
        "--memory",
        "E2E_ZBOT_PERSONAL_MEMORY",
      ),
    );
    expect(initial.name).toBe("E2E_ZBOT_NAME");
    expect(JSON.parse(await zbotCli("send", "E2E_ZBOT_DELEGATE")).accepted).toBe(true);
    await approve(sandbox);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_ASSIGNED") && p.text.includes("已完成"),
      "首项委托完成",
    );
    // ZB-16：核心的派工由本人从原生设置授权，目标写入仍须回到原会话处理。
    const delegatedId = (await readState()).items[0]?.sessionId;
    if (!delegatedId) throw new Error("缺少首笔派工的目标会话");
    await openPluginManagementSettings();
    await openInstalledPluginSettingsDetail(pluginId);
    const targetChoice = await $('button[name="zbotDispatchSession"]');
    await targetChoice.waitForDisplayed({ timeout: 20000 });
    await targetChoice.waitForEnabled({ timeout: 20000 });
    await targetChoice.click();
    await $(`[role="option"][data-value="${delegatedId}"]`).click();
    await $('button[name="saveZbotDispatch"]').click();
    await browser.waitUntil(async () =>
      (await $("[data-zbot-dispatch-status]").getText()).includes("已保存"),
    );
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    sandbox = await openView();
    await send(sandbox, "E2E_ZBOT_FOLLOW");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("等你处理"),
      "目标任务申请写入，助理提示去原任务处理",
    );
    await capturePluginManualReview("ZB-03", "needs-attention");
    await evaluateInViewPage(sandbox, 'document.querySelector("#tasks button").click();true');
    await approveV4Permission();
    await waitForV4AssistantMessageContaining("ZBOT_SECOND_FINISHED", 30000);
    sandbox = await openView();
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_FOLLOWED") && p.text.split("已完成").length === 3,
      "续办完成",
    );
    const original = await readState();
    const pluginWorkspace = join(pluginDataPath(), "workspace");
    const installed = (await getPluginList(pluginWorkspace)).plugins.find((p) => p.id === pluginId);
    expect(installed?.dataPath).toBe(pluginDataPath());
    expect(installed?.enabled).toBe(true);
    expect(original.items).toHaveLength(2);
    const [first, second] = original.items;
    if (!first || !second) throw new Error("缺少委托回执");
    expect(first.sessionId).toBeTruthy();
    expect(first.sessionId).toBe(second.sessionId);
    expect(first.key).not.toBe(second.key);
    sandbox = await clickAssignmentNotification(second.key, sandbox);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_TARGET_FINISHED") && p.text.includes("ZBOT_SECOND_FINISHED"),
      "两次委托分别交付本轮答复",
    );
    await evaluateInViewPage(
      sandbox,
      '[...document.querySelectorAll("#tasks button")].find(b=>b.textContent==="阅读完整答复").click();true',
    );
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_DELIVERY_LAST_LINE"),
      "完整答复可在 Zbot 阅读",
    );
    await evaluateInViewPage(sandbox, 'document.getElementById("closeDelivery").click();true');
    await capturePluginManualReview("ZB-02", "two-operations");
    await send(sandbox, "E2E_ZBOT_QUESTION");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_QUESTION_CHOICE"),
      "助理面板展示提问",
    );
    await evaluateInViewPage(
      sandbox,
      'document.querySelector("#attention input[value=ZBOT_CHOICE_B]").click();[...document.querySelectorAll("#attention button")].find(b=>b.textContent.includes("提交回答")).click();true',
    );
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_ANSWER_RECEIVED"),
      "用户答案交给大脑",
    );
    await updateMemoryAndRetryInBrowser();
    expect(JSON.parse(await zbotCli("status")).brainId).toBe(original.brainId);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_HISTORY_SOURCE_VERIFIED"),
      "从项目原任务找回前一轮的记录",
    );
    await evaluateInViewPage(sandbox, 'document.querySelector("#tasks button").click();true');
    await waitForV4AssistantMessageContaining("ZBOT_SECOND_FINISHED", 30000);
    sandbox = await openView();
    await send(sandbox, "E2E_ZBOT_HOOK");
    await approve(sandbox);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_WEB_TOOL_VERIFIED"),
      "助理调用 WebFetch，由工具自己的地址策略处理本机地址",
    );
    const wake = Promise.withResolvers<string>();
    let coldStatus: Promise<number> | undefined;
    let output = "",
      failure = "";
    await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE, {
      async afterElectronProcessExit() {
        // 原 Electron 进程退出后才启动客户端。测试接管系统 URL 打开动作，指向原隔离配置。
        const { runZbotClient } = await import("@openzwork/zbot-plugin/client");
        coldStatus = runZbotClient(["status", "--wake"], {
          dataRoot: async () => getE2EAppDataPaths().storageRoot,
          open: async (url) => {
            wake.resolve(url);
          },
          stdout: {
            write: (text) => {
              output += text;
            },
          },
          stderr: {
            write: (text) => {
              failure += text;
            },
          },
        });
        const url = await Promise.race([wake.promise, coldStatus.then(() => "")]);
        expect(url).toBe("openzwork://zbot/open");
      },
    });
    expect(await coldStatus).toBe(0);
    expect(failure).toBe("");
    expect(JSON.parse(output).brainId).toBe(original.brainId);
    sandbox = await openView();
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_FOLLOWED") && p.text.includes("已完成"),
      "重启后原会话与委托仍可见",
    );
    expect((await readState()).brainId).toBe(original.brainId);
    expect((await readState()).items).toEqual(original.items);
    const report = await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_PROGRESS_REPORTED"),
      "重启后合并两个操作的回报",
      95000,
    );
    expect(report.text).not.toContain("[Zbot operation update v1]");
    expect(
      (await readState()).messages.filter(
        (message) =>
          message.role === "assistant" && message.text.includes("ZBOT_PROGRESS_REPORTED"),
      ),
    ).toHaveLength(1);
    await capturePluginManualReview("ZB-03", "progress-report");
    await send(sandbox, "E2E_ZBOT_SAVED_APPROVAL");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_SAVED_APPROVAL_RETURNED") && p.text.split("已完成").length === 4,
      "重启后复用本人保存的同项目续办规则",
    );
    await evaluateInViewPage(
      sandbox,
      `[...document.querySelectorAll("#tasks [data-assignment]")].find(e=>e.textContent.includes("ZBOT_TARGET_FINISHED")).querySelector("[data-revise]").click();true`,
    );
    await send(sandbox, "E2E_ZBOT_REVISE_FIRST");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_REVISED_FIRST"),
      "指定第一份交付返工并核对新回执",
    );
    await startNewV4Draft();
    await sendV4PromptAndWaitAccepted(
      "E2E_ZBOT_MANUAL_QUESTION",
      "E2E_ZBOT_MANUAL_QUESTION",
      "普通会话已接纳手动提问",
    );
    const manualId = (await getV4ConversationState()).sessionId;
    expect(manualId).toBeTruthy();
    sandbox = await openView();
    await evaluateInViewPage(sandbox, 'document.getElementById("chatSearch").requestSubmit();true');
    const selector = '[data-chat="' + manualId + '"]';
    await browser.waitUntil(
      async () =>
        Boolean(
          await evaluateInViewPage(
            sandbox,
            `!!document.querySelector(${JSON.stringify(selector)})`,
          ),
        ),
      { timeout: 30000, timeoutMsg: "可从 Zbot 找到手动创建的会话" },
    );
    await evaluateInViewPage(
      sandbox,
      `document.querySelector(${JSON.stringify(selector)}).click();true`,
    );
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_MANUAL_CHOICE") && p.text.includes("仅试点一个部门"),
      "Zbot 显示非委托会话的普通问题",
    );
    await evaluateInViewPage(
      sandbox,
      'document.querySelector("#chatQuestions details summary").click();true',
    );
    await waitForViewPage(viewId, (p) => p.text.includes("试点名单由财务部维护"), "查看选项预览");
    await evaluateInViewPage(
      sandbox,
      'document.querySelector("#chatQuestions input[type=radio]").click();document.querySelector("#chatQuestions button[type=submit]").click();true',
    );
    await waitForViewPage(viewId, (p) => p.text.includes("回答已提交"), "本人回答取得宿主回执");
    await evaluateInViewPage(sandbox, 'document.getElementById("openQuestionChat").click();true');
    await waitForV4AssistantMessageContaining("ZBOT_MANUAL_ANSWER_RECEIVED", 30000);
    sandbox = await openView();
    await zbotCli("reports", "off");
    await send(sandbox, "E2E_ZBOT_CREATE_SCHEDULE");
    await approve(sandbox);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_SCHEDULE_CREATED"),
      "本人批准创建定时",
    );
    await evaluateInViewPage(sandbox, 'document.getElementById("scheduled").open=true;true');
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("Zbot 定时核对") && p.text.replace(/\s/g, "").includes("每15分钟"),
      "定时概览显示实际频率",
    );
    const tally = String(
      await evaluateInViewPage(
        sandbox,
        'document.querySelector("#scheduleOverview strong").textContent',
      ),
    );
    const used = Number(/(\d+)\s*\//.exec(tally)?.[1]);
    expect(Number.isFinite(used)).toBe(true);
    const projectRoot = join(getE2EAppDataPaths().workspace, "zbot-project-assistant");
    await mkdir(projectRoot, { recursive: true });
    const projectId = await browser.execute(async (root: string) => {
      const service = (
        window as Window & {
          __e2eProjectService?: {
            saveProject(input: {
              name: string;
              roots: string[];
              primaryRoot: string;
            }): Promise<{ id: string }>;
          };
        }
      ).__e2eProjectService;
      if (!service) throw new Error("项目服务尚未就绪");
      return (await service.saveProject({ name: "项目助理验收", roots: [root], primaryRoot: root }))
        .id;
    }, projectRoot);
    await openPluginManagementSettings();
    await openInstalledPluginSettingsDetail(pluginId);
    const experimental = await $("[data-zbot-companions-enabled]");
    await experimental.waitForDisplayed({ timeout: 20000 });
    // 名册尚在加载时，桌面已显示禁用的开关。此时 WebDriver 点击会返回成功，却没有变更。
    await experimental.waitForEnabled({ timeout: 20000 });
    expect(await experimental.getAttribute("aria-checked")).toBe("false");
    await experimental.click();
    const companionName = $('input[name="zbotCompanionName"]');
    await companionName.waitForDisplayed({ timeout: 20000 });
    await companionName.setValue("资料助手");
    await $('textarea[name="zbotCompanionRole"]').setValue("整理会议资料。");
    await $('button[name="createZbotCompanion"]').click();
    await waitForCreatedCompanion("资料助手");
    await $('button[name="zbotCompanionProject"]').click();
    await $(`[role="option"][data-value="${projectId}"]`).click();
    expect(await $("[data-zbot-companions]").getText()).toContain("共用项目记忆");
    await $('input[name="zbotCompanionName"]').setValue("项目搭档");
    await $('textarea[name="zbotCompanionRole"]').setValue("整理本项目的约定。");
    await $('button[name="createZbotCompanion"]').click();
    await waitForCreatedCompanion("项目搭档");
    const companionRepo = new AutomationRepo(
      join(getE2EAppDataPaths().storageRoot, "v2", "tasks-index.sqlite"),
    );
    try {
      const bots = (await companionRepo.zbotRoster()).list();
      const assistant = bots.find((bot) => bot.name === "项目搭档");
      expect(assistant).toBeDefined();
      expect(await realpath(assistant!.workspace)).toBe(await realpath(projectRoot));
      expect(assistant!.session).not.toBe(bots.find((bot) => bot.name === "资料助手")?.session);
    } finally {
      companionRepo.close();
    }
    const daily = await $('input[name="daily"]');
    await daily.waitForDisplayed({ timeout: 20000 });
    await daily.setValue(String(used + 2));
    await $('form:has(input[name="daily"]) button[type="submit"]').click();
    await browser.waitUntil(async () =>
      (await $('form:has(input[name="daily"]) [role="status"]').getText()).includes("已保存"),
    );
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    sandbox = await openView();
    const scheduledDatabase = join(getE2EAppDataPaths().storageRoot, "v2", "tasks-index.sqlite");
    const scheduledRepo = new AutomationRepo(scheduledDatabase);
    try {
      const plan = (
        await scheduledRepo.list({ workspacePath: join(pluginDataPath(), "workspace") })
      ).find((p) => p.targetTaskId === original.brainId && p.title === "Zbot 定时核对");
      expect(plan?.scheduleRule?.interval).toBe(15);
      expect(plan?.nextRunAt).toBeGreaterThan(Date.now());
      const dueNow = () => {
        const db = new DatabaseSync(scheduledDatabase);
        try {
          db.prepare(
            "UPDATE automations SET next_run_at=? WHERE automation_id=? AND running=0",
          ).run(Date.now(), plan!.automationId);
        } finally {
          db.close();
        }
      };
      dueNow();
      await waitForViewPage(
        viewId,
        (p) =>
          p.text.includes("ZBOT_TIMED_SUMMARY") && p.text.includes("ZBOT_TIMED_COMPANION_DELIVERY"),
        "核心定时转交并带回资料助手的交付",
      );
      await browser.waitUntil(
        async () =>
          (await scheduledRepo.listRuns(plan!.automationId)).some(
            (r) => r.sessionId === original.brainId && r.outcome === "succeeded",
          ),
        { timeout: 35000 },
      );
      // 超额跳过前给计划指定另一种模式，确保跳过的轮次不会改写核心会话的设置。
      await scheduledRepo.update(plan!.automationId, { mode: "guarded" });
      dueNow();
      await browser.waitUntil(
        async () =>
          (await scheduledRepo.listRuns(plan!.automationId)).some(
            (r) => r.dispatchStatus === "skipped" && r.error?.includes("上限"),
          ),
        { timeout: 60000 },
      );
      await evaluateInViewPage(
        sandbox,
        'document.getElementById("scheduled").open=true;document.getElementById("refreshSchedule").click();true',
      );
      await waitForViewPage(
        viewId,
        (p) =>
          p.text.includes("今日自动运行已达上限") && p.text.includes(`${used + 2} / ${used + 2}`),
        "核心定时与小 bot 转交各计一轮",
      );
      await evaluateInViewPage(sandbox, 'document.getElementById("original").click();true');
      await browser.waitUntil(
        async () =>
          (await getV4ConversationState()).sessionId === original.brainId &&
          Boolean((await getV4ModelConfig()).mode),
        { timeout: 30000 },
      );
      expect((await getV4ModelConfig()).mode).toBe("build");
      sandbox = await openView();
    } finally {
      scheduledRepo.close();
    }

    // 已达自动额度时，本人转交名册内的会话仍走真实 CLI 工具，目标结果进入委托。
    await send(sandbox, "E2E_ZBOT_USE_COMPANION");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("E2E_COMPANION_RETURNED") && p.text.includes("E2E_COMPANION_DELIVERY"),
      "核心转交小 bot 并带回交付",
    );
    await $('button[name="zbotWorkspaceMemory"]').click();
    await $(`[data-testid="${TID_SETTINGS_MEMORY_SWITCH}"]`).waitForDisplayed({ timeout: 20000 });
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await openPluginManagementSettings();
    await openInstalledPluginSettingsDetail(pluginId);
    await $('input[name="daily"]').setValue(String(used + 4));
    await $('input[name="minutes"]').setValue("1");
    await $('form:has(input[name="daily"]) button[type="submit"]').click();
    await browser.waitUntil(async () =>
      (await $('form:has(input[name="daily"]) [role="status"]').getText()).includes("已保存"),
    );
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    sandbox = await openView();
    const peerPlans = new AutomationRepo(scheduledDatabase);
    try {
      const bot = (await peerPlans.zbotRoster()).list().find((item) => item.name === "资料助手");
      if (!bot) throw new Error("缺少资料助手的原会话");
      const dueAt = Date.now() - 90_000;
      const peerPlan = await peerPlans.create(
        {
          workspacePath: bot.workspace,
          targetTaskId: bot.session,
          title: "资料助手的定时",
          prompt: "E2E_ZBOT_PEER_SCHEDULE",
          cronExpr: "0 */12 * * *",
          scheduleRule: { interval: 12, unit: "hourly", hour: 0, minute: 0, anchorAt: dueAt },
          recurring: true,
        },
        { nextRunAt: dueAt },
      );
      await evaluateInViewPage(sandbox, 'document.getElementById("companions").open=true;true');
      await waitForViewPage(
        viewId,
        (p) => p.text.includes("ZBOT_PEER_SCHEDULE_RESULT"),
        "核心面板展示小 bot 本次定时答复",
        90000,
      );
      await verifyCompanionPlanReassignment(
        peerPlans,
        peerPlan.automationId,
        bot,
        original.brainId,
      );
    } finally {
      peerPlans.close();
    }
    await clickPluginControl(TID_EXTENSION_PERMISSIONS_REVOKE, { pluginId });
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await openView();
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("授予会话权限") && !p.text.includes("ZBOT_ASSIGNED"),
      "撤权后隐藏会话和委托",
    );
    // ZB-18：在隔离数据库准备一个当前到期的计划，派发和跳过仍走真实 scheduler、Main 与 Host。
    const repo = new AutomationRepo(
      join(getE2EAppDataPaths().storageRoot, "v2", "tasks-index.sqlite"),
    );
    try {
      const schedule = await repo.create(
        {
          workspacePath: join(pluginDataPath(), "workspace"),
          targetTaskId: original.brainId,
          title: "撤权后的跟进",
          prompt: "E2E_ZBOT_REVOKED_SCHEDULE",
          recurring: false,
          cronExpr: "* * * * *",
        },
        { nextRunAt: Date.now() },
      );
      await browser.waitUntil(
        async () =>
          (await repo.listRuns(schedule.automationId)).some(
            (run) => run.dispatchStatus === "skipped" && run.error?.includes("授权"),
          ),
        { timeout: 60000, timeoutMsg: "撤权后的定时没有留下跳过记录" },
      );
      const [run] = await repo.listRuns(schedule.automationId);
      expect(run?.sessionId).toBeUndefined();
      expect((await repo.get(schedule.automationId))?.runCount).toBe(0);
    } finally {
      repo.close();
    }
  });
});
