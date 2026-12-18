import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { planAutomaticRelease, selectReleaseRuns } from "../automatic-release.mjs";
import { ensureReleaseDraft, shouldMakeLatest } from "../publish-github-release.mjs";

const repo = "example/project";
const tag = "v3.16.3-openzwork";
const commit = "a".repeat(40);
const definitions = [
  ["core", "CI", "ci.yml", "release-ci.yml"],
  ["extended", "Extended checks (non-blocking)", "extended-checks.yml", "release-extended.yml"],
  ["installers", "Installers", "installers.yml", "release-installers.yml"],
];
const runs = ({ legacy = false } = {}) =>
  definitions.map(([key, name, file, tagFile], i) => ({
    id: 100 + i,
    key,
    name: legacy ? name : `Tag / ${name}`,
    path: `.github/workflows/${legacy ? file : tagFile}`,
    event: "push",
    head_branch: tag,
    display_title: `Release ${tag} / ${name}`,
    head_sha: commit,
    head_repository: { full_name: repo },
    status: "completed",
    conclusion: "success",
  }));

test("release selection requires all three exact tag runs regardless of completion order", () => {
  for (const order of [runs(), runs().reverse(), [runs()[1], runs()[0], runs()[2]]]) {
    assert.deepEqual(selectReleaseRuns(order, { repo, tag, commit }), {
      status: "ready",
      core: "100",
      extended: "101",
      installers: "102",
    });
  }
  assert.equal(selectReleaseRuns(runs().slice(0, 2), { repo, tag, commit }).status, "waiting");
});

test("GitHub 将 run name 返回为动态标题时仍按 workflow 路径识别同源门禁", async () => {
  const source = runs().map((run) => ({ ...run, name: run.display_title }));
  assert.equal(selectReleaseRuns(source, { repo, tag, commit }).status, "ready");
  const { input } = planner({ event: { workflow_run: source[2] }, listRuns: async () => source });
  assert.equal((await planAutomaticRelease(input)).status, "ready");
  for (const corrupt of [
    { path: ".github/workflows/unrelated.yml" },
    { name: "Release v9.0.0-openzwork / Installers" },
    { display_title: "Release v9.0.0-openzwork / Installers" },
  ]) {
    const invalid = source.map((run) => ({ ...run }));
    Object.assign(invalid[2], corrupt);
    assert.equal(selectReleaseRuns(invalid, { repo, tag, commit }).status, "waiting");
  }
});

test("branch Preview, PR, foreign repository, wrong source and wrong workflow cannot supply release gates", () => {
  for (const patch of [
    { display_title: "normal main push" },
    { event: "pull_request" },
    { head_repository: { full_name: "external/fork" } },
    { head_sha: "b".repeat(40) },
    { path: ".github/workflows/unrelated.yml" },
  ]) {
    const source = runs();
    Object.assign(source[2], patch);
    assert.equal(selectReleaseRuns(source, { repo, tag, commit }).status, "waiting");
  }
});

test("release-like titles and matching source cannot substitute a different or missing tag ref", () => {
  for (const head_branch of ["main", "v9.0.0-openzwork", undefined]) {
    const source = runs();
    source[2].head_branch = head_branch;
    // 标题和 SHA 相同仍不能把分支构建或缺少 ref 的记录当作正式 tag 门禁。
    assert.equal(selectReleaseRuns(source, { repo, tag, commit }).status, "waiting");
  }
});

test("a newer unrelated branch run does not supersede the real tag gate", () => {
  const source = [...runs(), { ...runs()[0], id: 200, head_branch: "main", conclusion: "failure" }];
  assert.deepEqual(selectReleaseRuns(source, { repo, tag, commit }), {
    status: "ready",
    core: "100",
    extended: "101",
    installers: "102",
  });
});

