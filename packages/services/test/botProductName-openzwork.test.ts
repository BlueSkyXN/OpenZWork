import { describe, expect, it } from "vitest";
import { BOT_ZCODE_PROVIDER_OPTIONS } from "@zcode/shared";
import { formatBotMessage } from "../src/bots/messages.js";

describe("OZ-C001 · 机器人指引", () => {
  it("保留已保存的 provider ID，只改显示名", () => {
    expect(BOT_ZCODE_PROVIDER_OPTIONS).toContainEqual({ id: "glm", label: "OpenZWork Agent" });
  });

  it.each(["zh-CN", "en-US"] as const)(
    "%s 绑定、过期和重连指向本应用，保留命令和项目名",
    (locale) => {
      for (const id of [
        "helpTitle",
        "userNotBound",
        "bindCodeInvalid",
        "permissionExpired",
        "elicitationExpired",
      ] as const) {
        expect(formatBotMessage(locale, id), id).toContain("OpenZWork");
      }
      expect(formatBotMessage(locale, "userNotBound")).toContain("/bind <code>");
      const workspacePath = "/tmp/ZCode-demo/.zcode";
      const reconnect = formatBotMessage(locale, "remoteReconnectUnavailable", { workspacePath });
      expect(reconnect).toContain(workspacePath);
      expect(reconnect).toContain("OpenZWork");
    },
  );
});
