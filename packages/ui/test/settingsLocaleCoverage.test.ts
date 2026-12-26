import { expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "@zcode/shared";
import { LOCALE_MESSAGES } from "../src/i18n/localeMessages.js";
import enUS from "../src/i18n/locales/en-US.js";
import jaJP from "../src/i18n/locales/ja-JP.js";
import koKR from "../src/i18n/locales/ko-KR.js";
import ruRU from "../src/i18n/locales/ru-RU.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

const sections = [
  "settings.otel", // OpenZWork(OZ-F018)
  "settings.usage.",
  "metrics.display.",
  "chat.error.copy.",
  "settings.systemPrompt.",
  "configPackage.",
  "webRemoteControl.connection.",
];
const ids = Object.keys(enUS).filter(
  (id) =>
    [
      "metrics.requestScope",
      "settings.remoteControlTitle",
      "zcode.error.providerBusiness.3007",
      "settings.dataBaseDirManagedWorktrees",
    ].includes(id) || sections.some((prefix) => id.startsWith(prefix)),
);
const parameters = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

// OZ-C012：英文回退后的词表无法区分已有翻译和缺译，需要检查各语言实际交付的词条。
it.each(Object.entries({ jaJP, koKR, ruRU, zhCN }))(
  "%s 提供设置页文案并保留插值参数",
  (_, messages) => {
    expect(ids.filter((id) => !messages[id]?.trim())).toEqual([]);
    for (const id of ids) expect(parameters(messages[id]!), id).toEqual(parameters(enUS[id]!));
  },
);

// 部分语言允许英文回退。对全部语言核对实际显示的路径、追踪号和插值参数。
it.each(SUPPORTED_LOCALES)("%s 的设置页使用活动数据根并保留所有参数", (locale) => {
  const messages = LOCALE_MESSAGES[locale];
  // OpenZWork(OZ-F018)：设置搜索按说明匹配两种接收方式。
  expect(messages["settings.otel.description"]).toContain("Collector");
  expect(messages["settings.otel.description"]).toContain("Langfuse");
  for (const id of ids) {
    expect(messages[id]?.trim(), id).toBeTruthy();
    expect(parameters(messages[id]!), id).toEqual(parameters(enUS[id]!));
  }
  expect(messages["remoteSync.blocked.externalDirectory"]).toContain("~/.openzwork/plugins");
  expect(messages["chat.error.copy.traceId"]).toContain("{traceId}");
  expect(messages["settings.dataBaseDirDescription"]).toContain(".openzwork");
});