test("new failed, cancelled or unfinished runs supersede older success; rerunning the same run can unblock", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"]) {
    const source = [...runs(), { ...runs()[0], id: 200, conclusion }];
    assert.throws(() => selectReleaseRuns(source, { repo, tag, commit }), /200/);
    source[3].status = "in_progress";
    source[3].conclusion = null;
    assert.equal(selectReleaseRuns(source, { repo, tag, commit }).status, "waiting");
    Object.assign(source[3], { status: "completed", conclusion: "success" });
    assert.equal(selectReleaseRuns(source, { repo, tag, commit }).core, "200");
  }
});

function planner(overrides = {}) {
  const calls = [];
  const input = {
    repo,
    eventName: "workflow_run",
    event: { workflow_run: runs()[2] },
    api: async (path) => {
      calls.push(path);
      if (path === `git/ref/tags/${tag}`) return { object: { type: "commit", sha: commit } };
      if (path === `contents/package.json?ref=${commit}`)
        return { content: Buffer.from(JSON.stringify({ version: "3.16.3" })).toString("base64") };
      if (path === `releases/tags/${tag}`) return null;
      throw new Error(`Unexpected API: ${path}`);
    },
    listRuns: async () => runs(),
    ...overrides,
  };
  return { calls, input };
}

test("automatic coordinator ignores ordinary events before reading release state", async () => {
  for (const event of [
    { workflow_run: runs({ legacy: true })[2] },
    { workflow_run: { ...runs()[2], event: "pull_request" } },
    { workflow_run: { ...runs()[2], display_title: "main" } },
    { workflow_run: { ...runs()[2], head_repository: { full_name: "external/fork" } } },
    ...["main", "v9.0.0-openzwork", undefined].map((head_branch) => ({
      workflow_run: { ...runs()[2], head_branch },
    })),
  ]) {
    const { calls, input } = planner({ event });
    assert.equal((await planAutomaticRelease(input)).status, "ignored");
    assert.deepEqual(calls, []);
  }
});

test("手动恢复沿用旧版三次 tag 运行，自动事件只接收 tag 专用入口", async () => {
  const oldRuns = runs({ legacy: true });
  const { input } = planner({ listRuns: async () => oldRuns });
  assert.equal(
    (await planAutomaticRelease({ ...input, eventName: "workflow_dispatch", tag })).status,
    "ready",
  );
  assert.equal((await planAutomaticRelease(input)).status, "waiting");
});

test("coordinator verifies the current tag and package version; manual recovery uses the same gate", async () => {
  const { input } = planner();
  assert.equal((await planAutomaticRelease(input)).status, "ready");
  assert.equal(
    (await planAutomaticRelease({ ...input, eventName: "workflow_dispatch", tag })).status,
    "ready",
  );
  await assert.rejects(
    planAutomaticRelease({ ...input, eventName: "workflow_dispatch", tag: "main" }),
  );
  for (const corrupt of ["tag", "version"]) {
    await assert.rejects(
      planAutomaticRelease({
        ...input,
        api: async (path) => {
          const result = await input.api(path);
          if (corrupt === "tag" && path.startsWith("git/ref")) result.object.sha = "b".repeat(40);
          if (corrupt === "version" && path.startsWith("contents"))
            result.content = Buffer.from('{"version":"9.0.0"}').toString("base64");
          return result;
        },
      }),
    );
  }
});

test("annotated tags resolve to commits and completed releases replay without reading artifacts or runs", async () => {
  const { input } = planner();
  const result = await planAutomaticRelease({
    ...input,
    api: async (path) => {
      if (path === `git/ref/tags/${tag}`) return { object: { type: "tag", sha: "b".repeat(40) } };
      if (path === `git/tags/${"b".repeat(40)}`) return { object: { type: "commit", sha: commit } };
      if (path === `releases/tags/${tag}`)
        return {
          tag_name: tag,
          draft: false,
          prerelease: false,
          assets: Array.from({ length: 9 }, (_, i) => ({ name: `asset-${i}`, state: "uploaded" })),
        };
      return input.api(path);
    },
    listRuns: async () => {
      assert.fail("published release must not require expired artifacts");
    },
  });
  assert.equal(result.status, "published");
});

