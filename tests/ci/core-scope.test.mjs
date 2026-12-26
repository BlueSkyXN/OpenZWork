import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { planCi } from "../../scripts/ci-plan.mjs";
import { parseDocument } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const policy = JSON.parse(await readFile(new URL("./core-tests.json", import.meta.url), "utf8"));
const declared = policy.suites.flatMap((suite) => suite.files);
const workflow = async (name) =>
  parseDocument(await readFile(join(root, ".github/workflows", name), "utf8")).toJS();

test("core discovery keeps every declared regression and preserves process isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openzwork-core-scope-"));
  try {
    const output = join(dir, "discovered.json");
    await promisify(execFile)(
      process.execPath,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "list",
        "--config",
        "vitest.core.config.ts",
        "--filesOnly",
        `--json=${output}`,
      ],
      { cwd: root },
    );
    const discovered = JSON.parse(await readFile(output, "utf8"));
    const actual = discovered.map(({ file }) => relative(root, file).split(sep).join("/"));
    assert.equal(new Set(declared).size, declared.length);
    assert.deepEqual(actual.toSorted(), declared.toSorted());
    // OpenZWork v3.17.1 同步：desktopRuntimeEnv/zcodeAgentProcessManager/mcpSyncService/
    // subagentRuntimeConfigWatcher 随上游单测退役删除，fork-isolated 断言按存活清单收缩。
    for (const file of ["packages/desktop/test/e2eElectronWindowRecorder.test.ts"]) {
      const entry = discovered.find(
        (item) => relative(root, item.file).split(sep).join("/") === file,
      );
      assert.equal(entry?.projectName, "fork-isolated", file);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("core CI cannot be hidden behind historical collection or optional outcomes", async () => {
  const ci = await workflow("ci.yml");
  const steps = ci.jobs.checks.steps;
  const core = steps.filter((step) => step.run?.startsWith("pnpm test:ci:core"));
  assert.equal(core.length, 1);
  assert.equal(core[0].if, "matrix.lane == 'unit'");
  assert.equal(core[0]["continue-on-error"], undefined);
  const host = steps.find(
    (step) => step.run === "node scripts/build-windows-runtime-host.mjs --ensure",
  );
  assert.equal(host?.if, "runner.os == 'Windows' && matrix.lane == 'unit'");
  assert.ok(steps.indexOf(host) < steps.indexOf(core[0]));
  // 只依赖 plan（分层与组件分组），不排在任何历史汇总之后。
  assert.equal(ci.jobs.checks.needs, "plan");
  assert.ok(!steps.some((step) => /vitest list|pnpm (?:run )?test:unit/.test(step.run ?? "")));
});

test("repository Node regressions run in the blocking platform checks", async () => {
  const ci = await workflow("ci.yml");
  const steps = ci.jobs.checks.steps;
  const scriptSteps = steps.filter((step) => step.run === "pnpm test:repo-scripts");
  assert.equal(scriptSteps.length, 1);
  assert.equal(scriptSteps[0].if, "matrix.lane == 'unit' && runner.os != 'Windows'");
  assert.equal(scriptSteps[0]["continue-on-error"], undefined);
  const windows = steps.find((step) => step.name === "Windows repository script regressions");
  assert.equal(windows?.if, "matrix.lane == 'unit' && runner.os == 'Windows'");
  assert.equal(windows.shell, "pwsh");
  assert.match(windows.run, /LeaveDebugMode\(\)[\s\S]+pnpm test:repo-scripts/);
  assert.equal(windows["continue-on-error"], undefined);
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.match(manifest.scripts["test:repo-scripts"], /scripts\/test\/\*\.test\.mjs/);
  assert.match(manifest.scripts["test:repo-scripts"], /--test-concurrency=1/);
});

test("retired release archive regressions are no longer discovered", async () => {
  // OpenZWork v3.17.1 同步：上游退役 zcode-server-cli release/cli 单测；守护退役事实本身。
  const { access } = await import("node:fs/promises");
  for (const file of [
    "packages/zcode-server-cli/test/releaseInstaller.test.ts",
    "packages/zcode-server-cli/test/cli.test.ts",
  ]) {
    await assert.rejects(access(join(root, file)), void 0, file);
  }
});

test("project MCP regression runs after required runtime artifacts are built", async () => {
  const steps = (await workflow("ci.yml")).jobs.checks.steps;
  const build = steps.findIndex((step) => step.run === "node scripts/build-desktop-agent-cli.mjs");
  const regression = steps.findIndex((step) =>
    step.run?.includes("tests/mcp-project-config.test.ts"),
  );
  assert.ok(build >= 0 && regression > build);
  assert.equal(steps[build].if, undefined);
  assert.equal(steps[build]["continue-on-error"], undefined);
});

test("system prompt regressions run in core and independent CLI gates", async () => {
  // OpenZWork v3.17.1 同步：settingsPageConfig.test.ts 随上游退役删除。
  for (const file of [
    "packages/shared/src/system-prompt/contract.test.ts",
    "packages/ui/src/settings/system-prompt/contract.test.ts",
    "packages/ui/test/systemPromptSettingsLoading.test.ts",
  ])
    assert.ok(declared.includes(file), file);

  const steps = (await workflow("ci.yml")).jobs.checks.steps;
  const context = steps.find((step) => step.name === "System prompt context regression");
  const protocol = steps.find((step) => step.name === "CLI protocol regression");
  // 两个命令分属独立 step，避免 Windows shell 用后一次成功掩盖前一次失败。
  for (const step of [context, protocol]) {
    assert.ok(step);
    assert.equal(step.if, "matrix.lane == 'cli'");
    assert.equal(step["continue-on-error"], undefined);
    assert.ok(step.run.includes("--bail=1"));
  }
  assert.match(
    context.run,
    /@zcode\/core.*tests\/system-prompt-settings\.test\.ts.*tests\/context-builder\.test\.ts/,
  );
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.ok(manifest.scripts["verify:pre-push"].includes("pnpm run test:bot-turn-protocol"));
  const types = steps.find((step) => step.name === "CLI turn payload typecheck");
  assert.equal(types.if, protocol.if);
  assert.equal(types["continue-on-error"], undefined);
  assert.equal(
    types.run,
    "pnpm --filter @zcode/bootstrap exec tsc -p tsconfig.bot-turn-openzwork.json",
  );
  assert.ok(steps.indexOf(types) < steps.indexOf(protocol));
  assert.match(
    manifest.scripts["test:bot-turn-protocol"],
    /^pnpm --filter-prod "@zcode\/bootstrap\^\.\.\." run build &&/,
  );
  assert.ok(manifest.scripts["test:bot-turn-protocol"].includes(types.run));
  for (const run of [protocol.run, manifest.scripts["test:bot-turn-protocol"]]) {
    assert.match(
      run,
      /@zcode\/bootstrap exec vitest run [^\n]*tests\/session-mapper-turn-payload\.test\.ts --bail=1/,
    );
  }
  assert.ok(protocol.run.includes("tests/zcode-protocol.test.ts"));
  assert.doesNotMatch(protocol.run, /(?: -t |testNamePattern)/);
});

test("legacy memory isolation runs through real CLI startup in blocking CI", async () => {
  const steps = (await workflow("ci.yml")).jobs.checks.steps;
  const step = steps.find((candidate) => candidate.name === "Legacy memory isolation regression");
  assert.ok(step);
  assert.equal(step.if, "matrix.lane == 'cli'");
  assert.equal(step["continue-on-error"], undefined);
  assert.match(step.run, /@zcode\/bootstrap.*tests\/memory-isolation\.test\.ts --bail=1$/);
});

test("model capability rules and final requests have blocking CI coverage", async () => {
  assert.ok(declared.includes("packages/provider-node/test/model-capability-rules.test.ts"));
  const steps = (await workflow("ci.yml")).jobs.checks.steps;
  const build = steps.findIndex((step) => step.run === "node scripts/build-desktop-agent-cli.mjs");
  const index = steps.findIndex(
    (step) => step.name === "Model capability request mapping regression",
  );
  assert.ok(build >= 0 && index > build);
  assert.equal(steps[index].if, "matrix.lane == 'cli'");
  assert.equal(steps[index]["continue-on-error"], undefined);
  assert.match(
    steps[index].run,
    /--filter @zcode\/adapters exec vitest run tests\/model-capability-wire\.test\.ts/,
  );
});

for (const [name, stepName, files] of [
  [
    "SQLite cold resume",
    "Workflow scheduling and auxiliary session regression",
    [
      "tests/provider-registry-app-runtime.test.ts",
      "tests/config-package-runtime.test.ts",
      "tests/v4-cold-resume.test.ts",
      "tests/workflow-concurrency-governor.test.ts",
      "tests/workflow-effective-selection.test.ts",
      "tests/workflow-fault-matrix.stop.test.ts",
      "tests/zcode-protocol-transport.test.ts",
    ],
  ],
  [
    "ToolSearch SQLite hydration",
    "ToolSearch runtime regression",
    [
      "tests/tool-search-execution.test.ts",
      "tests/tool-search-hydration.test.ts",
      "tests/tool-search-result-budget.test.ts",
      "tests/tool-search-subagent.test.ts",
      "tests/tool-search-request-preparation.test.ts",
    ],
  ],
  [
    "bundled plugin",
    "Local bundled plugins and metadata regression",
    ["tests/plugins.test.ts", "tests/plugins-protocol.test.ts", "tests/skills.test.ts"],
  ],
]) {
  test(`${name} regressions retain every file with one worker and declared deadlines`, async () => {
    const steps = (await workflow("ci.yml")).jobs.checks.steps;
    const step = steps.find((entry) => entry.name === stepName);
    assert.ok(step);
    assert.equal(step.if, "matrix.lane == 'cli'");
    assert.equal(step["continue-on-error"], undefined);
    assert.deepEqual(step.run.match(/tests\/[^ ]+\.test\.ts/g), files);
    assert.match(step.run, /--no-file-parallelism(?: |$)/);
    assert.match(step.run, /--maxWorkers=1(?: |$)/);
    assert.match(step.run, /--bail=1$/);
    // 仅真实插件缓存集成采用 30 秒期限；其余步骤和额外参数仍按原门禁拒绝。
    const command =
      stepName === "Local bundled plugins and metadata regression"
        ? step.run.replace(" --testTimeout=30000", "")
        : step.run;
    if (stepName === "Local bundled plugins and metadata regression") {
      assert.match(step.run, /--testTimeout=30000(?: |$)/);
      // Windows 上两个冷缓存技能场景与企业 App 同时复制插件时会超时，防止重复登记回并行步骤。
      const auxiliary = steps.find((entry) => entry.name === "Auxiliary model runtime regression");
      assert.match(auxiliary.run, /tests\/enterprise-text\.test\.ts/);
      assert.doesNotMatch(auxiliary.run, /tests\/skills\.test\.ts/);
    }
    assert.doesNotMatch(command, /--(?:testTimeout|test-timeout|retry|testNamePattern)| -t /);
  });
}

test("extended checks keep real failures and run independently with Electron prepared", async () => {
  const extended = await workflow("extended-checks.yml");
  for (const job of Object.values(extended.jobs)) {
    assert.equal(
      job.needs,
      job === extended.jobs["historical-results"] ? "historical-tests" : undefined,
    );
    assert.equal(job["continue-on-error"], undefined);
    for (const step of job.steps) assert.equal(step["continue-on-error"], undefined);
  }
  const tests = extended.jobs["historical-tests"].steps;
  assert.ok(tests.some((step) => step.run === "pnpm install --frozen-lockfile"));
  const host = tests.find(
    (step) => step.run === "node scripts/build-windows-runtime-host.mjs --ensure",
  );
  assert.equal(
    host?.if,
    "runner.os == 'Windows' && (matrix.shard == 'services' || matrix.shard == 'supporting')",
  );
  assert.ok(tests.indexOf(host) < tests.findIndex((step) => step.id === "full_tests"));
  // 2026-10-20：全量套件改为分组执行，脚本内建组级时限与逐组 JSON；断言从单条
  // vitest 命令改为分组入口，语义不变（真实失败仍失败、结果仍上传）。
  assert.ok(
    tests.some(
      (step) =>
        step.run === "node .ci-tools/scripts/run-full-suite-groups.mjs --shard=${{ matrix.shard }}",
    ),
  );
  assert.ok(
    extended.jobs["desktop-main-audit"].steps.some((step) =>
      step.run?.includes("tsc -p packages/desktop/tsconfig.main.json --noEmit"),
    ),
  );
});

test("Core lanes retain independent prerequisites and a fail-closed CI result", async () => {
  const ci = await workflow("ci.yml");
  const checks = ci.jobs.checks;
  // 矩阵由 plan 生成：完整层为三平台 × unit、cli、appserver（docs/openzwork/ci/ci-job-orchestration.md）。
  assert.equal(checks.strategy.matrix, "${{ fromJSON(needs.plan.outputs.core) }}");
  assert.equal(checks.if, "needs.plan.outputs.has_core == 'true'");
  const full = planCi({ eventName: "push" }).core;
  assert.deepEqual(
    [...new Set(full.map((entry) => entry.platform))],
    ["macos-arm64", "windows-amd64", "linux-amd64"],
  );
  assert.deepEqual([...new Set(full.map((entry) => entry.lane))], ["unit", "cli", "appserver"]);
  assert.equal(checks.name, "core ${{ matrix.lane }} (${{ matrix.platform }})");
  const steps = checks.steps;
  const coreIndex = steps.findIndex((step) => step.id === "core_tests");
  for (const [name, condition] of [
    ["Install dependencies (frozen lockfile, no scripts)", undefined],
    ["Application typecheck", undefined],
    ["Agent workspace typecheck (turbo)", undefined],
    ["Build CLI and required MCP runtimes", undefined],
    ["Build remote server bundle", "matrix.lane == 'unit' || matrix.lane == 'appserver'"],
  ]) {
    const index = steps.findIndex((step) => step.name === name);
    assert.ok(index >= 0 && index < coreIndex, name);
    assert.equal(steps[index].if, condition, name);
  }
  // 每个步骤都属于某条 lane 或所有 lane 共有的前置，没有因拆分而落空的条件。
  for (const step of steps) {
    if (step.if === undefined) continue;
    assert.match(step.if, /matrix\.lane == '(?:unit|cli|appserver)'/, step.name ?? step.uses);
  }
  const upload = steps.find((step) => step.name === "Upload core test results");
  assert.equal(
    upload.if,
    "always() && matrix.lane == 'unit' && steps.core_tests.outcome != 'skipped'",
  );
  assert.equal(upload.with.name, "core-tests-${{ matrix.platform }}");
  const staticSteps = ci.jobs.static.steps;
  assert.equal(
    staticSteps.find((s) => s.run === "pnpm db:schema:check")?.env?.SQLITE_SCHEMA_BASE_REF,
    "${{ github.event.pull_request.base.sha || (github.event_name == 'push' && github.ref == 'refs/heads/main' && github.event.before != '0000000000000000000000000000000000000000' && github.event.before) || 'HEAD' }}",
  );
  const docs = staticSteps.find((s) => s.name === "Documentation contracts");
  assert.equal(docs?.if, "needs.plan.outputs.has_core == 'false'");
  for (const file of [
    "automatic-release.test.mjs",
    "conversation-session-formal-admission-audit.test.mjs",
    "featureBoundaryGraph.test.ts",
  ])
    assert.ok(docs.run.includes(file));
  const gate = ci.jobs["ci-result"];
  assert.equal(gate.name, "CI result");
  assert.deepEqual(gate.needs, ["plan", "static", "checks", "workflows-hub-e2e"]);
  assert.match(gate.if, /^always\(\) && /);
  assert.equal(gate["runs-on"], "ubuntu-latest");
  assert.equal(gate.steps.length, 1);
  const step = gate.steps[0];
  assert.equal(step.shell, "bash");
  assert.equal(step.env.NEEDS, "${{ toJSON(needs) }}");
  if (process.platform !== "win32") {
    const exec = promisify(execFile);
    const needs = (overrides, plan = { has_core: "true", has_e2e: "true" }) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries({
            plan: "success",
            static: "success",
            checks: "success",
            "workflows-hub-e2e": "success",
            ...overrides,
          }).map(([key, result]) => [key, { result, outputs: key === "plan" ? plan : {} }]),
        ),
      );
    const cases = [
      [{}, true],
      [
        { checks: "skipped", "workflows-hub-e2e": "skipped" },
        true,
        { has_core: "false", has_e2e: "false" },
      ],
      [{ "workflows-hub-e2e": "skipped" }, true, { has_core: "true", has_e2e: "false" }],
      [{ checks: "skipped" }, false],
      [{ "workflows-hub-e2e": "skipped" }, false],
      [{}, false, {}],
      [{}, false, { has_core: "true", has_e2e: "false" }],
      [{ checks: "failure" }, false],
      [{ checks: "cancelled" }, false],
      [{ "workflows-hub-e2e": "failure" }, false],
      [{ "workflows-hub-e2e": "cancelled" }, false],
      [{ static: "failure" }, false],
      [{ static: "skipped" }, false],
      [{ plan: "failure", checks: "skipped", "workflows-hub-e2e": "skipped" }, false],
      [{ plan: "skipped" }, false],
    ];
    for (const [overrides, ok, plan] of cases) {
      const run = exec("bash", ["-e", "-o", "pipefail", "-c", step.run], {
        env: { ...process.env, GITHUB_STEP_SUMMARY: "", NEEDS: needs(overrides, plan) },
      });
      if (ok) await run;
      else await assert.rejects(run, JSON.stringify(overrides));
    }
  }
  for (const job of Object.values(ci.jobs)) {
    assert.equal(job["continue-on-error"], undefined);
    for (const step of job.steps) assert.equal(step["continue-on-error"], undefined);
  }
});

