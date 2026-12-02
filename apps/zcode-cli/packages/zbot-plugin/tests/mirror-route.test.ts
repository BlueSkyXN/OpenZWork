import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { checkZbotPrivateMirror } from "../../../../../packages/services/src/bots/zbot-private-mirror/index.js";
import { readMirrorRequest, acceptMirror } from "../src/private-mirror.js";
import type { BotActor, BotConfig } from "@zcode/shared";
it("私聊需要桌面确认，同一助理在换人、换 Bot 与群聊时拒绝迟到结果", async () => {
  const home = await mkdtemp(join(tmpdir(), "zbot-route-"));
  try {
    const root = join(home, "data", "zbot@zcode-plugins-official"),
      workspacePath = join(root, "workspace");
    await mkdir(workspacePath, { recursive: true });
    const bot = {
      id: "one",
      name: "Test",
      enabled: true,
      provider: "feishu",
      feishuAppId: "test-app",
      providerUserId: "test-person",
    } as BotConfig;
    const actor: BotActor = {
      botId: bot.id,
      provider: bot.provider,
      providerUserId: bot.providerUserId!,
      chatType: "private",
    };
    const context = { workspacePath, activeTaskId: "sess_brain" };
    const directory = async () => root;
    expect(await checkZbotPrivateMirror(context, bot, actor, directory, true)).toBe("confirm");
    const pairing = await readMirrorRequest(root, "sess_brain");
    await acceptMirror(root, "sess_brain", pairing!.nonce);
    expect(await checkZbotPrivateMirror(context, bot, actor, directory)).toBe("allowed");
    expect(
      await checkZbotPrivateMirror(
        context,
        { ...bot, providerUserId: "new" },
        { ...actor, providerUserId: "new" },
        directory,
        true,
      ),
    ).toBe("unavailable");
    expect(
      await checkZbotPrivateMirror(
        context,
        { ...bot, id: "two" },
        { ...actor, botId: "two" },
        directory,
        true,
      ),
    ).toBe("unavailable");
    expect(
      await checkZbotPrivateMirror(context, bot, { ...actor, chatType: "group" }, directory, true),
    ).toBe("unavailable");
    expect(
      await checkZbotPrivateMirror(
        { ...context, workspaceIdentity: "remote-example" },
        bot,
        actor,
        directory,
      ),
    ).toBe("unavailable");
    expect(
      await checkZbotPrivateMirror({ ...context, workspacePath: home }, bot, actor, undefined),
    ).toBe("allowed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