test("支持 CLI 发行的 tag 必须公开三个对应平台的压缩包", async () => {
  const { input } = planner();
  const assets = [
    ...Array.from({ length: 9 }, (_, i) => ({ name: `asset-${i}`, state: "uploaded" })),
    { name: "OpenZWork-CLI-3.16.3-macos-arm64.tar.gz", state: "uploaded" },
    { name: "OpenZWork-CLI-3.16.3-windows-amd64.tar.gz", state: "uploaded" },
    { name: "OpenZWork-CLI-3.16.3-linux-amd64.tar.gz", state: "uploaded" },
  ];
  const replay = (releasedAssets) =>
    planAutomaticRelease({
      ...input,
      api: async (path) => {
        if (path.startsWith("contents/"))
          return {
            content: Buffer.from(
              JSON.stringify({ version: "3.16.3", openzworkRelease: { cliArchives: true } }),
            ).toString("base64"),
          };
        if (path === `releases/tags/${tag}`)
          return { tag_name: tag, draft: false, prerelease: false, assets: releasedAssets };
        return input.api(path);
      },
      listRuns: async () => assert.fail("published release must not require build artifacts"),
    });
  assert.equal((await replay(assets)).status, "published");
  await assert.rejects(replay(assets.slice(0, -1)), /Published release/);
  await assert.rejects(
    replay([...assets.slice(0, -1), { name: "wrong-platform.tar.gz", state: "uploaded" }]),
    /OpenZWork-CLI-3\.16\.3-linux-amd64\.tar\.gz/,
  );
});

test("numeric semantic version comparison never makes a late older release Latest", () => {
  assert.equal(shouldMakeLatest(tag, null), true);
  assert.equal(shouldMakeLatest(tag, { tag_name: "v3.16.2-openzwork" }), true);
  assert.equal(shouldMakeLatest(tag, { tag_name: "v3.17.0-openzwork" }), false);
  assert.equal(shouldMakeLatest("v3.9.0-openzwork", { tag_name: "v3.10.0-openzwork" }), false);
  assert.equal(shouldMakeLatest(tag, { tag_name: tag }), true);
  assert.throws(() => shouldMakeLatest(tag, { tag_name: "unknown-release" }));
});

test("Latest 在官方基准与 OpenZWork 修订号之间正确前进且拒绝倒退", () => {
  const tags = [
    "v3.16.2-openzwork",
    "v3.16.2+openzwork.1",
    "v3.16.2+openzwork.999",
    "v3.16.3-openzwork",
    "v3.16.3+openzwork.1",
    "v3.16.3+openzwork.2",
    "v3.16.3+openzwork.10",
  ];
  for (let i = 0; i < tags.length; i++) {
    assert.equal(shouldMakeLatest(tags[i], { tag_name: tags[i] }), true);
    for (const later of tags.slice(i + 1)) {
      assert.equal(shouldMakeLatest(later, { tag_name: tags[i] }), true);
      assert.equal(shouldMakeLatest(tags[i], { tag_name: later }), false);
    }
  }
});

test("修订版协调器接受同源正式事件，版本后缀不一致时拒绝发布", async () => {
  const revisionTag = "v3.16.2+openzwork.1";
  const revisionRuns = runs().map((run) => ({
    ...run,
    head_branch: revisionTag,
    display_title: run.display_title.replace(tag, revisionTag),
  }));
  for (const sourceVersion of ["3.16.2+openzwork.1", "3.16.2", "3.16.2+openzwork.2"]) {
    const { input } = planner({
      event: { workflow_run: revisionRuns[2] },
      listRuns: async () => revisionRuns,
      api: async (path) => {
        if (path === `git/ref/tags/${revisionTag}`)
          return { object: { type: "commit", sha: commit } };
        if (path.startsWith("contents/package.json"))
          return {
            content: Buffer.from(JSON.stringify({ version: sourceVersion })).toString("base64"),
          };
        if (path === `releases/tags/${revisionTag}`) return null;
        throw new Error(`Unexpected API: ${path}`);
      },
    });
    if (sourceVersion === "3.16.2+openzwork.1") {
      assert.equal((await planAutomaticRelease(input)).status, "ready");
      assert.equal(
        (await planAutomaticRelease({ ...input, eventName: "workflow_dispatch", tag: revisionTag }))
          .status,
        "ready",
      );
    } else await assert.rejects(planAutomaticRelease(input));
  }
});