test("OZ-C016 Office 回归 lane 构建并运行实际表格面板回放", async () => {
  const ci = await workflow("ci.yml");
  const step = ci.jobs.checks.steps.find(
    (item) => item.name === "Office panel manual refresh regression",
  );
  assert.ok(step);
  assert.equal(step.if, "matrix.lane == 'cli'");
  assert.ok(!step["continue-on-error"]);
  assert.deepEqual(
    step.run
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim()),
    [
      "pnpm --filter @zcode/office-runtime test",
      "pnpm --filter @zcode/spreadsheets-plugin build",
      "pnpm --filter @zcode/spreadsheets-plugin test:e2e",
    ],
  );
  const plugin = JSON.parse(
    await readFile(join(root, "apps/zcode-cli/packages/spreadsheets-plugin/package.json"), "utf8"),
  );
  assert.equal(plugin.scripts["test:e2e"], "node ../office-runtime/scripts/e2e.mjs");
});

test("每个仍引用 Bot 场景数据的桌面用例都能读取自己的合成夹具", async () => {
  const base = join(root, "packages/desktop/test/e2e");
  const specs = await readdir(join(base, "bots"), { recursive: true });
  const references = new Set();
  for (const file of specs.filter((name) => name.endsWith(".test.ts"))) {
    const source = await readFile(join(base, "bots", file), "utf8");
    for (const match of source.matchAll(
      /(?:readBotSyntheticFixture\(\s*["']|fixtures\/bots\/)([\w-]+\.json)["']/g,
    )) {
      references.add(match[1]);
    }
  }
  assert.ok(references.size > 0);
  for (const name of references) {
    const fixture = JSON.parse(await readFile(join(base, "fixtures/bots", name), "utf8"));
    assert.equal(fixture.classification, "synthetic", name);
    assert.ok(fixture.caseId && fixture.syntheticReason, name);
  }
});
