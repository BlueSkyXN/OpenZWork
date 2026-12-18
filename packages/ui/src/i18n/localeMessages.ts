import { OPENZWORK_APP_NAME, type Locale } from "@zcode/shared";
import brand from "./productBrand-openzwork.json" with { type: "json" };
import zhCN from "./locales/zh-CN.js";
import enUS from "./locales/en-US.js";
import jaJP from "./locales/ja-JP.js";
import ruRU from "./locales/ru-RU.js";
import koKR from "./locales/ko-KR.js";
import esES from "./locales/es-ES.js";
import ptBR from "./locales/pt-BR.js";
import idID from "./locales/id-ID.js";
import hiIN from "./locales/hi-IN.js";
import trTR from "./locales/tr-TR.js";

// OpenZWork(OZ-C001)：只处理已归类的静态译文。参数在此后插入，项目名、路径和第三方返回值始终原样传递。
const productKeys = [...brand.product, ...brand.component];
const overrides: Record<Locale, Record<string, { source: string; display: string }>> = brand.overrides;
// 混有代码、文件名或迁移来源时先保留原文，由分类回归指出需要复核的语言和键。
const literalOrSource = /[`\\/]ZCode\b|\bZCode(?:[-`\\/]|\.\w)|\bfrom\s+ZCode\b|(?:从|来自)\s*ZCode\s*(?:导入|迁移|同步|复制)/iu;

export function displayMessages(
  locale: Locale,
  source: Record<string, string>,
  fallback?: Record<string, string>,
) {
  const messages = { ...fallback, ...source };
  const reviewed = overrides[locale];
  for (const key of productKeys) {
    const template = source[key];
    if (!template?.includes("ZCode") || reviewed?.[key]) continue;
    if (!template.includes(OPENZWORK_APP_NAME) && !literalOrSource.test(template)) {
      messages[key] = template.replace(/\bZCode\b/gu, OPENZWORK_APP_NAME);
    }
  }
  // 上游沿用旧键时可能已改变授权对象或操作范围。只有已审原文匹配才覆盖，缺失键沿用英文回退。
  for (const [key, template] of Object.entries(reviewed ?? {})) {
    if (source[key] === template.source) messages[key] = template.display;
  }
  return messages;
}

const english = displayMessages("en-US", enUS);

/**
 * 语言 → 翻译消息映射。IntlProvider 与 ErrorBoundary 共用这一份。
 * 中英以外的文案表可能缺 key（例如官方版本安全校验文案只有中英），缺失时先回退 en-US，
 * 避免界面直接露出 key；中文表是完整的，不需要合并。
 */
export const LOCALE_MESSAGES: Record<Locale, Record<string, string>> = {
  "zh-CN": displayMessages("zh-CN", zhCN),
  "en-US": english,
  "ja-JP": displayMessages("ja-JP", jaJP, english),
  "ko-KR": displayMessages("ko-KR", koKR, english),
  "es-ES": displayMessages("es-ES", esES, english),
  "pt-BR": displayMessages("pt-BR", ptBR, english),
  "ru-RU": displayMessages("ru-RU", ruRU, english),
  "id-ID": displayMessages("id-ID", idID, english),
  "hi-IN": displayMessages("hi-IN", hiIN, english),
  "tr-TR": displayMessages("tr-TR", trTR, english),
};
