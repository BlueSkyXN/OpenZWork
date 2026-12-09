import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface DefaultPluginMarketplace {
  id: string;
  source: string;
  name: string;
  description: string;
  pluginCount: number;
  lastUpdated?: string;
}

export const ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID = "zcode-plugins-official";

// OpenZWork(OZ-C014): 添加来源失败时经协议 error.data.code 返回给界面。
export const ZCODE_PLUGIN_MARKETPLACE_RESERVED_ID_ERROR_CODE = "ZCODE_PLUGIN_MARKETPLACE_RESERVED_ID";

/**
 * Claude Code 官方市场（GitHub git 源）。它不是 ZCode 的强依赖：GitHub 不可达时刷新必然失败，
 * 该失败不应作为错误提示打扰用户，UI 侧按此 id 静默处理其刷新失败（任何原因）。
 */
export const CLAUDE_OFFICIAL_PLUGIN_MARKETPLACE_ID = "claude-plugins-official";

/** Settings 三类资源发现共用；Bootstrap 单测与官方 definition 的 defaultEnabled 机械对照。 */
export const DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "browser-use@zcode-plugins-official",
  // OpenZWork（T09）：文档族四件套随上游拆分补入（与 official-plugin-definitions 的
  // defaultEnabled 机械对照）；上游的 image-search（OZ-D009）与 zcode-site 不引入。
  "documents@zcode-plugins-official",
  "pdf@zcode-plugins-official",
  "presentations@zcode-plugins-official",
  "spreadsheets@zcode-plugins-official",
  // node_repl 宿主：不进市场、不对用户露出，也不贡献任何 skill/command/subagent，但必须
  // 始终可用 —— node_repl 的注册门禁是「Browser Use 启用」，宿主自己不参与那个判断。
  // Browser Use 默认开着，宿主若默认关就等于它上来就没有宿主。
  "node-repl-host@zcode-plugins-official",
  // OpenZWork：官方内容型插件默认启用名单保留（本地 seed 目录可用，无 CDN 依赖）；
  // 原生 computer-use 不纳入产品支持；CUA 兼容入口只保留空实现。
  "skill-creator@zcode-plugins-official",
  "plugin-creator@zcode-plugins-official",
  "zcode-guide@zcode-plugins-official",
  // visualize（交互视图）随 UI 插件合入时 CLI 定义已标 defaultEnabled，但这里漏加，
  // Settings 会把它当成默认关闭，与 CLI 实际启用状态不一致。
  "visualize@zcode-plugins-official",
  // OpenZWork(OZ-F015)：Zbot 原生功能默认开启，开关在「设置 → Zbot」。
  "zbot@zcode-plugins-official",
  // OpenZWork 净化：上游 zcode-site（zcode_official JWT 端点域）默认启用项不引入；
  // computer-use（CUA 域）维持默认关闭。
  // 该集合必须与 official-plugin-definitions.ts 里标了 defaultEnabled 的插件逐一对应，
  // bootstrap 的「Settings 默认启用集合与 CLI 的官方插件声明一致」单测机械对照两者。
]);

// OpenZWork(OZ-C014)：推荐地址只在用户选择后交给目标 Host；新配置没有在线来源。
export const DEFAULT_PLUGIN_MARKETPLACES: DefaultPluginMarketplace[] = [];
const zcodeMarketplace = {
  key: "zcode", label: "ZCode", source: "https://cdn-zcode.z.ai/zcode/official-plugin/marketplace.json",
} as const;
const claudeMarketplace = {
  key: "claude", label: "Claude Code", source: "anthropics/claude-plugins-official",
} as const;
export const RECOMMENDED_PLUGIN_MARKETPLACES = [zcodeMarketplace, claudeMarketplace] as const;

function githubMarketplaceRepo(source: Record<string, unknown>): string | undefined {
  if (source.source === "github" && typeof source.repo === "string") return source.repo.toLowerCase();
  if (source.source !== "git" || typeof source.url !== "string") return undefined;
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+?)\/?$/i.exec(source.url);
  return match?.[1]?.replace(/\.git$/i, "").toLowerCase();
}

/** 推荐项只识别原始来源。分支、子目录和稀疏检出仍是独立来源。 */
export function recommendedPluginMarketplace(source: Record<string, unknown>) {
  if (source.ref || source.path || (Array.isArray(source.sparsePaths) && source.sparsePaths.length)) return undefined;
  if (source.source === "url" && source.url === zcodeMarketplace.source) return zcodeMarketplace;
  if (githubMarketplaceRepo(source) === claudeMarketplace.source) return claudeMarketplace;
  return undefined;
}

/** Host 登记和跨端同步共用来源指纹，更新访问凭据不改变已安装插件的归属。 */
export function pluginMarketplaceSourceKey(source: Record<string, unknown>): string {
  let identity: unknown = source;
  if (source.source === "url" && typeof source.url === "string") {
    identity = ["url", URL.canParse(source.url) ? new URL(source.url).href : source.url];
  } else if (source.source === "git" || source.source === "github") {
    const repo = githubMarketplaceRepo(source);
    identity = [
      "git", repo ? `github:${repo}` : source.url, source.ref ?? "", source.path ?? "",
      Array.isArray(source.sparsePaths) ? [...source.sparsePaths].sort() : [],
    ];
  } else if (source.source === "file" || source.source === "directory") {
    identity = [source.source, source.path];
  } else if (source.source === "settings" && source.marketplace && typeof source.marketplace === "object" && "name" in source.marketplace) {
    identity = ["settings", source.marketplace.name];
  }
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(identity))));
}

/** 受管同步目录中的不同内容快照属于同一镜像，普通目录始终按实际路径识别。 */
export function mirroredMarketplaceOrigin(source: Record<string, unknown>, pluginRoot: string): string | undefined {
  if (source.source !== "directory" || typeof source.path !== "string") return undefined;
  const path = source.path.replaceAll("\\", "/");
  const prefix = pluginRoot.replaceAll("\\", "/").replace(/\/$/, "") + "/marketplace-sources/";
  if (!path.startsWith(prefix)) return undefined;
  return /^sync-([0-9a-f]{64})-[0-9a-f]{12}$/.exec(path.slice(prefix.length))?.[1];
}

// 商店「公开」分段只有一个 ZCode 官方市场 id，内置与第三方市场不再拆分身份。
export const PUBLIC_STORE_MARKETPLACE_IDS = [ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID] as const;

export function isPublicStoreMarketplaceId(id: string): boolean {
  return (PUBLIC_STORE_MARKETPLACE_IDS as readonly string[]).includes(id);
}
