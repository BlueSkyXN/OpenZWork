import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import { checkFile, collectTargets } from "../../scripts/check-test-timing.mjs";

const workflow = parse(
  await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const inspect = (body) =>
  checkFile(
    "sample.test.ts",
    `import { beforeEach, describe, it, test, vi } from "vitest";
import { waitFor } from "@testing-library/react";
${body}`,
    5_000,
  );

test("一层辅助函数按调用用例计时，参数化用例只报告一次，保留两处行号", () => {
  const hits = inspect(`const ms = 5_000;
async function ready() { await vi.waitFor(check, { timeout: ms }); }
it.each([1, 2])("slow", async () => { await ready(); });
it("ok", async () => { await ready(); }, 20_000);
test("larger", {timeout: 4000}, async () => { await waitFor(check, {timeout: ms}); });`);
  assert.deepEqual(hits, [
    { testLine: 5, waitLine: 4, waitMs: 5000, testMs: 5000 },
    { testLine: 7, waitLine: 7, waitMs: 5000, testMs: 4000 },
  ]);
});

test("套件继承、局部同名常量和用例覆盖按词法作用域判断", () => {
  const hits = inspect(`const ms = 5000;
describe.each([1])("suite", { timeout: 15_000 }, () => {
  it("inherits", async () => { await vi.waitFor(check, {timeout: ms}); });
  it("overrides", async () => { const ms = 3000; await vi.waitUntil(check, ms); }, 3000);
  it("inherits again", {retry: 0}, async () => { await vi.waitFor(check, {timeout: ms}); });
});`);
  assert.deepEqual(hits, [{ testLine: 6, waitLine: 6, waitMs: 3000, testMs: 3000 }]);
});

test("不猜动态值，跳过禁用期限、模拟时钟、同名方法和未调用的函数", () => {
  assert.deepEqual(
    inspect(`
it("unbounded", async () => { await vi.waitFor(check,{timeout: 5000}); }, 0);
it("unknown", {timeout: fromEnv()}, async () => { await vi.waitFor(check, 6000); });
it("options", { ...external }, async () => { await vi.waitFor(check, 6000); });
it("other", async () => {
  const neverCalled = async () => { await vi.waitFor(check, 6000); };
  await socket.waitFor(check, {timeout: 5000});
  await vi.waitFor(check, {timeout: fromEnv()});
});`),
    [],
  );
  assert.deepEqual(
    inspect(`it("fake", async () => {
    vi.useFakeTimers();
    await vi.waitFor(check, {timeout: 5000});
  });`),
    [],
  );
});

test("模拟时钟的用例不遮住同文件真实等待，公共钩子切换时钟时保守跳过", () => {
  const timed = 'it("timed", async () => { await vi.waitFor(check, {timeout: 5000}); });';
  assert.equal(inspect(`it("fake", () => { vi.useFakeTimers(); });\n${timed}`).length, 1);
  assert.deepEqual(inspect(`beforeEach(() => vi.useFakeTimers());\n${timed}`), []);
});

test("从实际 CI 读取核心与 CLI 配置，保留工作流命令行的独立覆盖", async () => {
  const targets = await collectTargets(workflow);
  assert.equal(targets.get("packages/desktop/test/hostBrokenPipeGuard.test.ts"), 30_000);
  assert.equal(
    targets.get("apps/zcode-cli/packages/adapters/tests/bash-direct-execution.test.ts"),
    5_000,
  );
  assert.equal(targets.get("apps/zcode-cli/packages/bootstrap/tests/plugins.test.ts"), 30_000);
  assert.equal(targets.get("apps/zcode-cli/packages/zbot-plugin/tests/hook.test.ts"), 5_000);
  assert.ok(workflow.jobs.static.steps.some((step) => step.run === "pnpm test:timing:check"));
});

test(
  "CI 汇总在失败前记录结果，重跑保留首次运行入口，成功与否仍由当前门禁判断",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "openzwork-ci-attempt-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const summary = join(dir, "summary.md");
    const run = (attempt, result) =>
      promisify(execFile)(
        "bash",
        ["-eo", "pipefail", "-c", workflow.jobs["ci-result"].steps[0].run],
        {
          env: {
            ...process.env,
            GITHUB_STEP_SUMMARY: summary,
            GITHUB_RUN_ATTEMPT: String(attempt),
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "example/repo",
            GITHUB_RUN_ID: "123",
            NEEDS: JSON.stringify({
              plan: { result: "success", outputs: { has_core: "true", has_e2e: "false" } },
              static: { result: "success" },
              checks: { result },
              "workflows-hub-e2e": { result: "skipped" },
            }),
          },
        },
      );
    await assert.rejects(run(1, "failure"));
    const first = await readFile(summary, "utf8");
    assert.match(first, /第 1 次[\s\S]*checks: failure/);
    await run(2, "success");
    const second = (await readFile(summary, "utf8")).slice(first.length);
    assert.match(second, /第 2 次[\s\S]*checks: success/);
    assert.match(second, /https:\/\/github.com\/example\/repo\/actions\/runs\/123\/attempts\/1/);
  },
);
