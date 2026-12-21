#!/usr/bin/env node
// OpenZWork(OZ-F012)：CI 分层与组件分组（docs/openzwork/ci/ci-job-orchestration.md）。
// 按事件决定 PR 层或完整层，PR 层再按改动文件只跑受影响的组件；输出给 ci.yml 的矩阵。
// 规则只往多里算：无法归类的路径、全局配置和构建脚本都按“全部组件”处理。
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FULL_LABEL = "ci:full";

export const PLATFORMS = {
  "linux-amd64": "ubuntu-latest",
  "macos-arm64": "macos-15",
  "windows-amd64": "windows-latest",
};
const ALL_PLATFORMS = ["macos-arm64", "windows-amd64", "linux-amd64"];
const E2E_FULL_PLATFORMS = ["linux-amd64", "macos-arm64"];
export const LANES = ["unit", "cli", "appserver"];
const ALL_GROUPS = [...LANES, "desktop"];

/** 只改这些路径时只跑静态检查。 */
const DOC_PATHS = [
  /^docs\//,
  /^local\//,
  /^LICENSE/i,
  /^[^/]+\.mdx?$/i,
  /^\.(?:agents|claude)\/.*\.mdx?$/i,
  /^apps\/zcode-cli\/docs\//,
  /^apps\/zcode-cli\/\.agents\/.*\.mdx?$/i,
  /^(?:apps|packages)\/[^/]+\/(?:AGENTS|CLAUDE|README(?:\.[^/]+)?)\.mdx?$/,
  /^apps\/zcode-cli\/(?:packages|tools|dependencies)\/[^/]+\/(?:README(?:_CN|\.[^/]+)?|CONTRACT)\.mdx?$/,
  /^(?:apps|packages)\/(?:.*\/)?src\/(?:.*\/)?CONTRACT\.md$/,
  /^packages\/desktop\/test\/runner\/CONTRACT\.md$/,
];

/** 全局配置与构建脚本：影响全部组件。 */
const GLOBAL_PATHS = [
  /^\.github\//,
  /^scripts\//,
  /^tests\/ci\//,
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^mise\.toml$/,
  /^tsconfig[^/]*\.json$/,
  /^turbo\.json$/,
  /^vitest[^/]*\.[cm]?[jt]s$/,
  /^\.npmrc$/,
];

// CLI 工作区依赖的根目录共享包（apps/zcode-cli 各包 package.json）。
const CLI_SHARED = [
  "shared",
  "session-control",
  "provider",
  "provider-node",
  "model-option-map",
  "formal-proof",
];

