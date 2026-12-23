import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES, type Locale } from "@zcode/shared";
import { resolveSkillDisplayDescription } from "../src/lib/builtinSkillI18n.js";
import { LOCALE_MESSAGES, displayMessages } from "../src/i18n/localeMessages.js";
import policy from "../src/i18n/productBrand-openzwork.json" with { type: "json" };

// OpenZWork(OZ-C001)：独立读取每种语言的源表，防止只查中文或漏掉英文回退。
const originals = import.meta.glob<Record<string, string>>("../src/i18n/locales/*.ts", {
  eager: true,
  import: "default",
});
function raw(locale: Locale) {
  return originals[`../src/i18n/locales/${locale}.ts`]!;
}
const brand = /\bZCode\b/u;
const values = (s: string) => (s.match(/\{[\w.]+\}|`[^`]+`/gu) ?? []).sort();
const classes = [
  policy.product,
  policy.component,
  policy.shared,
  policy.source,
  policy.removed,
  policy.custom,
];
const reviewed = new Set(classes.flat());

function unclassified(table: Record<string, string>) {
  return Object.entries(table)
    .filter(([key, value]) => brand.test(value) && !reviewed.has(key))
    .map(([key]) => key);
}

describe("OZ-C001 · 产品名和真实标识", () => {
  it.each(["en-US", "zh-CN"] as const)(
    "%s 内置网页测试技能展示 Browser Use，保留外部描述",
    (locale) => {
      const skill = {
        scope: "plugin" as const,
        name: "web-gui-tester",
        path: "/fixture",
        pluginName: "browser-use",
        description: "My ZCode integration",
      };
      const description = resolveSkillDisplayDescription(skill, locale);
      expect(description).toContain("Browser Use");
      expect(description).not.toContain("ZCode Browser Use");
      expect(resolveSkillDisplayDescription({ ...skill, pluginName: "external" }, locale)).toBe(
        skill.description,
      );
    },
  );

  it("新键须归类，同一个键不能落入两个规则", () => {
    expect(unclassified({ future: "Update ZCode", harmless: "zcode --web" })).toEqual(["future"]);
    expect(reviewed.size).toBe(classes.flat().length);
    const used = new Set(
      SUPPORTED_LOCALES.flatMap((locale) =>
        Object.entries(raw(locale))
          .filter(([, value]) => brand.test(value))
          .map(([key]) => key),
      ),
    );
    expect([...reviewed].filter((key) => !used.has(key))).toEqual([]);
  });

  it("新增语言沿用单一产品规则，来源混用和代码片段不能推断归属", () => {
    const key = "settingsSync.agent.zcode";
    const render = (text: string) => displayMessages("en-US", { [key]: text })[key];
    expect(render("Use ZCode Agent")).toBe("Use OpenZWork Agent");
    for (const source of [
      "Import from ZCode to OpenZWork",
      "Run `ZCode`",
      "Open /tmp/ZCode-demo",
      "Open the ZCode.app folder.",
      "Import from ZCode into your workspace.",
      "从 ZCode 导入历史记录",
    ]) {
      expect(render(source)).toBe(source);
    }
    expect(displayMessages("en-US", { future: "Use ZCode" }).future).toBe("Use ZCode");
  });

  it("整句覆盖不能吞掉上游新增的来源、路径或授权说明", () => {
    for (const key of [
      "settings.mcp.statusOnlyUnsupported",
      "settings.mcp.failure.not_authenticated",
    ]) {
      for (const text of [
        "Import from ZCode to OpenZWork",
        "Use ZCode.app with `/tmp/ZCode-demo`",
        "This ZCode provider requires a new authorization flow",
      ]) {
        expect(displayMessages("en-US", { [key]: text })[key], key).toBe(text);
      }
    }
  });

  it.each(SUPPORTED_LOCALES)("%s 整句覆盖逐条匹配已审原文，变化时需复核该键", (locale) => {
    const templates = policy.overrides[locale];
    for (const key of policy.custom) expect(templates, locale).toHaveProperty([key]);
    for (const [key, template] of Object.entries(templates)) {
      expect(reviewed.has(key), key).toBe(true);
      const label = `${locale} · ${key}`;
      expect(raw(locale)[key], label).toBe(template.source);
      expect(LOCALE_MESSAGES[locale][key], label).toBe(template.display);
      const changed = template.source + " / ZCode.app";
      expect(displayMessages(locale, { [key]: changed })[key], label).toBe(changed);
      expect(displayMessages(locale, {}, { [key]: "English fallback" })[key], label).toBe(
        "English fallback",
      );
    }
  });

  it.each(SUPPORTED_LOCALES)("%s 仅修改已归类的展示模板", (locale) => {
    const own = raw(locale);
    const input = locale === "zh-CN" || locale === "en-US" ? own : { ...raw("en-US"), ...own };
    const result = LOCALE_MESSAGES[locale];
    expect(unclassified(input)).toEqual([]);
    expect(displayMessages(locale, result)).toEqual(result);
    expect(Object.keys(result).sort()).toEqual(Object.keys(input).sort());
    for (const [key, value] of Object.entries(input)) {
      const actual = result[key]!;
      if (
        !brand.test(value) ||
        policy.shared.includes(key) ||
        policy.source.includes(key) ||
        policy.removed.includes(key)
      ) {
        if (actual !== value) expect(actual, key).toBe(value);
        continue;
      }
      expect(values(actual), key).toEqual(values(value));
      expect(actual.split("\n").length, key).toBe(value.split("\n").length);
      expect(actual, key).not.toContain("OpenOpenZWork");
      if (key === "settings.browser.otherBrowser.unavailable") {
        expect(actual).toContain("ZCode");
        expect(actual).toContain("OpenZWork");
      } else {
        expect(actual, key).not.toMatch(brand);
      }
      if (policy.product.includes(key) || policy.component.includes(key))
        expect(actual, key).toContain("OpenZWork");
      if (locale === "tr-TR") expect(actual, key).not.toMatch(/OpenZWork['’]/u);
    }
    expect(result["settingsSync.agent.zcode"]).toContain("OpenZWork");
    expect(result["remote.sourceServerInstallTitle"]).toContain("OpenZWork");
    expect(result["settings.browser.otherBrowser.notInstalled"]).toContain("ZCode");
    expect(result["settings.mcp.failure.not_authenticated"]).not.toContain("OpenZWork");
    expect(result["ssh.assetInstallModeDescription"]).not.toContain("OpenZWork CDN");
  });

  it("保留原始语言表、用户值、路径和共用扩展名", () => {
    expect(raw("zh-CN")["startup.global.silent"]).toContain("ZCode");
    const cn = LOCALE_MESSAGES["zh-CN"];
    expect(cn["projectManagement.confirm.data.optionOne"]).toBe(
      "同时删除该项目在 OpenZWork 中的数据",
    );
    expect(cn["projectManagement.confirm.data.option"]).toContain("这些项目");
    expect(cn["remote.sourceServerInstallTitle"]).toBe("需要安装 OpenZWork Server");
    expect(cn["settingsSync.agent.zcode"]).toBe("OpenZWork Agent");
    const path = "/tmp/ZCode-demo/.zcode/config.json";
    expect(cn["onboarding.agentsFile.confirmDescription"]!.replaceAll("{source}", path)).toContain(
      path,
    );
    expect(cn["settings.browser.import.helperVerificationFailed"]).not.toContain("ZCode");
    expect(LOCALE_MESSAGES["ja-JP"]["voiceInput.error.permissionDenied.mac"]).toBe(
      LOCALE_MESSAGES["en-US"]["voiceInput.error.permissionDenied.mac"],
    );
  });
});
