import { expect, it } from "vitest";
import { createAboutSnapshot, createSystemAboutPanelOptions } from "../src/main/about.js";
import { createCustomAboutDialogHtml } from "../src/main/aboutWindow.js";
import { formatPluginSandboxPermissionDialogText } from "../src/main/pluginSandbox/permissions.js";

it.each(["zh-CN", "en-US"] as const)("OZ-C001 · %s 沙箱授权保留第三方服务器名称", (locale) => {
  const serverName = "ZCode-demo";
  const prompt = formatPluginSandboxPermissionDialogText(
    { serverName, permissions: ["camera", "microphone"] },
    locale,
  );
  expect(prompt.message).toContain(serverName);
  expect(prompt.detail).toContain("OpenZWork");
});

it("OZ-C001 · 系统关于面板和自绘窗口区分产品名、发行版本与上游来源", () => {
  const snapshot = createAboutSnapshot({ appVersion: "4.2.0+openzwork.2" });
  for (const locale of ["zh-CN", "en-US"] as const) {
    const info = createSystemAboutPanelOptions(snapshot, 2026, locale);
    expect(info.applicationName).toBe("OpenZWork");
    expect(info.applicationVersion).toContain(snapshot.appVersion);
    expect(info.copyright).toContain("ZCode");
    expect(info.copyright).toContain("© 2026 Z.AI Co., Ltd");
    const html = createCustomAboutDialogHtml({
      applicationName: info.applicationName!,
      appVersion: snapshot.appVersion,
      versionLabel: "Version",
      copyright: info.copyright!,
      okButtonLabel: "OK",
      optimizationLine: "",
    });
    expect(html).toContain("<title>OpenZWork</title>");
    expect(html).toContain(snapshot.appVersion);
    expect(html).not.toContain("ZCode Desktop App");
  }
});
