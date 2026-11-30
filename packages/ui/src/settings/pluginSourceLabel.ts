import { recommendedPluginMarketplace, type ZCodePluginMarketplaceSummary } from "@zcode/shared";
import { DEFAULT_MARKETPLACE_ID } from "@/settings/recommendedPlugins.js";

// 官方插件在 agent 侧的 source 取值；其余取值（如 inline 本地目录）一律按「内置」处理。
// 注意: 从市场安装的插件 source 为 "cache"，其真实归属在 plugin.marketplace 上。
const MARKETPLACE_INSTALLED_SOURCE = "cache";

/** 来源标签不展示 URL 中的认证信息和查询参数。 */
export function marketplaceSourceLocation(marketplace: ZCodePluginMarketplaceSummary): string {
  const source = marketplace.source;
  if (typeof source.repo === "string") return source.repo;
  if (typeof source.url === "string") {
    try {
      const url = new URL(source.url);
      return url.host + url.pathname;
    } catch {
      return source.url.replace(/^[^@/]+@/, "").split(/[?#]/, 1)[0] ?? marketplace.id;
    }
  }
  return typeof source.path === "string" ? source.path : marketplace.id;
}

export function distinguishMarketplaceSource(
  marketplace: ZCodePluginMarketplaceSummary,
  marketplaces: readonly ZCodePluginMarketplaceSummary[],
): string {
  const location = marketplaceSourceLocation(marketplace);
  const duplicate = marketplaces.some((other) =>
    other.id !== marketplace.id && marketplaceSourceLocation(other) === location,
  );
  return duplicate ? `${location} · ${marketplace.id}` : location;
}

/**
 * 把 marketplace id 解析为对用户友好的展示名：
 * 优先用 marketplaces 概览里的 name，缺失时回落到原始 id。
 * 纯函数，便于在目录标题栏与已安装来源标签间复用同一套命名。
 */
export function resolveMarketplaceDisplayName(
  marketplaceId: string,
  marketplaces: readonly ZCodePluginMarketplaceSummary[],
  claudeCodePluginsLabel: string,
): string {
  const matched = marketplaces.find((marketplace) => marketplace.id === marketplaceId);
  if (!matched) return marketplaceId === DEFAULT_MARKETPLACE_ID ? claudeCodePluginsLabel : marketplaceId;
  const preset = recommendedPluginMarketplace(matched.source);
  if (preset) return preset.key === "claude" ? claudeCodePluginsLabel : preset.label;
  const name = matched.name || marketplaceId;
  if (marketplaces.some((other) => other.id !== marketplaceId && other.name === name)) {
    return `${name} · ${distinguishMarketplaceSource(matched, marketplaces)}`;
  }
  return name;
}

/**
 * 已安装插件的来源标签，只分两类：
 * - 从市场安装 (source==="cache") → 「从 {市场名} 安装」；
 * - 其它 (official / inline 等) → 「内置」。
 */
export function resolvePluginSourceLabel(input: {
  source: string;
  marketplace: string;
  marketplaces: readonly ZCodePluginMarketplaceSummary[];
  builtinLabel: string;
  claudeCodePluginsLabel: string;
  formatFromMarketplace: (marketplaceName: string) => string;
}): string {
  if (input.source !== MARKETPLACE_INSTALLED_SOURCE) {
    return input.builtinLabel;
  }
  const marketplaceName = resolveMarketplaceDisplayName(
    input.marketplace,
    input.marketplaces,
    input.claudeCodePluginsLabel,
  );
  return input.formatFromMarketplace(marketplaceName);
}
