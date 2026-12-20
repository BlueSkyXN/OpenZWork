import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const run = promisify(execFile);
const script = fileURLToPath(
  new URL("../../scripts/check-third-party-review.mjs", import.meta.url),
);
const workflow = new URL("../../.github/workflows/ci.yml", import.meta.url);

test("静态作业在基础检查后用 PR 目标或 main 推送前提交检查材料回退", async () => {
  const { steps } = parse(await readFile(workflow, "utf8")).jobs.static;
  const basic = steps.findIndex((step) => step.run === "node scripts/licenses.mjs check");
  const guard = steps.find((step) => step.run === "node scripts/check-third-party-review.mjs");
  assert.ok(basic >= 0 && steps.indexOf(guard) > basic);
  assert.equal(guard.if, undefined);
  assert.equal(guard["continue-on-error"], undefined);
  assert.match(guard.env.THIRD_PARTY_REVIEW_BASE, /github.event.pull_request.base.sha/);
  assert.match(guard.env.THIRD_PARTY_REVIEW_BASE, /github.ref_type == 'branch'/);
  assert.match(guard.env.THIRD_PARTY_REVIEW_BASE, /github.event.before != '0{40}'/);
  assert.equal(
    steps.find((step) => step.uses?.startsWith("actions/checkout@")).with["fetch-depth"],
    0,
  );
});

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "openzwork-review-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || key === "THIRD_PARTY_REVIEW_BASE") delete env[key];
  }
  const git = async (...args) => (await run("git", args, { cwd, env })).stdout.trim();
  const check = async (base) =>
    (
      await run(process.execPath, [script], {
        cwd,
        env: { ...env, npm_config_offline: "true", THIRD_PARTY_REVIEW_BASE: base ?? "" },
      })
    ).stdout;
  const save = async (data) => {
    for (const [name, value] of Object.entries(data))
      await writeFile(join(cwd, "third-party", name + ".json"), JSON.stringify(value));
  };
  const commit = async () => {
    await git("add", ".");
    await git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  await git("init", "-q");
  await mkdir(join(cwd, "third-party/native-search"), { recursive: true });
  await mkdir(join(cwd, "skill"));
  await writeFile(join(cwd, "skill/readme"), "original");
  const data = {
    "npm-overrides": [
      {
        package: "example@1.0.0",
        source: "https://example.invalid/registry",
        evidenceKind: "standard",
        sha256: "terms",
      },
    ],
    "copied-components": [
      { id: "skill", referenceRevision: "a", roots: ["skill"], reviewRequired: "pending" },
    ],
    "embedded-components": [
      {
        id: "engine",
        parentPackage: "lib@1",
        revision: "abc",
        reviewRequired: "pending",
        notices: [],
      },
    ],
    "native-search/sources": {
      components: [{ id: "tool", version: "1", notices: [] }],
      archives: [{ sha256: "tool-build" }, { sha256: "other-build" }],
    },
    inventory: {
      reviewRequired: ["example@1.0.0", "skill", "engine", "tool@1"].map((id) => ({ id })),
      packages: [
        { name: "example", version: "1.0.0", notices: [{ sha256: "terms" }] },
        { name: "lib", version: "1", notices: [] },
      ],
      copied: [{ id: "skill", files: [{ file: "skill/readme", sha256: "original" }] }],
    },
  };
  await save(data);
  const base = await commit();
  await git("-c", "tag.gpgSign=false", "tag", "v1.0.0+openzwork.1");
  return { base, data, check, commit, save, cwd, git };
}

test("既有事项允许保留，补入原文后降低基线，重新出现时阻断", async (t) => {
  const { base, data, check, commit, save, cwd, git } = await fixture(t);
  assert.match(await check(base), /待核验 4 → 4 项/);
  const closed = structuredClone(data);
  const source = "https://example.invalid/commit/LICENSE";
  const file = "third-party/LICENSE.txt";
  const sha256 = createHash("sha256").update("upstream text").digest("hex");
  await writeFile(join(cwd, file), "upstream text");
  closed["npm-overrides"][0] = { package: "example@1.0.0", file, source, sha256 };
  closed.inventory.packages[0].notices = [{ member: source, sha256 }];
  closed.inventory.reviewRequired.shift();
  await save(closed);
  assert.match(await check(base), /example@1/);
  const onlyRehashed = structuredClone(closed);
  onlyRehashed["npm-overrides"][0].source = onlyRehashed.inventory.packages[0].notices[0].member =
    data["npm-overrides"][0].source;
  await save(onlyRehashed);
  await assert.rejects(check(base), /example@1/);
  await save(closed);
  await writeFile(join(cwd, file), "unrelated text");
  await assert.rejects(check(base), /example@1/);
  await writeFile(join(cwd, file), "upstream text");
  const reduced = await commit();
  await save(data);
  await assert.rejects(check(reduced), /example@1/);
  await commit();
  // 版本提交只改清单输入，tag 也须能看到之前的材料回退。
  await writeFile(join(cwd, "package.json"), "{}");
  await commit();
  await assert.rejects(check(), /example@1/);
  // 同一发版周期内的另一笔登记修改，也不能把中途回退的事项当成历史遗留。
  data["embedded-components"][0].reviewRequired = "more detail";
  await save(data);
  await commit();
  await git("-c", "tag.gpgSign=false", "tag", "v1.0.0+openzwork.2");
  await assert.rejects(check(), /example@1/);
  await assert.rejects(check("f".repeat(40)), /基线/);
});

