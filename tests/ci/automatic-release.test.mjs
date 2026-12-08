import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";
import { OPENZWORK_TAG_PATTERN } from "../../scripts/openzwork-version.mjs";
import releaseConfig from "../../.release-it.mjs";
import { Eta } from "eta";

const load = async (file) =>
  parse(await readFile(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8"));
const [ci, extended, installers, release, installerBuilds] = await Promise.all(
  ["ci.yml", "extended-checks.yml", "installers.yml", "release.yml", "release-installers.yml"].map(
    load,
  ),
);

test("formal tags run all three existing gates and carry a common release identity", () => {
  const template = new Eta({
    autoEscape: false,
    useWith: true,
    tags: ["${", "}"],
    parse: { interpolate: "" },
  });
  for (const [version, expected] of [
    ["3.16.3", "v3.16.3-openzwork"],
    ["3.16.2+openzwork.1", "v3.16.2+openzwork.1"],
    ["3.16.3+openzwork.1", "v3.16.3+openzwork.1"],
  ])
    assert.equal(template.renderString(releaseConfig.git.tagName, { version }), expected);
  assert.equal(releaseConfig.github.release, false);
  assert.equal(releaseConfig.npm.publish, false);
  const env = installerBuilds.jobs.installer.env;
  assert.equal(
    env.RELEASE_TAG,
    "${{ inputs.release_tag || (github.ref_type == 'tag' && github.ref_name) || '' }}",
  );
  assert.equal(
    env.RELEASE_COMMIT,
    "${{ inputs.release_commit || (github.ref_type == 'tag' && github.sha) || '' }}",
  );
  // 三条路由共用一个清单步骤；路由由 IS_RELEASE / IS_BUILD_PRODUCTION 决定，
  // 正式 tag 对应 IS_RELEASE=1（Preview 与 production 仅构建都不写 RELEASE-MANIFEST）。
  assert.equal(
    installerBuilds.jobs.installer.steps.find((step) => step.name === "Record build provenance").env
      .IS_RELEASE,
    "${{ (inputs.release_tag || github.ref_type == 'tag') && '1' || '0' }}",
  );
});

test("只有正式 tag 的 push 能经三个独立工作流创建自动 Release", async () => {
  assert.deepEqual(Object.keys(release.on).sort(), ["workflow_dispatch", "workflow_run"]);
  const sources = [
    await load("release-ci.yml"),
    await load("release-extended.yml"),
    installerBuilds,
  ];
  assert.deepEqual(release.on.workflow_run, {
    workflows: sources.map((source) => source.name),
    types: ["completed"],
  });
  for (const ordinary of [ci, extended, installers]) {
    assert.ok(!release.on.workflow_run.workflows.includes(ordinary.name));
    assert.ok(ordinary.on.push.branches.length);
    assert.equal(ordinary.on.push.tags, undefined);
  }
  for (const [index, source] of sources.entries()) {
    // workflow_call 的完成事件归调用者。只有 push.tags 能独立创建这些运行。
    assert.deepEqual(
      Object.keys(source.on).filter((key) => key !== "workflow_call"),
      ["push"],
    );
    assert.deepEqual(Object.keys(source.on.push), ["tags"]);
    assert.deepEqual(source.on.push.tags, sources[0].on.push.tags);
    const gateName = [ci, extended, installers][index].name;
    assert.equal(source.name, "Tag / " + gateName);
    assert.equal(source["run-name"], "Release ${{ github.ref_name }} / " + gateName);
    assert.deepEqual(source.permissions, { contents: "read" });
  }
  assert.equal(sources[0].jobs.checks.uses, "./.github/workflows/ci.yml");
  assert.equal(sources[1].jobs.checks.uses, "./.github/workflows/extended-checks.yml");
  assert.equal(installers.jobs.build.uses, "./.github/workflows/release-installers.yml");
  assert.deepEqual(Object.keys(sources[2].jobs).sort(), ["agent-node-dist", "installer"]);
  // 本组 Actions 模式使用字符组、重复 +、转义的加号及不跨目录的 *。负模式按声明顺序覆盖。
  const filters = sources[0].on.push.tags.map((filter) => {
    const pattern = filter.replace(/^!/, "").replaceAll(".", "\\.").replaceAll("*", "[^/]*");
    return { include: !filter.startsWith("!"), regex: new RegExp("^" + pattern + "$") };
  });
  const tags = [
    "main",
    "codex/test",
    "v4.2.0-rc1-openzwork",
    "v4.2.0+openzwork.0",
    "v4.2.0+openzwork.01",
    "v4.2.0openzwork.1",
    "v4.2.0-openzwork.1",
    "v4.2.0+openzwork.1.0",
    "v4.2.0+openzwork.a",
    "v4.2.0+openzwork.1/extra",
    "v4.2-openzwork",
    "v4x2x0-openzwork",
    "v4.2.0-OPENZWORK",
  ];
  for (const base of ["0.0.0", "4.2.0", "10.12.30", "01.2.3", "1.02.3", "1.2.03"]) {
    for (const suffix of ["-openzwork", "+openzwork.1", "+openzwork.120", "+openzwork.00"]) {
      tags.push("v" + base + suffix);
    }
  }
  for (const tag of tags) {
    const allowed = filters.reduce(
      (current, filter) => (filter.regex.test(tag) ? filter.include : current),
      false,
    );
    assert.equal(allowed, OPENZWORK_TAG_PATTERN.test(tag), tag);
  }
});

test("automatic release prepares with read-only permissions", () => {
  assert.deepEqual(release.permissions, { actions: "read", contents: "read" });
  assert.equal(release.jobs.prepare.permissions, undefined);
  assert.match(release.jobs.prepare.if, /head_repository.full_name == github.repository/);
  assert.match(release.jobs.prepare.if, /workflow_run.event == 'push'/);
  assert.equal(release.jobs.prepare.steps[0].with.ref, undefined);
  assert.equal(release.jobs.prepare.steps[0].with["persist-credentials"], false);
});

test("only a ready plan can publish; dry verification skips every mutation", () => {
  const job = release.jobs.publish;
  assert.equal(job.needs, "prepare");
  assert.equal(job.if, "needs.prepare.outputs.status == 'ready' && inputs.verify_only != true");
  assert.deepEqual(job.permissions, { actions: "read", contents: "write" });
  assert.deepEqual(job.concurrency, {
    group: "openzwork-release-publication",
    "cancel-in-progress": false,
  });
  assert.deepEqual(installers.jobs.publish.concurrency, job.concurrency);
  assert.equal(
    installers.concurrency["cancel-in-progress"],
    "${{ !inputs.publish_installer_run }}",
  );
  for (const publishing of [job, installers.jobs.publish]) {
    assert.ok(
      publishing.steps.some((step) => step.run === "node scripts/publish-github-release.mjs"),
    );
    assert.ok(
      !publishing.steps.some((step) =>
        /pnpm install|download-artifact/.test(step.run || step.uses || ""),
      ),
    );
  }
  const env = job.steps.at(-1).env;
  assert.equal(env.AUTO_CREATE_RELEASE, "true");
  for (const [key, output] of Object.entries({
    RELEASE_TAG: "tag",
    RELEASE_COMMIT: "commit",
    CORE_RUN: "core",
    EXTENDED_RUN: "extended",
    INSTALLERS_RUN: "installers",
  })) {
    assert.equal(env[key], `\u0024{{ needs.prepare.outputs.${output} }}`);
    assert.equal(release.jobs.prepare.outputs[output], `\u0024{{ steps.plan.outputs.${output} }}`);
  }
});

test("tag creation never supplies the zero before SHA as an explicit architecture baseline", () => {
  // 架构检查与其他平台无关的检查一起在 static checks 执行（docs/openzwork/ci/ci-job-orchestration.md）。
  const step = ci.jobs.static.steps.find((step) => step.name === "Architecture boundaries");
  assert.match(step.env.ARCHITECTURE_BASE, /github.ref_type == 'branch'/);
  assert.match(step.env.ARCHITECTURE_BASE, /github.event.before != '0{40}'/);
  assert.match(step.env.ARCHITECTURE_BASE, /github.event.pull_request.base.sha/);
});
