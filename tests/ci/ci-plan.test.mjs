// OpenZWork(OZ-F012)：CI 分层与组件分组（docs/openzwork/ci/ci-job-orchestration.md）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { officialSeaPlugins } from "../../apps/zcode-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";
import { classifyFiles, FULL_LABEL, planCi } from "../../scripts/ci-plan.mjs";

const pr = (changedFiles, extra = {}) =>
  planCi({ eventName: "pull_request", action: "synchronize", changedFiles, ...extra });
const lanes = (plan) => plan.core.map((entry) => `${entry.lane}@${entry.platform}`);

test("只改文档时只跑静态检查，不调度 core 与桌面 E2E", () => {
  const plan = pr([
    "docs/specs/zbot-openzwork.md",
    "AGENTS.md",
    "packages/services/src/zbot-openzwork/CONTRACT.md",
    ".agents/skills/x/SKILL.md",
    "local/notes.txt",
    "packages/ui/AGENTS.md",
    "packages/formal-proof/README.md",
    "apps/zcode-cli/packages/bundled-skills/README.md",
    "apps/zcode-cli/packages/zbot-plugin/src/CONTRACT.md",
    "apps/zcode-cli/docs/design/v2/zbot-openzwork.md",
    "apps/zcode-cli/.agents/skills/opentui/SKILL.md",
    "packages/desktop/test/runner/CONTRACT.md",
  ]);
  assert.equal(plan.scope, "pr");
  assert.deepEqual(plan.groups, []);
  assert.deepEqual(plan.core, []);
  assert.deepEqual(plan.e2e, []);
});

test(".agents 脚本配置与运行时模板/技能/夹具 Markdown 不得按纯文档跳过", () => {
  for (const file of [
    ".agents/skills/openzwork-maintenance/scripts/scan.mjs",
    ".agents/skills/openzwork-maintenance/knowledge/pitfalls.yaml",
    ".agents/skills/architecture-governance/scripts/context-package.mjs",
    "apps/zcode-cli/packages/zbot-plugin/templates/AGENTS.md",
    "apps/zcode-cli/packages/zbot-plugin/templates/COMPANION.md",
    // 对照实际 SEA 清单，包含目录名不以 -plugin 结尾的 node-repl-host。
    ...officialSeaPlugins.map(
      ({ rootPath }) => `apps/zcode-cli/${rootPath.split(sep).join("/")}/README.md`,
    ),
    "apps/zcode-cli/packages/documents-plugin/skills/docx/SKILL.md",
    "apps/zcode-cli/packages/android-emulator-plugin/templates/compose-app/README.md",
    "apps/zcode-cli/packages/core/tests/fixtures/memory/dream-prompt.md",
  ]) {
    const plan = pr([file]);
    assert.deepEqual(plan.groups, ["unit", "cli", "appserver", "desktop"], file);
    assert.deepEqual(
      lanes(plan),
      ["unit@linux-amd64", "cli@linux-amd64", "appserver@linux-amd64"],
      file,
    );
    assert.deepEqual(plan.e2e, [{ platform: "linux-amd64", os: "ubuntu-latest" }], file);
  }

  for (const file of [
    "packages/desktop/test/e2e/fixtures/fs/conversation-session/conversation-session-open-file-attachment/sample.md",
    "packages/desktop/test/e2e/fixtures/plugin-mcp-skill/e2e-plugin-mcp-ping/skills/plugin-mcp-ping/SKILL.md",
  ]) {
    const plan = pr([file]);
    assert.deepEqual(plan.groups, ["unit", "desktop"], file);
    assert.deepEqual(lanes(plan), ["unit@linux-amd64"], file);
    assert.deepEqual(plan.e2e, [{ platform: "linux-amd64", os: "ubuntu-latest" }], file);
  }
});

test("PR 层只在 Linux 上跑受影响的组件", () => {
  assert.deepEqual(lanes(pr(["packages/ui/src/zbot-openzwork/ZbotDialog.tsx"])), [
    "unit@linux-amd64",
  ]);
  assert.deepEqual(pr(["packages/ui/src/x.ts"]).e2e, [
    { platform: "linux-amd64", os: "ubuntu-latest" },
  ]);
  assert.deepEqual(lanes(pr(["packages/services/src/zbot-openzwork/service.ts"])), [
    "unit@linux-amd64",
    "cli@linux-amd64",
    "appserver@linux-amd64",
  ]);
  assert.deepEqual(lanes(pr(["packages/server/src/index.ts"])), [
    "unit@linux-amd64",
    "appserver@linux-amd64",
  ]);
  assert.deepEqual(lanes(pr(["apps/dev-docs/src/page.tsx"])), ["unit@linux-amd64"]);
  assert.deepEqual(pr(["apps/dev-docs/src/page.tsx"]).e2e, []);
  assert.deepEqual(lanes(pr(["tests/private-cleanup/remote-chain-local.test.ts"])), [
    "unit@linux-amd64",
    "cli@linux-amd64",
    "appserver@linux-amd64",
  ]);
});