test("同数量换项、版本变化和复制内容变化都要重新核验", async (t) => {
  const { base, data, check, save } = await fixture(t);
  for (const [expected, change] of [
    [
      /example@2/,
      (d) => {
        d["npm-overrides"][0].package = d.inventory.reviewRequired[0].id = "example@2.0.0";
      },
    ],
    [
      /engine/,
      (d) => {
        d["embedded-components"][0].parentPackage = "lib@2";
      },
    ],
    [
      /engine/,
      (d) => {
        d["embedded-components"][0].revision = "changed";
      },
    ],
    [
      /skill/,
      (d) => {
        d["copied-components"][0].referenceRevision = "changed";
      },
    ],
    [
      /skill/,
      (d) => {
        d.inventory.copied[0].files[0].sha256 = "changed";
      },
    ],
    [
      /tool@2/,
      (d) => {
        d["native-search/sources"].components[0].version = "2";
        d.inventory.reviewRequired[3].id = "tool@2";
      },
    ],
  ]) {
    const next = structuredClone(data);
    change(next);
    await save(next);
    await assert.rejects(check(base), expected);
  }
});

test("手改生成清单或仅删除登记中的待核验标记不能关闭事项", async (t) => {
  const { base, data, check, save } = await fixture(t);
  data.inventory.reviewRequired.shift();
  await save(data);
  await assert.rejects(check(base), /reviewRequired/);
  delete data["npm-overrides"][0].evidenceKind;
  await save(data);
  await assert.rejects(check(base), /example@1/);
});

test("复制目录新增文件，即使忘记更新清单也阻断", async (t) => {
  const { base, check, cwd, git } = await fixture(t);
  await writeFile(join(cwd, "skill/added"), "added");
  await git("add", "skill/added");
  await assert.rejects(check(base), /skill/);
});

test("复制源码和内嵌组件不能仅删标记，改无关归档也不能关闭原生事项", async (t) => {
  const { base, data, check, save } = await fixture(t);
  for (const category of ["copied-components", "embedded-components"]) {
    const next = structuredClone(data);
    const [record] = next[category];
    delete record.reviewRequired;
    next.inventory.reviewRequired = next.inventory.reviewRequired.filter(
      ({ id }) => id !== record.id,
    );
    await save(next);
    await assert.rejects(check(base), new RegExp(record.id));
  }
  data["native-search/sources"].components = [];
  data["native-search/sources"].archives[1].sha256 = "replacement";
  data.inventory.reviewRequired.pop();
  await save(data);
  await assert.rejects(check(base), /tool@1/);
});

test("从清单里删包仍须核对锁文件，只有真实退出生产图才放行", async (t) => {
  const { base, data, cwd, check, save } = await fixture(t);
  data.inventory.reviewRequired.shift();
  data.inventory.packages.shift();
  data["npm-overrides"] = [];
  await save(data);
  await mkdir(join(cwd, "node_modules/.pnpm"), { recursive: true });
  await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages: []\n");
  // 复用实际 pnpm lockfile-only 查询，只写最小工作区和安装快照，无需安装或联网。
  async function setDependency(present) {
    const deps = present ? { example: { specifier: "1.0.0", version: "1.0.0" } } : {};
    const manifest = {
      name: "review-fixture",
      version: "1.0.0",
      dependencies: present ? { example: "1.0.0" } : {},
    };
    const lock = JSON.stringify({
      lockfileVersion: "9.0",
      importers: { ".": { dependencies: deps } },
      packages: present ? { "example@1.0.0": { resolution: { integrity: "fixture" } } } : {},
      snapshots: present ? { "example@1.0.0": {} } : {},
    });
    await writeFile(join(cwd, "package.json"), JSON.stringify(manifest));
    await writeFile(join(cwd, "pnpm-lock.yaml"), lock);
    await writeFile(join(cwd, "node_modules/.pnpm/lock.yaml"), lock);
  }
  await setDependency(true);
  await assert.rejects(check(base), /example@1/);
  await setDependency(false);
  assert.match(await check(base), /已减少 example@1/);
});
