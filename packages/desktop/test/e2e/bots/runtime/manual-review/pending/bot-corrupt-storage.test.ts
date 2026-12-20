import { openRemoteControlSettings } from "#e2e/helpers/web-remote-control-settings";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getE2EAppDataPaths,
  seedSettings,
  setCurrentElectronRendererContentSize,
  waitForDefaultWorkspaceReady,
} from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";
import { readBotSyntheticFixture } from "#e2e/bots/helpers/bots-service-harness";

const healthyConfig = JSON.stringify({ version: 3, bots: [] });
const healthyState = JSON.stringify({ version: 3, bots: {} });

describe("BOT-E2E-STORAGE-01 invalid Bot JSON", () => {
  before(async () => {
    const fixture = await readBotSyntheticFixture("bot-corrupt-storage.json");
    expect(fixture.caseId).toBe("BOT-E2E-STORAGE-01");
    await prepareV4ConversationE2E({ skipProvider: true });
    await seedSettings({ locale: "zh-CN", localePreference: "zh-CN" });
  });

  afterEach(async () => {
    const { appDataDir } = getE2EAppDataPaths();
    await writeFile(join(appDataDir, "bot-config.v3.json"), healthyConfig);
    await writeFile(join(appDataDir, "bot-state.v3.json"), healthyState);
  });

  for (const provider of ["微信", "飞书"]) {
    for (const filename of ["bot-config.v3.json", "bot-state.v3.json"]) {
      it(`${provider}: identifies ${filename} and blocks creation until recovery`, async () => {
        const { appDataDir } = getE2EAppDataPaths();
        await mkdir(appDataDir, { recursive: true });
        const configPath = join(appDataDir, "bot-config.v3.json");
        await writeFile(configPath, healthyConfig);
        await writeFile(join(appDataDir, "bot-state.v3.json"), healthyState);
        const corruptPath = join(appDataDir, filename);
        const corruptBytes = Buffer.alloc(32);
        await writeFile(corruptPath, corruptBytes);
        const configBefore = await readFile(configPath);
        const stateBefore = await readFile(join(appDataDir, "bot-state.v3.json"));

        await browser.refresh();
        await waitForDefaultWorkspaceReady(60_000);
        await browser.execute(
          (theme) => {
            const actions = (
              window as Window & {
                __testActions?: { setTheme(value: "zai-light" | "zai-dark"): void };
              }
            ).__testActions;
            if (!actions) throw new Error("E2E presentation actions unavailable");
            if (theme !== "zai-light" && theme !== "zai-dark") throw new Error("Invalid E2E theme");
            actions.setTheme(theme);
          },
          filename.includes("config") ? "zai-dark" : "zai-light",
        );
        await setCurrentElectronRendererContentSize(1200, 900);
        await openRemoteControlSettings();
        await $('[data-testid="web-remote-control-open-bots"]').click();
        await setCurrentElectronRendererContentSize(provider === "微信" ? 1200 : 560, 900);
        // OW-P076：检测到损坏后直接阻止新建，保留文件供用户确认恢复。
        const recover = await $('[data-testid="bot-storage-recover"]');
        await recover.waitForClickable({ timeout: 15_000 });
        expect(await recover.parentElement().getText()).toContain(filename);
        const add = await $('button*=新建机器人');
        expect(await add.isEnabled()).toBe(false);
        expect(await readFile(configPath)).toEqual(configBefore);
        expect(await readFile(corruptPath)).toEqual(corruptBytes);
        const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR;
        if (artifactDir) {
          await browser.saveScreenshot(join(artifactDir, `${provider}-${filename}-recovery.png`));
        }
        await recover.click();
        const confirm = $('[data-testid="confirm-dialog-confirm"]');
        await confirm.waitForDisplayed();
        await browser.keys("Escape");
        await confirm.waitForExist({ reverse: true });
        expect(await readFile(corruptPath)).toEqual(corruptBytes);
        await recover.click();
        await confirm.waitForClickable();
        await confirm.click();
        await browser.waitUntil(async () => !(await recover.isExisting()), { timeout: 15_000 });
        const backupNames = (await readdir(appDataDir)).filter((name) =>
          name.startsWith(`${filename}.corrupt-`),
        );
        expect(backupNames.length).toBeGreaterThan(0);
        for (const backup of backupNames) {
          expect(await readFile(join(appDataDir, backup))).toEqual(corruptBytes);
        }
        if (filename.includes("state")) {
          expect(await readFile(configPath)).toEqual(configBefore);
        } else {
          expect(await readFile(join(appDataDir, "bot-state.v3.json"))).toEqual(stateBefore);
        }
        await clickBotButton("新建机器人");
        await clickBotButton(provider);
        await browser.waitUntil(
          async () => JSON.parse(await readFile(configPath, "utf8")).bots.length === 1,
          { timeout: 15_000, timeoutMsg: "恢复后仍无法添加机器人" },
        );
        // OW-P076：开始改名后模拟另一窗口调整授权。旧表单只能提交本次名称修改。
        const rename = await $('[data-testid="bots-settings"]').$("button=新机器人");
        await rename.waitForClickable({ timeout: 15_000 });
        await rename.click();
        const input = await $('[data-testid="bots-settings"] input[placeholder="新机器人"]');
        await input.waitForDisplayed();
        const changed = JSON.parse(await readFile(configPath, "utf8"));
        changed.bots[0].allowedWorkspaces = ["fixture-project"];
        await writeFile(configPath, JSON.stringify(changed));
        await input.setValue("fixture-renamed");
        await browser.keys("Enter");
        await browser.waitUntil(
          async () => JSON.parse(await readFile(configPath, "utf8")).bots[0]?.name === "fixture-renamed",
          { timeout: 15_000, timeoutMsg: "恢复后改名未写入" },
        );
        expect(JSON.parse(await readFile(configPath, "utf8")).bots[0].allowedWorkspaces).toEqual(["fixture-project"]);
        if (artifactDir) {
          await browser.saveScreenshot(join(artifactDir, `${provider}-${filename}-restored.png`));
        }
      });
    }
  }
});

async function clickBotButton(label: string) {
  const button = $(`[data-testid="bots-settings"] button`);
  await button.waitForExist();
  const action = await $('[data-testid="bots-settings"]').$(`button*=${label}`);
  await action.waitForClickable({ timeout: 20_000 });
  await action.click();
}
