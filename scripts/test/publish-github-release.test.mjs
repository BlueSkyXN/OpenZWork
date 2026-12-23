import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";
import {
  validateCliDistribution,
  validateExistingAssets,
  validateManifest,
  verifyCapacityException,
  validateMacShard,
  validateRun,
  validateSummary,
  validateTests,
} from "../publish-github-release.mjs";

const expected = {
  sourceTag: "v3.16.2-openzwork",
  sourceCommit: "a".repeat(40),
  sourceTree: "b".repeat(40),
  workflowCommit: "c".repeat(40),
  version: "3.16.2",
  platform: "windows-amd64",
  runUrl: "https://github.com/example/project/actions/runs/1",
};
const manifest = () => ({
  ...expected,
  productName: "OpenZWork",
  environment: "production",
  codeSigning: "unsigned",
  assets: [{ name: "OpenZWork-3.16.2-win-x64.exe", size: 123, sha256: "d".repeat(64) }],
});
const report = () => ({
  success: true,
  numFailedTests: 0,
  numFailedTestSuites: 0,
  numPassedTests: 1,
  numTotalTests: 2,
  testResults: [
    {
      name: "example.test.ts",
      status: "passed",
      assertionResults: [{ status: "passed" }, { status: "skipped" }],
    },
  ],
});
const summary = () => ({
  anyFailed: false,
  groups: [
    "shared-and-rpc",
    "services",
    "provider",
    "server",
    "desktop",
    "ui-and-web",
    "root-scripts",
  ].map((group) => ({ group, status: "passed", exit: 0 })),
});

