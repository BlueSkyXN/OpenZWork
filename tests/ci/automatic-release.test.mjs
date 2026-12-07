import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";
import releaseConfig from "../../.release-it.mjs";
import { Eta } from "eta";

const load = async (file) =>
  parse(await readFile(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8"));
const [ci, extended, installers, release] = await Promise.all(
  ["ci.yml", "extended-checks.yml", "installers.yml", "release.yml"].map(load),
);

test("formal tags run all three existing gates and carry a common release identity", () => {
  for (const workflow of [ci, extended, installers]) {
    assert.deepEqual(workflow.on.push.tags, ["v*-openzwork", "v*openzwork.*"]);
    assert.equal(
      workflow["run-name"],
      "${{ github.ref_type == 'tag' && format('Release {0} / {1}', github.ref_name, github.workflow) || '' }}",
    );
  }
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
  const env = installers.jobs.installer.env;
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
    installers.jobs.installer.steps.find((step) => step.name === "Record build provenance").env
      .IS_RELEASE,
    "${{ (inputs.release_tag || github.ref_type == 'tag') && '1' || '0' }}",
  );
});

test("release listens for formal tag completions and supports manual recovery", () => {
  assert.deepEqual(Object.keys(release.on).sort(), ["workflow_dispatch", "workflow_run"]);
  assert.deepEqual(release.on.workflow_run, {
    workflows: ["CI", "Extended checks (non-blocking)", "Installers"],
    types: ["completed"],
    branches: ci.on.push.tags,
  });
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
  const step = ci.jobs.checks.steps.find((step) => step.name === "Architecture boundaries");
  assert.match(step.env.ARCHITECTURE_BASE, /github.ref_type == 'branch'/);
  assert.match(step.env.ARCHITECTURE_BASE, /github.event.before != '0{40}'/);
  assert.match(step.env.ARCHITECTURE_BASE, /github.event.pull_request.base.sha/);
});