test("automatic drafts use generated notes and recover lost create responses; explicit notes and existing drafts are retained", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "openzwork-draft-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const releaseTag = "v3.18.2+openzwork.1";
  const guidePath = "docs/openzwork/release/unsigned-macos-distribution.md";
  const guideInfo = `repos/${repo}/contents/${guidePath}?ref=${encodeURIComponent(releaseTag)}`;
  const guide = await readFile(new URL(`../../${guidePath}`, import.meta.url), "utf8");
  const quarantine = 'sudo xattr -rd com.apple.quarantine "/Applications/OpenZWork.app"';
  assert.ok(guide.includes(quarantine));
  assert.ok(guide.includes('"/Applications/OpenZWork Preview.app"'));
  for (const mode of [
    "new",
    "response-lost",
    "old-tag",
    "guide-unavailable",
    "existing",
    "custom",
  ]) {
    let release =
      mode === "existing"
        ? { id: 1, tag_name: releaseTag, body: "Reviewed notes", draft: true }
        : null;
    const calls = [];
    const gh = async (...args) => {
      calls.push(args);
      if (args[0] === "api" && args.includes("--slurp"))
        return JSON.stringify([release ? [release] : []]);
      if (args[0] === "api" && args.includes("POST"))
        return JSON.stringify({ body: "Merged changes" });
      if (args[0] === "api" && args.includes(guideInfo)) {
        if (mode === "old-tag") throw Object.assign(new Error("Not Found"), { stderr: "HTTP 404" });
        if (mode === "guide-unavailable")
          throw Object.assign(new Error("Service Unavailable"), { stderr: "HTTP 503" });
        return "";
      }
      if (args.slice(0, 2).join(" ") === "release create") {
        assert.ok(args.includes("--draft") && args.includes("--verify-tag"));
        assert.equal(args[args.indexOf("--notes-file") + 1], notesFile);
        release = { id: 2, tag_name: releaseTag, draft: true };
        if (mode === "response-lost") throw new Error("response lost");
        return "";
      }
      assert.fail(`Unexpected command: ${args}`);
    };
    const notesFile = join(dir, `${mode}.md`);
    const id = await ensureReleaseDraft(
      {
        repo,
        tag: releaseTag,
        version: "3.18.2+openzwork.1",
        notes: mode === "custom" ? "Custom notes" : "",
        allowCreate: true,
        notesFile,
        hasCliArchives: mode === "new",
      },
      gh,
    );
    assert.equal(id, mode === "existing" ? 1 : 2);
    const notes = await readFile(notesFile, "utf8");
    assert.equal(notes.includes("openzwork.cmd"), mode === "new");
    assert.equal(notes.includes("zcode.cmd"), false);
    assert.equal(notes.includes("Node.js 24.14.0"), mode === "new");
    if (mode === "existing" || mode === "custom") {
      assert.equal(notes, mode === "existing" ? "Reviewed notes" : "Custom notes");
      assert.ok(!calls.some((args) => args.includes("POST") || args.includes(guideInfo)));
    } else {
      const guideRef = mode === "old-tag" ? "HEAD" : encodeURIComponent(releaseTag);
      assert.ok(notes.startsWith("Merged changes"));
      assert.ok(notes.includes(`\`${quarantine}\``));
      assert.ok(notes.includes("先检查连通性和系统本地网络权限"));
      if (mode === "guide-unavailable") {
        assert.ok(!notes.includes(guidePath));
        assert.ok(!notes.includes("详见"));
        assert.equal(
          calls.filter((args) => args.slice(0, 2).join(" ") === "release create").length,
          1,
        );
      } else {
        assert.ok(notes.includes(`](https://github.com/${repo}/blob/${guideRef}/${guidePath})`));
      }
      assert.doesNotMatch(
        notes,
        /\bZCode\.app\b|OpenZWork Preview\.app|xattr -cr|codesign --force/,
      );
    }
  }
  await assert.rejects(
    ensureReleaseDraft(
      {
        repo,
        tag,
        version: "3.16.3",
        notes: "Manual notes",
        allowCreate: false,
        notesFile: join(dir, "manual.md"),
      },
      async () => "[[]]",
    ),
  );
});