test("CLI 与它依赖的共享包改动触发全部组件", () => {
  for (const file of [
    "apps/zcode-cli/packages/core/src/agent/turn.ts",
    "packages/shared/src/zcode-protocol/index.ts",
    "packages/session-control/src/contract/app.ts",
    "packages/provider-node/src/index.ts",
  ]) {
    const plan = pr([file]);
    assert.deepEqual(plan.groups, ["unit", "cli", "appserver", "desktop"], file);
    assert.ok(
      plan.core.every((entry) => entry.platform === "linux-amd64"),
      file,
    );
  }
});

test("全局配置、构建脚本和无法归类的路径按全部组件处理", () => {
  for (const file of [
    ".github/workflows/ci.yml",
    "scripts/build-desktop-agent-cli.mjs",
    "tests/ci/core-tests.json",
    "pnpm-lock.yaml",
    "package.json",
    "tsconfig.base.json",
    "packages/android/build.gradle",
    "tests/something-new/x.test.ts",
  ]) {
    const { groups, reasons } = classifyFiles([file]);
    assert.deepEqual([...groups].sort(), ["appserver", "cli", "desktop", "unit"], file);
    assert.equal(reasons.length, 1, file);
  }
});

test("完整层：push、tag、定时、手动和 ci:full 标签都跑三平台全部 lane 与两平台桌面 E2E", () => {
  for (const input of [
    { eventName: "push" },
    { eventName: "schedule" },
    { eventName: "workflow_dispatch" },
    {
      eventName: "pull_request",
      action: "synchronize",
      labels: [FULL_LABEL],
      changedFiles: ["docs/a.md"],
    },
    { eventName: "pull_request", action: "labeled", labelName: FULL_LABEL, labels: [FULL_LABEL] },
  ]) {
    const plan = planCi(input);
    assert.equal(plan.scope, "full", JSON.stringify(input));
    assert.equal(plan.core.length, 9);
    assert.deepEqual(
      new Set(plan.core.map((entry) => entry.platform)),
      new Set(["macos-arm64", "windows-amd64", "linux-amd64"]),
    );
    assert.deepEqual(
      plan.e2e.map((entry) => entry.platform),
      ["linux-amd64", "macos-arm64"],
    );
    assert.deepEqual(
      plan.core.find((entry) => entry.platform === "windows-amd64"),
      { lane: "unit", platform: "windows-amd64", os: "windows-latest" },
    );
  }
});

test("其他标签事件不调度任何作业；拿不到改动文件时按全部组件", () => {
  const other = planCi({
    eventName: "pull_request",
    action: "labeled",
    labelName: "docs",
    labels: ["docs"],
  });
  assert.equal(other.scope, "none");
  assert.deepEqual(other.core, []);
  assert.deepEqual(other.e2e, []);
  const unknown = pr(undefined);
  assert.deepEqual(unknown.groups, ["unit", "cli", "appserver", "desktop"]);
  assert.equal(unknown.e2e.length, 1);
});

test("脚本按 GitHub 事件文件输出矩阵，PR 事件用 base...head 的真实 git 差异", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "ci@example.invalid");
    git("config", "user.name", "ci");
    writeFileSync(join(dir, "README.md"), "a\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(dir, "packages/ui/src"), { recursive: true });
    writeFileSync(join(dir, "packages/ui/src/a.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const eventPath = join(dir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        action: "synchronize",
        pull_request: { base: { sha: base }, head: { sha: head }, labels: [] },
      }),
    );
    const outputPath = join(dir, "output.txt");
    writeFileSync(outputPath, "");
    execFileSync(process.execPath, [join(process.cwd(), "scripts/ci-plan.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: "",
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(outputPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    assert.equal(outputs.scope, "pr");
    assert.deepEqual(JSON.parse(outputs.core), {
      include: [{ lane: "unit", platform: "linux-amd64", os: "ubuntu-latest" }],
    });
    assert.equal(outputs.has_core, "true");
    assert.equal(outputs.has_e2e, "true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("源码被重命名到文档路径时仍按旧路径调度受影响组件，不得误判为纯文档", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-rename-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "ci@example.invalid");
    git("config", "user.name", "ci");
    mkdirSync(join(dir, "packages/ui/src"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "packages/ui/src/moved.ts"), "export const kept = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("mv", "packages/ui/src/moved.ts", "docs/moved.md");
    git("commit", "-qm", "rename to doc");
    const head = git("rev-parse", "HEAD");
    const eventPath = join(dir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        action: "synchronize",
        pull_request: { base: { sha: base }, head: { sha: head }, labels: [] },
      }),
    );
    const outputPath = join(dir, "output.txt");
    writeFileSync(outputPath, "");
    execFileSync(process.execPath, [join(process.cwd(), "scripts/ci-plan.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: "",
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(outputPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    assert.equal(outputs.scope, "pr");
    assert.deepEqual(JSON.parse(outputs.core), {
      include: [{ lane: "unit", platform: "linux-amd64", os: "ubuntu-latest" }],
    });
    assert.equal(outputs.has_core, "true");
    assert.equal(outputs.has_e2e, "true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
