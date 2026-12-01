import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  TID_CONFIRM_DIALOG_CONFIRM,
  TID_EXTENSION_GRANT_DIALOG,
  TID_EXTENSION_PERMISSIONS_REVOKE,
  TID_NAV_PRIMARY_ITEM,
  TID_SETTINGS_BACK_BUTTON,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  DEFAULT_WORKSPACE,
  getE2EAppDataPaths,
} from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  waitForV4AssistantMessageContaining,
  approveV4Permission,
} from "#e2e/helpers/v4-conversation";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import {
  evaluateInViewPage,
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
const viewId = pluginId + "/home";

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
async function send(sandbox: string, prompt: string) {
  await evaluateInViewPage(
    sandbox,
    `document.getElementById("prompt").value=${JSON.stringify(prompt)};document.getElementById("composer").requestSubmit();true`,
  );
}
async function approve(sandbox: string, label = "允许一次") {
  await waitForViewPage(viewId, (p) => p.text.includes(label), "Zbot 展示派工审批");
  await evaluateInViewPage(
    sandbox,
    `[...document.querySelectorAll("#attention button")].find(b=>b.textContent===${JSON.stringify(label)}).click();true`,
  );
}
function stateFile() {
  return join(getE2EAppDataPaths().storageRoot, "cli", "plugins", "data", pluginId, "state.json");
}
async function readState() {
  return JSON.parse(await readFile(stateFile(), "utf8")) as {
    brainId: string;
    items: { status: string; operation: { sessionId: string; commandId: string } }[];
  };
}
describe("Zbot 随包桌面助理", () => {
  after(async () => {
    await clearAppData();
  });
  it("启用授权，交办和续办同一任务，重启后恢复大脑和两个独立操作", async function () {
    this.timeout(360000);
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
    await send(sandbox, "E2E_ZBOT_DELEGATE");
    await approve(sandbox);
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_ASSIGNED") && p.text.includes("已完成"),
      "首项委托完成",
    );
    await send(sandbox, "E2E_ZBOT_FOLLOW");
    await approve(sandbox, "始终允许本项目");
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
    const pluginWorkspace = join(dirname(stateFile()), "workspace");
    const installed = (await getPluginList(pluginWorkspace)).plugins.find((p) => p.id === pluginId);
    expect(installed?.dataPath).toBe(dirname(stateFile()));
    expect(installed?.enabled).toBe(true);
    expect(original.items).toHaveLength(2);
    const [first, second] = original.items;
    if (!first || !second) throw new Error("缺少委托回执");
    expect(first.operation.sessionId).toBe(second.operation.sessionId);
    expect(first.operation.commandId).not.toBe(second.operation.commandId);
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
    await send(sandbox, "E2E_ZBOT_LOOKUP");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_HISTORY_SOURCE_VERIFIED"),
      "从项目原任务找回前一轮的记录",
    );
    await evaluateInViewPage(sandbox, 'document.querySelector("#tasks button").click();true');
    await waitForV4AssistantMessageContaining("ZBOT_SECOND_FINISHED", 30000);
    sandbox = await openView();
    await send(sandbox, "E2E_ZBOT_HOOK");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_WORKSPACE_HOOK_VERIFIED"),
      "岗位工作区的联网 hook 由 CLI 执行",
    );
    await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE);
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
    const saved = JSON.parse(await readFile(stateFile(), "utf8"));
    expect(saved.autoCommands).toHaveLength(1);
    expect(saved.events).toHaveLength(0);
    await capturePluginManualReview("ZB-03", "progress-report");
    await send(sandbox, "E2E_ZBOT_SAVED_APPROVAL");
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("ZBOT_SAVED_APPROVAL_RETURNED") && p.text.split("已完成").length === 4,
      "重启后复用本人保存的同项目续办规则",
    );
    await openPluginManagementSettings();
    await openInstalledPluginSettingsDetail(pluginId);
    await clickPluginControl(TID_EXTENSION_PERMISSIONS_REVOKE, { pluginId });
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await openView();
    await waitForViewPage(
      viewId,
      (p) => p.text.includes("授予会话权限") && !p.text.includes("ZBOT_ASSIGNED"),
      "撤权后隐藏会话和委托",
    );
  });
});