test("publisher requires successful exact-source test runs", () => {
  const run = {
    name: "CI",
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "success",
    head_sha: expected.sourceCommit,
  };
  validateRun(run, "CI", expected.sourceCommit);
  for (const patch of [
    { name: "Installers" },
    { path: ".github/workflows/unrelated.yml" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { head_sha: "f".repeat(40) },
  ])
    assert.throws(() => validateRun({ ...run, ...patch }, "CI", expected.sourceCommit));
});

test("发布器接受同一正式标签的动态运行名，并拒绝其它标签或 workflow", () => {
  const tag = "v3.16.2+openzwork.1";
  for (const [name, file] of [
    ["CI", "ci.yml"],
    ["Extended checks (non-blocking)", "extended-checks.yml"],
    ["Installers", "installers.yml"],
    ["CI", "release-ci.yml"],
    ["Extended checks (non-blocking)", "release-extended.yml"],
    ["Installers", "release-installers.yml"],
  ]) {
    const run = {
      event: "push",
      head_branch: tag,
      name: `Release ${tag} / ${name}`,
      display_title: `Release ${tag} / ${name}`,
      path: `.github/workflows/${file}`,
      status: "completed",
      conclusion: "success",
      head_sha: expected.sourceCommit,
    };
    validateRun(run, name, expected.sourceCommit, tag);
    if (file.startsWith("release-")) {
      validateRun({ ...run, name: `Tag / ${name}` }, name, expected.sourceCommit, tag);
      assert.throws(() =>
        validateRun({ ...run, head_branch: "main" }, name, expected.sourceCommit, tag),
      );
    }
    assert.throws(() => validateRun(run, name, expected.sourceCommit, "v3.16.2-openzwork"));
    assert.throws(() =>
      validateRun(
        { ...run, path: ".github/workflows/other.yml" },
        name,
        expected.sourceCommit,
        tag,
      ),
    );
    assert.throws(() =>
      validateRun({ ...run, display_title: "branch Preview" }, name, expected.sourceCommit, tag),
    );
  }
});

test("4.2.0+openzwork.6 只允许已核实的 macOS 未分配作业及关联汇总缺失", () => {
  const commit = "d68e57a024b7e1f5775e93a68ef4f5696e098fd3";
  const tag = "v4.2.0+openzwork.6";
  const run = {
    id: 51308108634,
    run_attempt: 9,
    head_sha: commit,
    head_branch: tag,
    path: ".github/workflows/release-extended.yml",
    event: "push",
    name: `Release ${tag} / Extended checks (non-blocking)`,
    display_title: `Release ${tag} / Extended checks (non-blocking)`,
    status: "completed",
    conclusion: "failure",
  };
  const jobs = [
    {
      id: 158606506016,
      name: "checks / full suite shard (macos-arm64, ui-and-web)",
      conclusion: "cancelled",
      steps: [],
    },
    { name: "checks / full suite (macos-arm64)", conclusion: "failure" },
    { name: "checks / windows-repair", conclusion: "skipped" },
    ...[
      "Desktop Main baseline audit",
      "full suite (windows-amd64)",
      "full suite (linux-amd64)",
      "full suite shard (macos-arm64, services-and-supporting)",
      ...Array.from({ length: 7 }, (_, i) => `shard ${i}`),
    ].map((name) => ({ name: "checks / " + name, conclusion: "success" })),
  ];
  const check = (changes = {}, list = jobs) =>
    verifyCapacityException({ ...run, ...changes }, list, commit, tag);
  assert.equal(check().status, "not-run");
  for (const patch of [
    { id: 1 },
    { run_attempt: 10 },
    { head_sha: "f".repeat(40) },
    { status: "queued" },
  ])
    assert.throws(() => check(patch));
  for (const patch of [
    { steps: [{}] },
    { id: 1 },
    { runner_name: "runner" },
    { conclusion: "failure" },
  ])
    assert.throws(() => check({}, [{ ...jobs[0], ...patch }, ...jobs.slice(1)]));
  assert.throws(() => check({}, jobs.slice(0, -1)));
  for (const index of [3, 4, 5, 6])
    assert.throws(() =>
      check(
        {},
        jobs.map((j, i) => (i === index ? { ...j, conclusion: "failure" } : j)),
      ),
    );
  const partial = summary();
  partial.groups = partial.groups.filter(({ group }) => group !== "ui-and-web");
  assert.equal(validateMacShard(partial).length, 6);
  assert.throws(() => validateMacShard(summary()));
  assert.throws(() => validateMacShard({ ...partial, anyFailed: true }));
  assert.throws(() => validateMacShard({ ...partial, groups: partial.groups.slice(1) }));
});

test("publisher rejects wrong installer provenance and Preview identity", () => {
  validateManifest(manifest(), expected);
  for (const key of Object.keys(expected))
    assert.throws(() => validateManifest({ ...manifest(), [key]: "wrong" }, expected), key);
  for (const patch of [
    { environment: "test" },
    { productName: "OpenZWork Preview" },
    { assets: [] },
  ])
    assert.throws(() => validateManifest({ ...manifest(), ...patch }, expected));
});

test("修订版发布必须附带与平台及完整版本一致的包内核验", () => {
  const version = "3.16.2+openzwork.1";
  const input = { ...expected, sourceTag: `v${version}`, version };
  const value = {
    ...manifest(),
    ...input,
    upstreamVersion: "3.16.2",
    releaseRevision: "1",
    versionVerification: {
      platform: "windows-amd64",
      version,
      packageVersion: version,
      metadataVersion: version,
      upstreamVersion: "3.16.2",
      releaseRevision: "1",
      nativeBuildVersion: "3.16.2.1",
      productVersion: "3.16.2.1",
      productFlavor: "production",
    },
    assets: [{ name: `OpenZWork-${version}-win-x64.exe`, size: 123, sha256: "d".repeat(64) }],
  };
  validateManifest(value, input);
  assert.throws(() => validateManifest({ ...value, versionVerification: undefined }, input));
  for (const patch of [
    { platform: "linux-amd64" },
    { productFlavor: "preview" },
    { packageVersion: "3.16.2" },
    { nativeBuildVersion: "3.16.2.0" },
  ])
    assert.throws(() =>
      validateManifest(
        { ...value, versionVerification: { ...value.versionVerification, ...patch } },
        input,
      ),
    );
});

test("publisher rejects duplicate formats, unsafe names, empty files and invalid hashes", () => {
  const valid = manifest();
  assert.throws(() =>
    validateManifest({ ...valid, assets: [valid.assets[0], valid.assets[0]] }, expected),
  );
  for (const patch of [
    { name: "../OpenZWork-3.16.2-win-x64.exe" },
    { name: "OpenZWork-3.16.2-win-x64_TEST.exe" },
    { size: 0 },
    { size: -1 },
    { sha256: "bad" },
  ])
    assert.throws(() =>
      validateManifest({ ...valid, assets: [{ ...valid.assets[0], ...patch }] }, expected),
    );
});

test("publisher validates every Linux target and native architecture alias", () => {
  const input = { ...expected, platform: "linux-amd64" };
  const value = {
    ...manifest(),
    platform: input.platform,
    assets: [
      ["x86_64", "AppImage"],
      ["amd64", "deb"],
      ["x86_64", "rpm"],
      ["x64", "pkg.tar.zst"],
    ].map(([arch, ext]) => ({
      name: `OpenZWork-3.16.2-linux-${arch}.${ext}`,
      size: 123,
      sha256: "d".repeat(64),
    })),
  };
  validateManifest(value, input);
  value.assets[3] = value.assets[2];
  assert.throws(() => validateManifest(value, input));
});

test("test validation rejects misleading success and incomplete accounting", () => {
  assert.deepEqual(validateTests(report()), { files: 1, passed: 1, skipped: 1, failed: 0 });
  for (const patch of [
    { success: false },
    { numFailedTests: 1 },
    { numFailedTestSuites: 1 },
    { numRuntimeErrorTestSuites: 1 },
    { numTotalTests: 3 },
    { numPassedTests: 2 },
  ])
    assert.throws(() => validateTests({ ...report(), ...patch }));
  const bad = report();
  bad.testResults[0].assertionResults[0].status = "failed";
  assert.throws(() => validateTests(bad));
});

test("all seven Extended groups must finish with successful process exits", () => {
  validateSummary(summary());
  const missing = summary();
  missing.groups.pop();
  assert.throws(() => validateSummary(missing));
  const duplicate = summary();
  duplicate.groups[0] = duplicate.groups[1];
  assert.throws(() => validateSummary(duplicate));
  for (const patch of [{ status: "cancelled" }, { exit: 1 }, { exit: null }]) {
    const bad = summary();
    Object.assign(bad.groups[0], patch);
    assert.throws(() => validateSummary(bad));
  }
});

test("发布器绑定 CLI 包、内容报告、源码及构建平台", () => {
  const source = {
    version: "3.18.2+openzwork.1",
    platform: "macos-arm64",
    sourceCommit: expected.sourceCommit,
    sourceTree: expected.sourceTree,
    workflowCommit: expected.workflowCommit,
  };
  const cli = {
    ...source,
    tarball: `zcode-${source.version}.tar.gz`,
    tarballSize: 123,
    tarballSha256: "d".repeat(64),
  };
  const verification = {
    runtimeTarget: "darwin-arm64",
    ok: true,
    version: source.version,
    expectedVersion: source.version,
    tarballSha256: cli.tarballSha256,
  };
  validateCliDistribution(cli, verification, source);
  for (const patch of [
    { platform: "linux-amd64" },
    { version: "3.17.2" },
    { sourceCommit: "e".repeat(40) },
    { sourceTree: "e".repeat(40) },
    { workflowCommit: "e".repeat(40) },
    { tarball: "../archive.tar.gz" },
    { tarballSize: 0 },
    { tarballSha256: "invalid" },
  ])
    assert.throws(() => validateCliDistribution({ ...cli, ...patch }, verification, source));
  for (const patch of [
    { ok: false },
    { runtimeTarget: "win32-x64" },
    { version: "3.17.2" },
    { expectedVersion: "3.17.2" },
    { tarballSha256: "e".repeat(64) },
  ])
    assert.throws(() => validateCliDistribution(cli, { ...verification, ...patch }, source));
});

test("draft resume reuses identical assets and rejects overwrite or incomplete publication", () => {
  const files = new Map([["installer.exe", { size: 123, sha256: "d".repeat(64) }]]);
  const asset = {
    name: "installer.exe",
    state: "uploaded",
    size: 123,
    digest: `sha256:${"d".repeat(64)}`,
  };
  assert.deepEqual([...validateExistingAssets([], files)], []);
  assert.deepEqual([...validateExistingAssets([asset], files, true)], ["installer.exe"]);
  assert.throws(() => validateExistingAssets([], files, true));
  assert.throws(() => validateExistingAssets([asset, asset], files));
  for (const patch of [
    { name: "unknown.exe" },
    { size: 999 },
    { digest: `sha256:${"e".repeat(64)}` },
    { state: "starter" },
  ])
    assert.throws(() => validateExistingAssets([{ ...asset, ...patch }], files));
});

test("cloud publishing is manual, isolated from builds and uses least job permissions", async () => {
  const workflow = parse(
    await readFile(new URL("../../.github/workflows/installers.yml", import.meta.url), "utf8"),
  );
  assert.equal(workflow.permissions.contents, "read");
  assert.match(workflow.jobs.build.if, /!inputs.publish_installer_run/);
  assert.match(workflow.jobs.publish.if, /workflow_dispatch/);
  assert.match(workflow.jobs.publish.if, /inputs.publish_installer_run/);
  assert.deepEqual(workflow.jobs.publish.permissions, { actions: "read", contents: "write" });
  assert.match(workflow.concurrency.group, /publish_installer_run/);
  assert.ok(
    workflow.jobs.publish.steps.some(
      (step) => step.run === "node scripts/publish-github-release.mjs",
    ),
  );
  assert.ok(!workflow.jobs.publish.steps.some((step) => step.run?.includes("pnpm install")));
});