test("a failed initial release lookup stops before draft creation", async (t) => {
  const lookupError = new Error("initial lookup returned HTTP 503");
  const gh = t.mock.fn(async () => {
    throw lookupError;
  });
  await assert.rejects(
    ensureReleaseDraft({ repo, tag, allowCreate: true }, gh),
    (error) => error === lookupError,
  );
  assert.deepEqual(
    gh.mock.calls.map((call) => call.arguments[0]),
    ["api"],
  );
});

test("draft creation waits for a unique matching release without sending another create request", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "openzwork-draft-readback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const draft = { id: 42, tag_name: tag, draft: true };
  const otherRelease = { id: 41, tag_name: "v3.16.2-openzwork", draft: true };
  const createError = new Error("create response lost");
  const listError = new Error("release list returned HTTP 503");
  const finalListError = new Error("release list connection reset");
  const failedListings = [listError, listError, listError, listError, finalListError];
  const replayInstruction = /v3\.16\.3-openzwork.*rerun.*Release/i;
  const fullBackoff = [1000, 2000, 4000, 8000];
  const scenarios = [
    {
      name: "successful creation becomes visible later",
      listings: [[otherRelease], [otherRelease, draft]],
      waits: [1000],
    },
    {
      name: "lost create response becomes visible later",
      createError,
      listings: [[], [otherRelease], [draft]],
      waits: [1000, 2000],
    },
    {
      name: "successful creation recovers from a failed readback",
      listings: [listError, [draft]],
      waits: [1000],
    },
    {
      name: "lost create response recovers after a failed and an empty readback",
      createError,
      listings: [listError, [], [draft]],
      waits: [1000, 2000],
    },
    {
      name: "missing draft after successful creation gives a replay instruction",
      listings: [listError, [otherRelease]],
      waits: fullBackoff,
      failure: (error) => replayInstruction.test(error.message) && error.cause === undefined,
    },
    {
      name: "missing draft after a create error reports the original error",
      createError,
      listings: [],
      waits: fullBackoff,
      failure: (error) => error === createError,
    },
    {
      name: "failed readbacks preserve the original create error",
      createError,
      listings: failedListings,
      waits: fullBackoff,
      failure: (error) => error === createError,
    },
    {
      name: "failed readbacks after successful creation give the final error and replay instruction",
      listings: failedListings,
      waits: fullBackoff,
      failure: (error) => replayInstruction.test(error.message) && error.cause === finalListError,
    },
    {
      name: "duplicate tag matches stop recovery",
      listings: [listError, [draft, { ...draft, id: 43 }]],
      waits: [1000],
      failure: /Duplicate release tag/,
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const wait = t.mock.method(timers, "setTimeout", async () => {});
      let creates = 0;
      let readbacks = 0;
      const gh = async (...args) => {
        if (args[0] === "api" && args.includes("--slurp")) {
          const listing = creates ? (scenario.listings[readbacks++] ?? []) : [];
          if (listing instanceof Error) throw listing;
          return JSON.stringify([listing]);
        }
        assert.deepEqual(args.slice(0, 2), ["release", "create"]);
        creates++;
        if (scenario.createError) throw scenario.createError;
        return "";
      };
      const result = ensureReleaseDraft(
        {
          repo,
          tag,
          version: "3.16.3",
          notes: "Reviewed notes",
          allowCreate: true,
          notesFile: join(dir, "notes.md"),
        },
        gh,
      );
      if (scenario.failure) await assert.rejects(result, scenario.failure);
      else assert.equal(await result, draft.id);
      assert.equal(creates, 1);
      assert.equal(readbacks, scenario.waits.length + 1);
      assert.deepEqual(
        wait.mock.calls.map((call) => call.arguments[0]),
        scenario.waits,
      );
    });
  }
});