/** 路径前缀 → 受影响的组件。按依赖方向向上包含：共享包变了，依赖它的组件都要跑。 */
const COMPONENT_PATHS = [
  [/^apps\/zcode-cli\//, ALL_GROUPS],
  [new RegExp(`^packages/(${CLI_SHARED.join("|")})/`), ALL_GROUPS],
  [
    /^packages\/(rpc|client|plugin-api|design-runtime|stream-animate)\//,
    ["unit", "appserver", "desktop"],
  ],
  [/^packages\/services\//, ALL_GROUPS],
  [/^packages\/(server|zcode-server-cli)\//, ["unit", "appserver", "desktop"]],
  [/^packages\/(ui|web)\//, ["unit", "desktop"]],
  [/^packages\/(desktop|e2e-report)\//, ["unit", "desktop"]],
  [/^apps\/dev-docs\//, ["unit"]],
  [/^tests\/private-cleanup\//, ["unit", "cli", "appserver"]],
];

/** 改动文件 → 受影响的组件。纯文档返回空集合；无法归类的路径按全部组件处理。 */
export function classifyFiles(files) {
  const groups = new Set();
  const reasons = [];
  for (const file of files) {
    // SEA 也会打包 node-repl-host 的 README.md，只匹配 -plugin 会漏掉这个宿主。
    const pluginReadme =
      /^apps\/zcode-cli\/packages\/(?:[^/]+-plugin|node-repl-host)\/README\.md$/.test(file);
    if (!pluginReadme && DOC_PATHS.some((pattern) => pattern.test(file))) continue;
    if (GLOBAL_PATHS.some((pattern) => pattern.test(file))) {
      ALL_GROUPS.forEach((group) => groups.add(group));
      reasons.push(`${file}：全局配置`);
      continue;
    }
    const rule = COMPONENT_PATHS.find(([pattern]) => pattern.test(file));
    if (!rule) {
      ALL_GROUPS.forEach((group) => groups.add(group));
      reasons.push(`${file}：无法归类，按全部组件`);
      continue;
    }
    rule[1].forEach((group) => groups.add(group));
  }
  return { groups, reasons };
}

/**
 * 决定层级与矩阵。
 * - 完整层：push（main 与经 workflow_call 的正式 tag）、schedule、workflow_dispatch、带 ci:full 的 PR。
 * - PR 层：只在 Linux 上跑受影响的组件。
 * - 其他标签事件：不跑任何组件（workflow 已在作业条件里跳过，这里保持一致）。
 */
export function planCi({ eventName, action, labelName, labels = [], changedFiles }) {
  const pullRequest = eventName === "pull_request";
  if (pullRequest && action === "labeled" && labelName !== FULL_LABEL) {
    return { scope: "none", groups: [], core: [], e2e: [], reasons: ["其他标签事件"] };
  }
  const full = !pullRequest || labels.includes(FULL_LABEL);
  if (full) {
    return {
      scope: "full",
      groups: [...ALL_GROUPS],
      core: ALL_PLATFORMS.flatMap((platform) =>
        LANES.map((lane) => ({ lane, platform, os: PLATFORMS[platform] })),
      ),
      e2e: E2E_FULL_PLATFORMS.map((platform) => ({ platform, os: PLATFORMS[platform] })),
      reasons: [pullRequest ? `PR 带 ${FULL_LABEL} 标签` : `${eventName} 事件`],
    };
  }
  // 拿不到改动文件时按全部组件处理。
  const { groups, reasons } = changedFiles
    ? classifyFiles(changedFiles)
    : { groups: new Set(ALL_GROUPS), reasons: ["读取改动文件失败，按全部组件"] };
  return {
    scope: "pr",
    groups: ALL_GROUPS.filter((group) => groups.has(group)),
    core: LANES.filter((lane) => groups.has(lane)).map((lane) => ({
      lane,
      platform: "linux-amd64",
      os: PLATFORMS["linux-amd64"],
    })),
    e2e: groups.has("desktop") ? [{ platform: "linux-amd64", os: PLATFORMS["linux-amd64"] }] : [],
    reasons,
  };
}

function changedFilesOf(event) {
  const base = event.pull_request?.base?.sha;
  const head = event.pull_request?.head?.sha;
  if (!base || !head) return undefined;
  try {
    // 修复原因：禁用 rename 检测，避免源码被重命名/移动到文档路径或跨组件目录时只输出目标路径、遗漏原组件测试。
    const output = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", `${base}...${head}`],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return output.split("\n").filter(Boolean);
  } catch (error) {
    console.warn(`[ci-plan] git diff failed: ${error.message}`);
    return undefined;
  }
}

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const event = process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const pullRequest = eventName === "pull_request";
  const changedFiles = pullRequest ? changedFilesOf(event) : undefined;
  const plan = planCi({
    eventName,
    action: event.action,
    labelName: event.label?.name,
    labels: (event.pull_request?.labels ?? []).map((label) => label.name),
    changedFiles,
  });
  const outputs = {
    scope: plan.scope,
    core: JSON.stringify({ include: plan.core }),
    has_core: String(plan.core.length > 0),
    e2e: JSON.stringify({ include: plan.e2e }),
    has_e2e: String(plan.e2e.length > 0),
  };
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      `### CI 计划：${plan.scope === "full" ? "完整层" : plan.scope === "pr" ? "PR 层" : "跳过"}`,
      "",
      `- 组件：${plan.groups.length ? plan.groups.join("、") : "只跑静态检查"}`,
      `- core：${plan.core.map((entry) => `${entry.lane} (${entry.platform})`).join("、") || "无"}`,
      `- 桌面 E2E：${plan.e2e.map((entry) => entry.platform).join("、") || "无"}`,
      ...(changedFiles ? [`- 改动文件：${changedFiles.length} 个`] : []),
      ...plan.reasons.slice(0, 20).map((reason) => `- ${reason}`),
      "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
