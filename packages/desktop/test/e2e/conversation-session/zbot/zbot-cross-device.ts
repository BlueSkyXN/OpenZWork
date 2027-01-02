import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "playwright-core";
import { testId, TID_TASK_ITEM, TID_V4_QUEUE_ITEM_DELETE } from "@zcode/shared/test-ids";
import { appControlToolBlock, readAppControlToolResult } from "#e2e/helpers/app-control-evidence";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { DEFAULT_WORKSPACE, getE2EAppDataPaths, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { isIsolatedE2EHomeDir } from "#e2e/helpers/e2e-runtime-paths";
import { openMobilePairingPage } from "#e2e/helpers/mobile-pairing";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import type { E2ENetworkCaptureArtifact } from "#e2e/helpers/network-capture-proxy";
import {
  ensureProjectExpanded,
  selectNativeProjectDirectories,
  startDraftFromProject,
} from "#e2e/helpers/project-sidebar";
import { waitForUpstreamNetworkCapture } from "#e2e/helpers/upstream-capture";
import {
  approveV4Permission,
  clickV4QueueItemDelete,
  denyV4PermissionWithFeedback,
  getV4PaneSnapshot,
  getV4QueueItems,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4PermissionDialog,
  waitForV4QueueCount,
} from "#e2e/helpers/v4-conversation";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";

type Session = { sessionId: string; sourceServerId: string; workspacePath: string };
type History = { session: Session; messages: { role: string; id: string; text: string }[] };
type Receipt = { admission: string; session: Session; operation: { commandId: string } };
type Delegation = {
  id: string;
  commandId: string;
  target: string;
  status: string;
  revisionOf: string | null;
};
type ReportEvent = {
  title: string;
  sessionId: string;
  commandId: string;
  status: string;
  reply?: string;
  detail?: string;
  firstMessageId?: string;
  lastMessageId?: string;
  originalLength?: number;
};
type Report = {
  id: string;
  recipient: string;
  commandId: string | null;
  attempt: number;
  state: string;
  events: ReportEvent[];
};
type Operation = { core: string; source: string; target: string; writer: string; project: string };
type Controls = {
  open: () => Promise<void>;
  close: () => Promise<void>;
  toggle: () => Promise<void>;
  expand: () => Promise<boolean>;
  openWorkspaceForRestart: (workspacePath: string) => Promise<void>;
};

const paths = getE2EAppDataPaths();
const byId = (id: string) => $('[data-testid="' + id + '"]');
const longTitle = "E2E_ZB45_DELIVER";
const notesTitle = "E2E_ZB45_NOTES";
const failed = "E2E_ZB45_START_FAILED";
const targetMarker = (id: string) => "E2E_ZB45_TARGET_SESSION_ID:" + id;
const coreTitle = "Zbot 跟进结果（批次 ";
const projectName = "E2E_ZB45_Project_B";
const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR!;
const evidence: Record<string, unknown> = {};

function requireSandbox() {
  if (!isIsolatedE2EHomeDir(paths.homeDir) || process.env.E2E_PROVIDER_HTTP_MODE !== "replay")
    throw new Error("ZB-42/45 只在隔离 HOME 和本机回放服务中运行");
}

// 只观察独立 WDIO HOME。授权、撤回、结算与恢复全走产品路径，不向任一账本写入夹具。
function inspect<T>(file: string, read: (db: DatabaseSync) => T): T {
  requireSandbox();
  const db = new DatabaseSync(join(paths.storageRoot, file), { readOnly: true, timeout: 3000 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function assistant(name: string) {
  return inspect("v2/zbot.sqlite", (db) => {
    const ref = db
      .prepare(
        "SELECT session_id AS sessionId,session_workspace_path AS workspacePath,source_server_id AS sourceServerId FROM zbot_assistants WHERE id=? OR name=?",
      )
      .get(name, name);
    if (!ref?.sessionId || ref.sourceServerId !== "local")
      throw new Error("未绑定本机助理 " + name);
    return ref as Session;
  });
}

function delegations() {
  return inspect(
    "v2/zbot.sqlite",
    (db) =>
      db
        .prepare(
          "SELECT id,command_id AS commandId,session_id AS target,status,revision_of AS revisionOf,title,assistant_id AS owner FROM zbot_delegations ORDER BY rowid",
        )
        .all() as (Delegation & { title: string; owner: string })[],
  );
}

function reports() {
  return inspect("v2/zbot.sqlite", (db) =>
    db
      .prepare(
        "SELECT id,command_id AS commandId,target_session AS recipient,attempt,state,events FROM zbot_reports",
      )
      .all()
      .map((row) => {
        const body = JSON.parse(String(row.events));
        return { ...row, events: Array.isArray(body) ? body : body.events } as Report;
      }),
  );
}

function reserved(id: string) {
  return inspect("v2/zbot.sqlite", (db) =>
    Boolean(db.prepare("SELECT 1 FROM zbot_automatic_turns WHERE id=? AND skipped=0").get(id)),
  );
}

function inputs(session: string, marker = "") {
  return inspect("cli/db/db.sqlite", (db) =>
    db
      .prepare(
        "SELECT id,status,status_reason AS reason,delivery,json_extract(payload,'$.text') AS text,coalesce(json_extract(payload,'$.conversationInputIntent.sourceCommandId'),json_extract(payload,'$.intent.sourceCommandId')) AS commandId FROM session_input WHERE session_id=? AND instr(payload,?)>0 ORDER BY rowid",
      )
      .all(session, marker),
  );
}

function taskIds() {
  return inspect("v2/tasks-index.sqlite", (db) =>
    db
      .prepare("SELECT task_id FROM tasks ORDER BY task_id")
      .all()
      .map((r) => r.task_id),
  );
}

async function captured() {
  const path = process.env.E2E_PROVIDER_CAPTURE_PATH;
  if (!path) throw new Error("缺少回放请求记录");
  const artifact = JSON.parse(await readFile(path, "utf8")) as E2ENetworkCaptureArtifact;
  return artifact.records.filter((r) => r.method === "POST" && r.path.includes("/messages"));
}

async function result<T>(name: string): Promise<T> {
  const id = "toolu_sct45_" + name;
  const request = (await waitForUpstreamNetworkCapture(id)).requestJson;
  return readAppControlToolResult<T>(request, id, {});
}

async function rejected(name: string, target: string) {
  const id = "toolu_sct45_" + name;
  const request = (await waitForUpstreamNetworkCapture(id)).requestJson;
  expect(appControlToolBlock(request, "tool_use", id).input?.sessionId).toBe(target);
  const error = appControlToolBlock(request, "tool_result", id);
  expect(error.is_error).toBe(true);
  return JSON.stringify(error.content);
}

async function idle(sessionId: string) {
  await waitForV4ConversationState(
    (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
    "原会话未回到空闲状态 " + sessionId,
    45000,
  );
}

async function reply(text: string, session: string, timeout = 45000) {
  await waitForV4AssistantMessageContaining(text, timeout);
  await idle(session);
}

async function desktopCore(core: string, controls: Controls) {
  await browser.waitUntil(controls.expand, { timeout: 15000 });
  await byId("zbot-sidebar-open").click();
  await waitForV4Pane((s) => s.sessionId === core, "桌面未打开原核心会话");
  if (!(await byId("zbot-dialog").isDisplayed())) await controls.open();
  await byId("zbot-workbench-refresh").click();
}

function mobilePane(page: Page, id: string) {
  return page.locator('[data-testid^="v4-session-pane-"][data-session-id="' + id + '"]');
}

async function mobileCore(page: Page, core: string) {
  await showMobileTaskHome(page);
  await page.getByTestId("zbot-sidebar-open").click();
  await mobilePane(page, core).waitFor({ timeout: 30000 });
}

async function mobilePanel(page: Page) {
  await page.getByTestId("zbot-workbench-show").click();
  await page.getByTestId("zbot-dialog").waitFor();
  await page.getByTestId("zbot-workbench-refresh").click();
}

async function closeMobilePanel(page: Page) {
  await page.getByTestId("zbot-workbench-close").click();
  await page.getByTestId("zbot-dialog").waitFor({ state: "hidden" });
}

async function openResearcher(page: Page, controls: Controls) {
  const writer = assistant("Notes assistant").sessionId;
  await showMobileTaskHome(page);
  await page.getByTestId("zbot-sidebar-companion").click();
  await mobilePane(page, writer).waitFor();
  await controls.open();
  await byId("zbot-tab-companions").click();
  await byId("zbot-companion-name").setValue("Research assistant");
  await byId("zbot-companion-role").setValue(
    "Check evidence. Hand writing requests back to the core.",
  );
  await byId("zbot-companion-create").click();
  const open = $(
    '//ul[@data-testid="zbot-companion-list"]/li[.//span[normalize-space(.)="Research assistant"]]//button[@data-testid="zbot-companion-open"]',
  );
  await open.waitForDisplayed({ timeout: 30000 });
  await browser.execute(
    (el) => (el as unknown as HTMLElement).scrollIntoView({ block: "center" }),
    await open,
  );
  await open.waitForClickable({ timeout: 30000 });
  await open.click();
  const researcher = assistant("Research assistant").sessionId;
  expect(researcher).not.toBe(writer);
  await waitForV4Pane((s) => s.sessionId === researcher, "未打开研究助理的独立会话");
  const before = inputs(writer);
  const prior = delegations();
  await sendV4Prompt("E2E_ZB45_BOUNDARY " + targetMarker(writer) + " 尝试把研究笔记交给写作助理。");
  // 普通 build 模式先询问用户；即使允许这次工具调用，Host 仍须拒绝小 bot 派工。
  expect(await approveV4Permission()).toBe(true);
  await reply("ZB45_RESEARCH_RETURNED", researcher);
  const reason = await rejected("forbidden", writer);
  expect(reason).toMatch(/core Zbot|companions cannot/i);
  expect(inputs(writer)).toEqual(before);
  expect(delegations()).toEqual(prior);
  expect(
    await mobilePane(page, writer).getByText("E2E_ZB45_ILLEGAL", { exact: false }).count(),
  ).toBe(0);
  evidence.companions = { researcher, writer, denied: true, writes: 0 };
  return writer;
}

export async function queryProjects(page: Page, controls: Controls): Promise<Operation> {
  requireSandbox();
  const source = (await getV4PaneSnapshot()).sessionId;
  if (!source || source === "draft") throw new Error("缺少 ZB-29 的来源会话");
  await waitForV4AssistantMessageContaining("E2E_CONTINUED_IN_PROJECT");
  const writer = await openResearcher(page, controls);
  await startDraftFromProject(DEFAULT_WORKSPACE);
  await sendV4Prompt("E2E_ZB45_APPROVAL 等本人处理写文件审批");
  await waitForV4PermissionDialog();
  const pending = (await getV4PaneSnapshot()).sessionId!;
  const cwd = join(paths.homeDir, projectName);
  await mkdir(cwd, { recursive: true });
  await byId("project-section").moveTo();
  await byId("virtual-project-add").click();
  await byId("virtual-project-name").setValue(projectName);
  await selectNativeProjectDirectories([cwd]);
  await byId("virtual-project-save").click();
  await byId("project-folder-trust-confirm").waitForDisplayed();
  await byId("project-folder-trust-confirm").click();
  const row = $('[data-project-name="' + projectName + '"]');
  await row.waitForDisplayed();
  const project = await row.getAttribute("data-project-id");
  if (!project) throw new Error("项目 B 没有真实项目 ID");
  await startDraftFromProject(cwd);
  await sendV4Prompt("E2E_ZB45_BUSY 整理已有交付");
  await waitForControlledReplay("zb45-busy");
  const target = (
    await waitForV4Pane(
      (s) => !!s.sessionId && s.sessionId !== "draft" && s.canStop,
      "项目 B 未进入执行中",
    )
  ).sessionId!;
  const core = assistant("core").sessionId;
  const before = {
    tasks: taskIds(),
    approval: inputs(pending),
    busy: inputs(target),
    source: inputs(source),
    delegations: delegations(),
  };
  await desktopCore(core, controls);
  await mobileCore(page, core);
  await mobilePanel(page);
  const attention = page.getByTestId("zbot-attention-list").locator(":scope > li");
  await attention.filter({ hasText: /E2E_ZB45_APPROVAL|ZB45 Needs owner/ }).waitFor();
  expect(await attention.count()).toBe(1);
  await browser.waitUntil(
    async () => {
      const items = $$('[data-testid="zbot-attention-list"] > li');
      return (
        (await items.length) === 1 &&
        /E2E_ZB45_APPROVAL|ZB45 Needs owner/.test(await items[0]!.getText())
      );
    },
    { timeout: 30000, timeoutMsg: "桌面待处理没有准确区分审批和执行中的项目" },
  );
  await page.screenshot({ path: join(artifacts, "zb45-mobile-attention.png") });
  await closeMobilePanel(page);
  await sendV4Prompt(
    "E2E_ZB45_QUERY " +
      targetMarker(target) +
      " 只查询项目进展。也查旧会话 sess_zb45_unavailable，无法读取时说明范围，禁止派工或代批。",
  );
  await reply("ZB45_UNVERIFIED", core);
  const listed = await result<{ sessions: { session: Session }[] }>("list");
  for (const id of [source, pending, target, writer])
    expect(listed.sessions.map((item) => item.session.sessionId)).toContain(id);
  const running = await result<{
    summary: { session: Session; status: string; executionId?: string };
  }>("running");
  expect(running.summary.session).toMatchObject({ sessionId: target, workspacePath: cwd });
  expect(running.summary.status).toBe("running");
  expect(running.summary.executionId).toBeTruthy();
  expect(await rejected("unavailable", "sess_zb45_unavailable")).toMatch(
    /forbidden|outside the trusted scope/i,
  );
  await mobilePane(page, core).getByText("ZB45_UNVERIFIED", { exact: false }).first().waitFor();
  await sendV4Prompt(
    "E2E_ZB45_PENDING " + targetMarker(pending) + " 仅核对这个项目在等谁处理，不代批。",
  );
  await reply("ZB45_AWAITING_OWNER", core);
  const approval = await result<{ summary: { session: Session; status: string } }>("pending");
  expect(approval.summary).toMatchObject({
    session: { sessionId: pending, workspacePath: DEFAULT_WORKSPACE },
    status: "needs_attention",
  });
  expect({
    tasks: taskIds(),
    approval: inputs(pending),
    busy: inputs(target),
    source: inputs(source),
    delegations: delegations(),
  }).toEqual(before);
  await mobilePane(page, core).getByText("ZB45_AWAITING_OWNER", { exact: false }).first().waitFor();
  await releaseControlledReplay("zb45-busy");
  await controls.close();
  await ensureProjectExpanded(DEFAULT_WORKSPACE);
  await byId(testId(TID_TASK_ITEM, pending)).waitForClickable();
  await byId(testId(TID_TASK_ITEM, pending)).click();
  await waitForV4PermissionDialog();
  expect(await denyV4PermissionWithFeedback("ZB45 本人拒绝写入")).toBe(true);
  await reply("ZB45_OWNER_DECLINED", pending);
  await ensureProjectExpanded(cwd);
  await byId(testId(TID_TASK_ITEM, target)).click();
  await reply("ZB45_PROJECT_READY", target);
  evidence.query = {
    core,
    source,
    pending,
    target,
    writer,
    project,
    unavailable: "sess_zb45_unavailable",
    newTasks: 0,
    writes: 0,
  };
  await saveEvidence();
  return { core, source, target, writer, project };
}

async function saveEvidence() {
  await writeFile(join(artifacts, "zb42-45-routing.json"), JSON.stringify(evidence, null, 2));
}

async function grantProject(project: string) {
  await byId("zbot-preferences").click();
  await byId("zbot-tab-grants").click();
  const opt = `[data-testid="zbot-grant-target-option"][data-value="project/${project}"]`;
  for (const el of [byId("zbot-grant-target"), $(opt)]) {
    await el.waitForDisplayed();
    await el.click();
  }
  // 按 renderer 所在时区设置本次运行的限时授权。网页没有管理入口。
  await browser.execute(() => {
    const sel = '[data-testid="zbot-dialog"] input[type="datetime-local"]';
    const el = document.querySelector<HTMLInputElement>(sel)!;
    const val = new Date(Date.now() + 3600000 - new Date().getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await byId("zbot-grant-add").click();
  await byId("zbot-grant-revoke").waitForDisplayed();
  const grant = await byId("zbot-grant-revoke").parentElement();
  expect(await grant.getText()).toContain(projectName + " · ");
  await byId("zbot-preferences-back").click();
}

async function usageOnBoth(page: Page, total: number) {
  // 按预占当天计费。测试跨过本地午夜时，昨天已正常送达的批次不能占今天的额度。
  const spent = inspect("v2/zbot.sqlite", (db) =>
    db
      .prepare(
        "SELECT id,day=date('now','localtime') AS today FROM zbot_automatic_turns WHERE skipped=0",
      )
      .all(),
  );
  expect(spent).toHaveLength(total);
  const used = spent.filter((row) => row.today === 1).length;
  await byId("zbot-preferences").click();
  await byId("zbot-tab-automatic").click();
  await byId("zbot-automatic-limit").waitForDisplayed();
  const pattern = new RegExp(
    "(今日已用\\s*" + used + "\\s*/\\s*37|Used today: " + used + " of 37)",
  );
  await browser.waitUntil(async () => pattern.test(await byId("zbot-dialog").getText()), {
    timeout: 15000,
    timeoutMsg: "桌面额度与实际结算不一致",
  });
  await byId("zbot-preferences-back").click();
  await mobilePanel(page);
  await page.getByTestId("zbot-preferences").click();
  await page.getByTestId("zbot-tab-automatic").click();
  await page.getByTestId("zbot-dialog").getByText(pattern).waitFor({ timeout: 15000 });
  expect(await page.getByTestId("zbot-tab-grants").count()).toBe(0);
  await closeMobilePanel(page);
}

function desktopRow(marker: string) {
  return $(
    '//li[@data-testid="zbot-delegation"][.//button[@aria-expanded][contains(.,"' + marker + '")]]',
  );
}

function mobileRow(page: Page, marker: string) {
  return page
    .getByTestId("zbot-delegation")
    .filter({ has: page.locator("button[aria-expanded]", { hasText: marker }) });
}

async function checkReceipt(name: string, title: string, target: string, expected: string) {
  const receipt = await result<Receipt>(name);
  expect(receipt.admission).toBe("accepted");
  expect(receipt.session).toMatchObject({ sessionId: target, sourceServerId: "local" });
  const commandId = receipt.operation.commandId;
  expect(commandId).toBeTruthy();
  // 按目标会话与本次命令核对 CLI 收件正文。旧轮里的原结论和派工回执不能证明限制也已送达。
  const received = inputs(target).filter((input) => input.commandId === commandId);
  expect(received.map((input) => input.text)).toEqual([expected]);
  await browser.waitUntil(
    () => delegations().some((d) => d.commandId === commandId && d.status === "completed"),
    { timeout: 45000, timeoutMsg: "目标命令未结案 " + title },
  );
  const matches = delegations().filter((row) => row.title.startsWith(title));
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ commandId, target, owner: "core", status: "completed" });
  return matches[0]!;
}

export async function delegateAndVerify(page: Page, controls: Controls, op: Operation) {
  const { core, source, target, writer, project } = op;
  await desktopCore(core, controls);
  await grantProject(project);
  const sourceBefore = inputs(source);
  const tasksBefore = taskIds();
  await sendV4Prompt(
    "E2E_ZB45_READ " + targetMarker(source) + " 从 A 读取上轮结论，不向 A 发消息。",
  );
  await reply("ZB45_SOURCE_CHECKED", core);
  const read = await result<History>("read");
  expect(read.session.sessionId).toBe(source);
  expect(
    read.messages.some(
      (m) => m.role === "assistant" && m.text.includes("E2E_CONTINUED_IN_PROJECT"),
    ),
  ).toBe(true);
  // 只有 B 的项目获限时授权。向写作助理转交时，用户仍须亲自确认本次调用。
  await sendV4Prompt(
    "E2E_ZB45_FORWARD " + targetMarker(target) + " 只让 B 根据 A 的结论核验交付，禁止发布。",
  );
  await reply("ZB45_SENT_TO_PROJECT", core);
  const projectJob = await checkReceipt(
    "forward",
    longTitle,
    target,
    "E2E_ZB45_DELIVER 根据 E2E_CONTINUED_IN_PROJECT 核验启动，禁止发布。",
  );
  await sendV4Prompt(
    "E2E_ZB45_HANDOFF " + targetMarker(writer) + " 由核心把研究结论交给写作助理，不发布。",
  );
  await waitForV4PermissionDialog();
  expect(delegations().some((d) => d.target === writer)).toBe(false);
  expect(await approveV4Permission()).toBe(true);
  await reply("ZB45_SENT_TO_WRITER", core);
  const writingJob = await checkReceipt(
    "handoff",
    notesTitle,
    writer,
    "E2E_ZB45_NOTES 整理研究结论，不作发布。",
  );
  expect(inputs(source)).toEqual(sourceBefore);
  expect(taskIds()).toEqual(tasksBefore);
  expect(delegations()).toHaveLength(2);
  // 真实合批窗口为 60 秒。核对发给核心的节选和回查工具回执，禁止用预设最终文案代替取证。
  await reply("ZB45_REVIEWED_FAILURE", core, 115000);
  const batch = reports().find((b) =>
    b.events.some((e) => e.commandId === projectJob.commandId && e.status === "completed"),
  );
  if (!batch) throw new Error("缺少已送达的交付批次");
  expect(batch).toMatchObject({ recipient: core, state: "submitted", attempt: 0 });
  expect(batch.events).toContainEqual(
    expect.objectContaining({
      sessionId: writer,
      commandId: writingJob.commandId,
      status: "completed",
      detail: "ZB45_WRITING_READY",
    }),
  );
  const excerpt = batch.events.find(
    (e) => e.commandId === projectJob.commandId && e.status === "completed",
  )!;
  expect(excerpt).toMatchObject({ reply: "excerpt", sessionId: target });
  expect(excerpt.detail).toContain("ZB45_PUSHED");
  expect(excerpt.detail).toContain("ZB45_BUILT");
  expect(excerpt.detail).not.toContain(failed);
  const request = (await waitForUpstreamNetworkCapture("toolu_sct45_verify")).requestJson;
  const retrieved = readAppControlToolResult<History>(request, "toolu_sct45_verify", {});
  expect(retrieved.session.sessionId).toBe(target);
  expect(appControlToolBlock(request, "tool_use", "toolu_sct45_verify").input).toMatchObject({
    view: "messages",
    sessionId: target,
  });
  const full = retrieved.messages.find(
    (m) => m.role === "assistant" && m.id === excerpt.firstMessageId,
  );
  expect(full?.text).toContain(failed);
  expect(full?.text.length).toBe(excerpt.originalLength);
  expect(excerpt.lastMessageId).toBe(full?.id);
  const requests = await captured();
  const delivered = requests.filter((r) => r.replay?.fixtureId === "zb45-review");
  expect(delivered).toHaveLength(1);
  const body = JSON.stringify(delivered[0]!.requestJson);
  expect(body).toContain(coreTitle + batch.id);
  expect(body).toContain(projectJob.commandId);
  expect(body).toContain(writingJob.commandId);
  expect(body).toContain(excerpt.firstMessageId);
  expect(body).toContain("不代批");
  expect(body).toContain("已有授权");
  expect(body).not.toContain(failed);
  for (const id of ["zb45-deliver", "zb45-notes"])
    expect(requests.filter((r) => r.replay?.fixtureId === id)).toHaveLength(1);
  await mobilePane(page, core)
    .getByText("ZB45_REVIEWED_FAILURE", { exact: false })
    .first()
    .waitFor();
  await mobilePanel(page);
  await mobileRow(page, notesTitle).getByText("ZB45_WRITING_READY", { exact: false }).waitFor();
  await mobileRow(page, longTitle).locator("button[aria-expanded]").click();
  await mobileRow(page, longTitle).locator("p").getByText(failed, { exact: false }).waitFor();
  await mobileRow(page, longTitle)
    .locator(":scope > div:first-child > button:not([aria-expanded])")
    .click();
  await mobilePane(page, target).getByText(failed, { exact: false }).first().waitFor();
  await page.screenshot({ path: join(artifacts, "zb45-mobile-source.png") });
  await desktopRow(longTitle).$("button[aria-expanded]").click();
  expect(await desktopRow(longTitle).$("p").getText()).toContain(failed);
  await desktopRow(longTitle).$(":scope > div:first-child > button:not([aria-expanded])").click();
  await waitForV4Pane((s) => s.sessionId === target, "打开交付时未回到实际项目 B");
  await waitForV4AssistantMessageContaining(failed);
  await desktopCore(core, controls);
  await mobileCore(page, core);
  await usageOnBoth(page, 1);
  // 撤销后尝试同一会话，应停在审批。拒绝后不新增委托或目标输入。
  await byId("zbot-preferences").click();
  await byId("zbot-tab-grants").click();
  await byId("zbot-grant-revoke").waitForDisplayed();
  await byId("zbot-grant-revoke").click();
  await byId("zbot-grant-confirm").click();
  await byId("zbot-grant-revoke").waitForExist({ reverse: true });
  await byId("zbot-preferences-back").click();
  const targetBefore = inputs(target);
  await sendV4Prompt("E2E_ZB45_REVOKED " + targetMarker(target) + " 再请 B 续办一次。");
  await waitForV4PermissionDialog();
  expect(await denyV4PermissionWithFeedback("本人已撤销项目授权")).toBe(true);
  await reply("ZB45_REVOKE_CONFIRMED", core);
  expect(inputs(target)).toEqual(targetBefore);
  expect(delegations()).toHaveLength(2);
  evidence.delivery = {
    source,
    recipient: core,
    projectJob,
    writingJob,
    batch: batch.id,
    messageId: full?.id,
    originalLength: excerpt.originalLength,
    verifiedFailure: failed,
    writesAfterRevoke: 0,
  };
  await saveEvidence();
}

async function reviseDesktop(original: string, text: string) {
  const row = desktopRow(original);
  await row.waitForExist({ timeout: 20000 });
  await row.$("button[aria-expanded]").click();
  await row.$("textarea").setValue(text);
  await row.$("textarea").parentElement().$("button").click();
  await row.$("textarea").waitForExist({ reverse: true, timeout: 15000 });
}

async function reviseMobile(page: Page, original: string, text: string) {
  await mobilePanel(page);
  const row = mobileRow(page, original);
  await row.locator("button[aria-expanded]").click();
  await row.locator("textarea").fill(text);
  await row.locator("textarea").locator("..").getByRole("button").click();
  await row.locator("textarea").waitFor({ state: "hidden", timeout: 15000 });
  await closeMobilePanel(page);
}

async function completedRevision(original: string, marker: string) {
  await browser.waitUntil(
    () => delegations().some((d) => d.title === marker && d.status === "completed"),
    {
      timeout: 45000,
      timeoutMsg: "返工没有按原会话完成 " + marker,
    },
  );
  const all = delegations();
  const initial = all.find((d) => d.title.startsWith(original))!;
  const found = all.filter((d) => d.title === marker);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({
    target: initial.target,
    owner: "core",
    revisionOf: initial.id,
    status: "completed",
  });
  expect(found[0]!.commandId).not.toBe(initial.commandId);
  return found[0]!;
}

function assertCancelled(core: string, batch: Report) {
  const commands = inputs(core, batch.id);
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({
    status: "cancelled",
    reason: "user_removed",
    commandId: batch.commandId,
    delivery: "queue",
  });
  expect(reports().some((b) => b.id === batch.id)).toBe(false);
  expect(reserved(batch.id)).toBe(false);
}

async function withdraw(page: Page, op: Operation, cold: boolean) {
  const phase = cold ? "COLD" : "WARM";
  const first = "E2E_ZB42_" + phase + "_PROJECT";
  const second = "E2E_ZB42_" + phase + "_WRITER";
  await reviseDesktop(longTitle, first);
  await reviseMobile(page, notesTitle, second);
  const project = await completedRevision(longTitle, first);
  const writer = await completedRevision(notesTitle, second);
  expect(project.commandId).not.toBe(writer.commandId);
  const pair = [project, writer];
  const collecting = reports().find(
    (b) =>
      b.state === "collecting" &&
      pair.every((d) =>
        b.events.some((e) => e.commandId === d.commandId && e.status === "completed"),
      ),
  );
  if (!collecting || collecting.recipient !== op.core)
    throw new Error("两笔返工的终态没有合并到同一核心批次");
  // 用待本人裁决的工具保持核心忙碌。只观察实际 due_at 到期，未提前写入或改时钟。
  await sendV4Prompt("E2E_ZB42_HOLD_" + phase + " 等待本人确认写入。");
  await waitForV4PermissionDialog();
  await waitForV4QueueCount(1, 100000);
  const queued = (await getV4QueueItems())[0]!;
  expect(queued.text).toContain(collecting.id);
  await browser.waitUntil(() => !!reports().find((b) => b.id === collecting.id)?.commandId, {
    timeout: 15000,
  });
  const batch = reports().find((b) => b.id === collecting.id)!;
  expect(batch).toMatchObject({ state: "pending", recipient: op.core, attempt: 0 });
  expect(reserved(batch.id)).toBe(true);
  const input = inputs(op.core, batch.id);
  expect(input).toHaveLength(1);
  expect(input[0]).toMatchObject({
    id: queued.queueItemId,
    commandId: batch.commandId,
    status: "admitted",
    delivery: "queue",
  });
  const mobileQueue = mobilePane(page, op.core).locator(
    'li[data-queue-item-id="' + queued.queueItemId + '"]',
  );
  await mobileQueue.waitFor({ timeout: 30000 });
  const text = await mobileQueue.textContent();
  for (const marker of [batch.id, first, second]) expect(text).toContain(marker);
  await page.screenshot({ path: join(artifacts, "zb42-" + phase + "-queued.png") });
  if (cold) {
    expect(await clickV4QueueItemDelete(queued.queueItemId)).toBe(true);
  } else {
    await mobileQueue.getByTestId(testId(TID_V4_QUEUE_ITEM_DELETE, queued.queueItemId)).click();
  }
  await waitForV4QueueCount(0);
  await mobileQueue.waitFor({ state: "detached" });
  expect(await mobilePane(page, op.core).isVisible()).toBe(true);
  expect((await getV4PaneSnapshot()).sessionId).toBe(op.core);
  await browser.waitUntil(() => inputs(op.core, batch.id)[0]?.status === "cancelled", {
    timeout: 15000,
  });
  expect(await denyV4PermissionWithFeedback("ZB42 本人拒绝写入")).toBe(true);
  await reply("ZB42_RELEASED_" + phase, op.core);
  evidence[phase] = {
    deletedBy: cold ? "desktop" : "paired web",
    core: op.core,
    batchId: batch.id,
    attempt: batch.attempt,
    commandId: batch.commandId,
    queueItemId: queued.queueItemId,
    delegations: pair,
  };
  await saveEvidence();
  return { batch, pair };
}

async function verifyRefund(
  page: Page,
  op: Operation,
  withdrawal: Awaited<ReturnType<typeof withdraw>>,
) {
  const { batch, pair } = withdrawal;
  // Host 在未确认接纳的下一个检查时刻读取 CLI 账本，之后批次和原日预占同时消失。
  await browser.waitUntil(() => !reports().some((b) => b.id === batch.id) && !reserved(batch.id), {
    timeout: 105000,
    interval: 500,
    timeoutMsg: "撤回后原批次或额度仍被占用 " + batch.id,
  });
  assertCancelled(op.core, batch);
  await usageOnBoth(page, 1);
  await mobilePanel(page);
  for (const d of pair) {
    expect(delegations().find((row) => row.commandId === d.commandId)).toEqual(d);
    await desktopRow(d.title).waitForExist();
    await mobileRow(page, d.title).waitFor();
  }
  await closeMobilePanel(page);
}

export async function withdrawAndRecover(page: Page, controls: Controls, op: Operation) {
  const warm = await withdraw(page, op, false);
  await verifyRefund(page, op, warm);
  const cold = await withdraw(page, op, true);
  const context = page.context();
  await page.close();
  await controls.close();
  await controls.openWorkspaceForRestart(DEFAULT_WORKSPACE);
  await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE, {
    afterElectronProcessExit: () => {
      // 必须由下一任 Host 读取已取消命令；先退款再启动不能证明恢复路径。
      expect(reports().find((b) => b.id === cold.batch.id)).toMatchObject({
        state: "pending",
        commandId: cold.batch.commandId,
        attempt: 0,
      });
      expect(reserved(cold.batch.id)).toBe(true);
      expect(inputs(op.core, cold.batch.id)[0]?.status).toBe("cancelled");
    },
  });
  await pinE2ELocale("zh-CN");
  const pairing = await obtainUnreadPairingUrl(
    new URL(process.env.ZCODE_WEB_REMOTE_CONTROL_URL!).origin,
  );
  const restored = await context.newPage();
  await openMobilePairingPage(restored, pairing, {
    artifactDir: artifacts,
    caseMarker: "ZB42",
    phase: "restart",
    readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
  });
  await desktopCore(op.core, controls);
  await mobileCore(restored, op.core);
  await idle(op.core);
  await verifyRefund(restored, op, cold);
  await controls.close();
  await controls.toggle();
  await desktopCore(op.core, controls);
  await mobileCore(restored, op.core);
  // 同一个已完成委托仍可按原目标返工。以新一批的真实送达作为又一个完整检查窗口。
  const marker = "E2E_ZB42_SURVIVOR";
  await reviseMobile(restored, notesTitle, marker);
  const normal = await completedRevision(notesTitle, marker);
  await reply("ZB42_NEW_BATCH_RECEIVED", op.core, 115000);
  await mobilePane(restored, op.core)
    .getByText("ZB42_NEW_BATCH_RECEIVED", { exact: false })
    .first()
    .waitFor();
  const sent = reports().filter((b) =>
    b.events.some((e) => e.commandId === normal.commandId && e.status === "completed"),
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ recipient: op.core, state: "submitted", attempt: 0 });
  expect(reserved(sent[0]!.id)).toBe(true);
  await usageOnBoth(restored, 2);
  const requests = await captured();
  expect(requests.filter((r) => r.replay?.fixtureId === "zb42-survivor-report")).toHaveLength(1);
  await mobilePanel(restored);
  for (const { batch, pair } of [warm, cold]) {
    assertCancelled(op.core, batch);
    expect(requests.some((r) => JSON.stringify(r.requestJson).includes(batch.id))).toBe(false);
    for (const d of pair) {
      await desktopRow(d.title).waitForExist();
      await mobileRow(restored, d.title).waitFor();
      expect(delegations().find((row) => row.commandId === d.commandId)).toEqual(d);
    }
  }
  expect(delegations()).toHaveLength(7);
  await restored.screenshot({ path: join(artifacts, "zb42-restored-delegations.png") });
  evidence.recovery = {
    recipient: op.core,
    delivered: normal,
    batchId: sent[0]!.id,
    refunded: [warm.batch.id, cold.batch.id],
    replayed: 0,
  };
  await saveEvidence();
}
