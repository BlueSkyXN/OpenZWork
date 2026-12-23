import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import timers from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  compareOpenZWorkVersions,
  parseOpenZWorkTag,
  parseOpenZWorkVersion,
} from "./openzwork-version.mjs";
import { desktopProductIdentities } from "../packages/desktop/scripts/desktop-product-identity.mjs";
import { validatePackagedVersion } from "./verify-desktop-release-version.mjs";
import {
  cliReleaseAssets,
  cliRuntimeTargets,
  matchesReleaseWorkflow,
} from "./release-workflows.mjs";
import { FULL_SUITE_GROUPS, FULL_SUITE_SHARDS } from "./full-suite-plan.mjs";
import { validateSummary, validateTests } from "./test-report-validation.mjs";
export { validateSummary, validateTests } from "./test-report-validation.mjs";

const exec = promisify(execFile);
const platforms = ["macos-arm64", "windows-amd64", "linux-amd64"];
const groups = FULL_SUITE_GROUPS.map((group) => group.name);
const sha256Pattern = /^[a-f0-9]{64}$/;

export function validateRun(run, name, commit, tag) {
  assert.ok(matchesReleaseWorkflow(run, name, tag), `Unexpected workflow identity: ${run.name}`);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  if (commit) assert.equal(run.head_sha, commit);
}

// 仅限 .6 的人工发布。GitHub 已确认指定作业未取得 macOS 托管机，不能把执行失败视为容量问题。
export function verifyCapacityException(run, jobs, commit, tag) {
  assert.equal(tag, "v4.2.0+openzwork.6");
  assert.equal(commit, "d68e57a024b7e1f5775e93a68ef4f5696e098fd3");
  assert.equal(run.head_sha, commit);
  assert.ok(matchesReleaseWorkflow(run, "Extended checks (non-blocking)", tag, { tagOnly: true }));
  assert.equal(run.id, 51308108634);
  assert.equal(run.run_attempt, 9);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "failure");
  assert.equal(jobs.length, 14);
  const missing = jobs.find((j) => j.id === 158606506016);
  assert.equal(missing?.name, "checks / full suite shard (macos-arm64, ui-and-web)");
  assert.equal(missing.conclusion, "cancelled");
  assert.ok(!missing.runner_name);
  assert.equal(missing.steps.length, 0);
  const expected = new Map([
    ["checks / full suite (macos-arm64)", "failure"],
    ["checks / windows-repair", "skipped"],
    ["checks / Desktop Main baseline audit", "success"],
    ["checks / full suite (windows-amd64)", "success"],
    ["checks / full suite (linux-amd64)", "success"],
    ["checks / full suite shard (macos-arm64, services-and-supporting)", "success"],
  ]);
  for (const job of jobs) {
    if (job === missing) continue;
    assert.equal(job.conclusion, expected.get(job.name) ?? "success", job.name);
    expected.delete(job.name);
  }
  assert.equal(expected.size, 0);
  return {
    status: "not-run",
    platform: "macos-arm64",
    group: "ui-and-web",
    reason: "No hosted macOS runner acquired",
    jobId: missing.id,
    attempt: run.run_attempt,
    runConclusion: run.conclusion,
  };
}

export function validateMacShard(summary) {
  const names = FULL_SUITE_SHARDS["services-and-supporting"];
  assert.equal(summary.anyFailed, false);
  assert.deepEqual(summary.groups.map((entry) => entry.group).sort(), [...names].sort());
  for (const entry of summary.groups) {
    assert.equal(entry.status, "passed");
    assert.equal(entry.exit, 0);
    assert.equal(entry.vitestShard, undefined);
  }
  return names;
}

export function shouldMakeLatest(tag, latest) {
  const { version } = parseOpenZWorkTag(tag);
  if (!latest) return true;
  return compareOpenZWorkVersions(version, parseOpenZWorkTag(latest.tag_name).version) >= 0;
}

export async function ensureReleaseDraft(
  { repo, tag, version, notes, allowCreate, notesFile, hasCliArchives = false },
  gh,
) {
  const list = async () =>
    JSON.parse(await gh("api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`))
      .flat()
      .filter((release) => release.tag_name === tag);
  let releases = await list();
  assert.ok(releases.length <= 1, "Duplicate release tag");
  assert.ok(
    releases.length === 1 || allowCreate,
    "Create the reviewed draft release before publishing",
  );
  let body = notes?.trim() || releases[0]?.body?.trim();
  if (!body) {
    assert.ok(allowCreate, "Release notes are required");
    const generated = JSON.parse(
      await gh(
        "api",
        "--method",
        "POST",
        `repos/${repo}/releases/generate-notes`,
        "-f",
        `tag_name=${tag}`,
      ),
    );
    const appPath = `/Applications/${desktopProductIdentities.production.productName}.app`;
    const guidePath = "docs/openzwork/release/unsigned-macos-distribution.md";
    let guideRef = encodeURIComponent(tag);
    try {
      await gh("api", "--silent", `repos/${repo}/contents/${guidePath}?ref=${guideRef}`);
    } catch (error) {
      // 旧 tag 缺文档时指向默认分支；文档查询的其他故障不阻止草稿创建。
      guideRef = error?.stderr?.includes("HTTP 404") ? "HEAD" : null;
    }
    const guideLink = guideRef
      ? `，详见 [macOS 安装与局域网排查](https://github.com/${repo}/blob/${guideRef}/${guidePath})`
      : "";
    body = `${generated.body}\n\n安装包：macOS arm64、Windows x64、Linux x64。当前为未签名构建，macOS 未公证，应用采用手动安装更新。来源与文件摘要见 PROVENANCE.json 和 SHA256SUMS。\n\nmacOS 首次打开被拦截时，确认下载来源及校验和后，可执行 \`sudo xattr -rd com.apple.quarantine "${appPath}"\` 再打开。若 SSH 报 \`EHOSTUNREACH\`，先检查连通性和系统本地网络权限${guideLink}。\n`;
    if (hasCliArchives)
      body +=
        "\n使用终端交互界面时，下载对应平台（macOS arm64、Linux x64 或 Windows x64）的 `OpenZWork-CLI-*.tar.gz`。解压并安装 Node.js 24.14.0，在项目目录运行解压包里的 `openzwork`（Windows 使用 `openzwork.cmd`）。\n";
  }
  await writeFile(notesFile, body);
  if (releases.length === 0) {
    let createError;
    try {
      await gh(
        "release",
        "create",
        tag,
        "-R",
        repo,
        "--verify-tag",
        "--draft",
        "--title",
        `OpenZWork ${version}`,
        "--notes-file",
        notesFile,
      );
    } catch (error) {
      createError = error;
    }
    // 创建响应丢失时草稿可能已存在。列表查询失败或暂缺该 tag 时，只重试回读。
    let lastReadError;
    for (const delayMs of [0, 1000, 2000, 4000, 8000]) {
      if (delayMs > 0) await timers.setTimeout(delayMs);
      try {
        releases = await list();
      } catch (error) {
        lastReadError = error;
        continue;
      }
      lastReadError = undefined;
      if (releases.length > 0) break;
    }
    if (releases.length === 0) {
      if (createError) throw createError;
      throw new Error(
        `Could not confirm the release draft for ${tag} after creation. Rerun the Release workflow for this tag.`,
        lastReadError ? { cause: lastReadError } : undefined,
      );
    }
  }
  assert.equal(releases.length, 1, `Duplicate release tag: ${tag}`);
  return releases[0].id;
}

export function validateManifest(manifest, expected) {
  for (const key of [
    "sourceTag",
    "sourceCommit",
    "sourceTree",
    "workflowCommit",
    "version",
    "platform",
    "runUrl",
  ])
    assert.equal(manifest[key], expected[key], key);
  assert.equal(manifest.productName, "OpenZWork");
  assert.equal(manifest.environment, "production");
  assert.equal(manifest.codeSigning, "unsigned");
  const parsed = parseOpenZWorkVersion(expected.version);
  if (parsed.revision !== "0") {
    assert.equal(manifest.upstreamVersion, parsed.upstreamVersion);
    assert.equal(manifest.releaseRevision, parsed.revision);
    assert.equal(manifest.versionVerification?.platform, expected.platform);
    assert.equal(manifest.versionVerification?.productFlavor, "production");
    validatePackagedVersion(manifest.versionVerification, expected.version);
  }
  const formats = {
    "macos-arm64": ["mac", ["arm64"], ["dmg", "zip"]],
    "windows-amd64": ["win", ["x64"], ["exe"]],
    "linux-amd64": ["linux", ["x64", "amd64", "x86_64"], ["AppImage", "deb", "rpm", "pkg.tar.zst"]],
  };
  const [os, arches, extensions] = formats[expected.platform];
  assert.equal(manifest.assets.length, extensions.length);
  for (const extension of extensions) {
    const matches = manifest.assets.filter((asset) =>
      arches.some(
        (arch) => asset.name === `OpenZWork-${expected.version}-${os}-${arch}.${extension}`,
      ),
    );
    assert.equal(matches.length, 1, `Expected one ${extension} installer`);
  }
  for (const asset of manifest.assets) {
    assert.equal(basename(asset.name), asset.name);
    assert.ok(!asset.name.includes("\\"));
    assert.ok(Number.isSafeInteger(asset.size) && asset.size > 0);
    assert.match(asset.sha256, sha256Pattern);
  }
}

export function validateCliDistribution(manifest, report, expected) {
  for (const key of ["version", "platform", "sourceCommit", "sourceTree", "workflowCommit"])
    assert.equal(manifest[key], expected[key], `CLI distribution ${key}`);
  assert.equal(manifest.tarball, `zcode-${expected.version}.tar.gz`);
  assert.ok(Number.isSafeInteger(manifest.tarballSize) && manifest.tarballSize > 0);
  assert.match(manifest.tarballSha256, sha256Pattern);
  assert.equal(
    report.runtimeTarget,
    cliRuntimeTargets[expected.platform],
    "CLI runtime target mismatch",
  );
  assert.equal(report.ok, true, "CLI archive failed content verification");
  assert.equal(report.version, expected.version);
  assert.equal(report.expectedVersion, expected.version);
  assert.equal(report.tarballSha256, manifest.tarballSha256);
}

export function validateExistingAssets(remoteAssets, expected, requireAll = false) {
  const names = new Set();
  for (const asset of remoteAssets) {
    assert.ok(!names.has(asset.name), "Duplicate release asset");
    names.add(asset.name);
    assert.ok(expected.has(asset.name), `Unexpected release asset: ${asset.name}`);
    assert.equal(asset.state, "uploaded");
    assert.equal(asset.size, expected.get(asset.name).size);
    assert.equal(asset.digest, `sha256:${expected.get(asset.name).sha256}`);
  }
  if (requireAll) assert.equal(names.size, expected.size);
  return names;
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function streamCommand(command, args, file) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr = (stderr + data).slice(-16_384);
  });
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `${command} exited ${code}: ${stderr.replace(/(https?:\/\/[^\s?"]+)\?[^\s"]+/g, "$1?[redacted]")}`,
            ),
          ),
    );
  });
  try {
    await Promise.all([pipeline(child.stdout, createWriteStream(file)), exit]);
  } catch (error) {
    child.kill();
    await exit.catch(() => undefined);
    throw error;
  }
}

export async function publishRelease(env = process.env) {
  const repo = env.GH_REPO,
    tag = env.RELEASE_TAG,
    commit = env.RELEASE_COMMIT;
  assert.match(repo ?? "", /^[\w.-]+\/[\w.-]+$/);
  const releaseVersion = parseOpenZWorkTag(tag);
  assert.match(commit ?? "", /^[a-f0-9]{40}$/);
  for (const key of ["INSTALLERS_RUN", "CORE_RUN", "EXTENDED_RUN"])
    assert.match(env[key] ?? "", /^\d+$/);
  const allowCreate = env.AUTO_CREATE_RELEASE === "true";
  assert.ok(env.RELEASE_NOTES?.trim() || allowCreate, "Release notes are required");
  const { version, upstreamVersion, revision } = releaseVersion;
  const gh = async (...args) => (await exec("gh", args, { maxBuffer: 32 * 1024 * 1024 })).stdout;
  const api = async (path) => JSON.parse(await gh("api", `repos/${repo}/${path}`));
  const verifyTag = async () => {
    let object = (await api(`git/ref/tags/${tag}`)).object;
    if (object.type === "tag") object = (await api(`git/tags/${object.sha}`)).object;
    assert.equal(object.type, "commit");
    assert.equal(object.sha, commit);
  };
  await verifyTag();
  const tree = (await api(`git/commits/${commit}`)).tree.sha;
  const readSourceJson = async (path) =>
    JSON.parse(Buffer.from((await api(`contents/${path}?ref=${commit}`)).content, "base64"));
  const metadata = await readSourceJson("package.json");
  assert.equal(parseOpenZWorkVersion(metadata.version).version, version);
  const cliAssets = cliReleaseAssets(metadata);
  const policy = await readSourceJson("tests/ci/core-tests.json");
  const declared = policy.suites.flatMap((suite) => suite.files);
  const root = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), "openzwork-publish-"));
  const assetsDir = join(root, "assets");
  await mkdir(assetsDir);
  const jsonInZip = async (file, name) =>
    JSON.parse((await exec("unzip", ["-p", file, name], { maxBuffer: 64 * 1024 * 1024 })).stdout);
  const stageAsset = async (file, entry, { name, size, sha256 }) => {
    const target = join(assetsDir, name);
    await streamCommand("unzip", ["-p", file, entry], target);
    assert.equal((await stat(target)).size, size, `${name}: size`);
    assert.equal(await digest(target), sha256, `${name}: SHA256`);
  };
  const getArtifact = async (runId, name) => {
    const candidates = (await api(`actions/runs/${runId}/artifacts?per_page=100`)).artifacts.filter(
      (artifact) => artifact.name === name,
    );
    candidates.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const artifact = candidates[0];
    assert.ok(artifact && !artifact.expired && artifact.size_in_bytes > 0, name);
    assert.match(artifact.digest ?? "", /^sha256:[a-f0-9]{64}$/);
    const file = join(root, `${runId}-${name}.zip`);
    // 网络中断可以重传同一不可变 artifact；每次都核验完整归档，不能复用部分文件。
    for (let attempt = 0; ; attempt++) {
      try {
        await streamCommand(
          "gh",
          ["api", `repos/${repo}/actions/artifacts/${artifact.id}/zip`],
          file,
        );
        assert.equal((await stat(file)).size, artifact.size_in_bytes);
        assert.equal(`sha256:${await digest(file)}`, artifact.digest);
        break;
      } catch (error) {
        if (attempt >= 1) throw error;
      }
    }
    return { artifact, file };
  };
  const coreRun = await api(`actions/runs/${env.CORE_RUN}`);
  const extendedRun = await api(`actions/runs/${env.EXTENDED_RUN}`);
  const installerRun = await api(`actions/runs/${env.INSTALLERS_RUN}`);
  validateRun(coreRun, "CI", commit, tag);
  // 固定源码复验允许工作流来自更新提交；实际源码由三平台 source.json 逐份核对。
  let capacityException;
  if (extendedRun.conclusion === "failure" && !allowCreate) {
    assert.equal(repo, "BlueSkyXN/OpenZWork");
    assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
    assert.equal(env.CORE_RUN, "51308108700");
    assert.equal(env.INSTALLERS_RUN, "51308108567");
    assert.ok(env.RELEASE_NOTES.includes("macOS UI/Web"));
    const { jobs } = await api(`actions/runs/${extendedRun.id}/jobs?per_page=100`);
    capacityException = verifyCapacityException(extendedRun, jobs, commit, tag);
  } else {
    validateRun(extendedRun, "Extended checks (non-blocking)", undefined, tag);
  }
  validateRun(installerRun, "Installers", undefined, tag);
  assert.ok(["workflow_dispatch", "push"].includes(installerRun.event));
  if (installerRun.event === "push") {
    assert.equal(installerRun.head_sha, commit);
    assert.equal(installerRun.display_title, `Release ${tag} / Installers`);
  }
  const validation = [];
  const manifests = [],
    archives = [];
  for (const platform of platforms) {
    const core = await getArtifact(env.CORE_RUN, `core-tests-${platform}`);
    const report = await jsonInZip(core.file, "core-tests.json");
    const coreCounts = validateTests(report);
    assert.equal(report.testResults.length, declared.length);
    for (const file of declared)
      assert.equal(
        report.testResults.filter((result) =>
          result.name.replaceAll("\\", "/").endsWith(`/${file}`),
        ).length,
        1,
        file,
      );
    const partial = capacityException?.platform === platform;
    const extended = await getArtifact(
      env.EXTENDED_RUN,
      partial ? "extended-shard-macos-arm64-services-and-supporting" : `extended-tests-${platform}`,
    );
    const source = await jsonInZip(extended.file, "source.json");
    assert.equal(source.sourceCommit, commit);
    assert.equal(source.sourceTree, tree);
    assert.equal(source.workflowCommit, extendedRun.head_sha);
    assert.equal(source.testPool, platform === "windows-amd64" ? "forks" : "threads");
    const summary = await jsonInZip(extended.file, "summary.json");
    let verifiedGroups = groups;
    if (partial) {
      assert.equal(source.runId, env.EXTENDED_RUN);
      assert.equal(source.platform, platform);
      assert.equal(source.shard, "services-and-supporting");
      verifiedGroups = validateMacShard(summary);
    } else {
      validateSummary(summary);
    }
    const counts = {};
    for (const group of verifiedGroups)
      counts[group] = validateTests(await jsonInZip(extended.file, `${group}.json`));
    validation.push({ platform, core: coreCounts, extended: counts });
    const { artifact, file } = await getArtifact(
      env.INSTALLERS_RUN,
      `openzwork-installer-${platform}`,
    );
    const manifest = await jsonInZip(file, "RELEASE-MANIFEST.json");
    validateManifest(manifest, {
      sourceTag: tag,
      sourceCommit: commit,
      sourceTree: tree,
      workflowCommit: installerRun.head_sha,
      version,
      platform,
      runUrl: installerRun.html_url,
    });
    for (const asset of manifest.assets) await stageAsset(file, asset.name, asset);
    manifests.push(manifest);
    archives.push({ id: artifact.id, name: artifact.name, sha256: artifact.digest.slice(7) });
    console.log(
      `${platform}: ${verifiedGroups.length} extended groups, core, source and installers verified`,
    );
  }
  const cli = [];
  for (const { name, platform } of cliAssets) {
    const { artifact, file } = await getArtifact(env.INSTALLERS_RUN, `agent-node-dist-${platform}`);
    const manifest = await jsonInZip(file, "AGENT-DIST-MANIFEST.json");
    const report = await jsonInZip(file, "AGENT-DIST-REPORT.json");
    validateCliDistribution(manifest, report, {
      version,
      platform,
      sourceCommit: commit,
      sourceTree: tree,
      workflowCommit: installerRun.head_sha,
    });
    const asset = { name, size: manifest.tarballSize, sha256: manifest.tarballSha256 };
    await stageAsset(file, manifest.tarball, asset);
    cli.push({ platform, ...asset });
    archives.push({ id: artifact.id, name: artifact.name, sha256: artifact.digest.slice(7) });
    console.log(`${platform}: CLI archive verified`);
  }
  const provenance = {
    repository: repo,
    version,
    upstreamVersion,
    releaseRevision: revision,
    tag,
    sourceCommit: commit,
    sourceTree: tree,
    installerRun: installerRun.html_url,
    workflowCommit: installerRun.head_sha,
    archives,
    platforms: manifests,
    ...(cli.length > 0 ? { cli } : {}),
    validation: {
      coreRun: coreRun.html_url,
      extendedRun: extendedRun.html_url,
      ...(capacityException ? { capacityException } : {}),
      platforms: validation,
    },
  };
  await writeFile(join(assetsDir, "PROVENANCE.json"), JSON.stringify(provenance, null, 2) + "\n");
  const names = [
    ...manifests.flatMap((manifest) => manifest.assets.map((asset) => asset.name)),
    ...cli.map((asset) => asset.name),
    "PROVENANCE.json",
  ].sort();
  assert.equal(new Set(names).size, names.length);
  const expected = new Map();
  for (const name of names)
    expected.set(name, {
      size: (await stat(join(assetsDir, name))).size,
      sha256: await digest(join(assetsDir, name)),
    });
  await writeFile(
    join(assetsDir, "SHA256SUMS"),
    [...expected].map(([name, asset]) => `${asset.sha256}  ${name}\n`).join(""),
  );
  expected.set("SHA256SUMS", {
    size: (await stat(join(assetsDir, "SHA256SUMS"))).size,
    sha256: await digest(join(assetsDir, "SHA256SUMS")),
  });
  const notesFile = join(root, "notes.md");
  // 全部测试与文件校验通过后，自动模式才允许创建草稿。
  const releaseId = await ensureReleaseDraft(
    {
      repo,
      tag,
      version,
      notes: env.RELEASE_NOTES,
      allowCreate,
      notesFile,
      hasCliArchives: cli.length > 0,
    },
    gh,
  );
  const readRelease = async () => {
    const release = await api(`releases/${releaseId}`);
    assert.equal(release.tag_name, tag);
    assert.equal(release.prerelease, false);
    return release;
  };
  for (const [name] of expected) {
    const release = await readRelease();
    const existing = validateExistingAssets(release.assets, expected);
    if (existing.has(name)) continue;
    assert.equal(release.draft, true, "Published releases cannot gain missing assets");
    try {
      await gh("release", "upload", tag, join(assetsDir, name), "-R", repo);
    } catch (error) {
      // 上传响应丢失时先回读；已有正确附件可以继续，禁止 clobber 或删除旧附件。
      if (!validateExistingAssets((await readRelease()).assets, expected).has(name)) throw error;
    }
  }
  validateExistingAssets((await readRelease()).assets, expected, true);
  await verifyTag();
  let latest;
  try {
    latest = await api("releases/latest");
  } catch (error) {
    if (!error.stderr?.includes("HTTP 404")) throw error;
  }
  const makeLatest = shouldMakeLatest(tag, latest);
  if ((await readRelease()).draft)
    await gh(
      "release",
      "edit",
      tag,
      "-R",
      repo,
      "--verify-tag",
      "--draft=false",
      "--prerelease=false",
      `--latest=${makeLatest}`,
      "--notes-file",
      notesFile,
    );
  const published = await readRelease();
  assert.equal(published.draft, false);
  validateExistingAssets(published.assets, expected, true);
  if (makeLatest) assert.equal((await api("releases/latest")).id, releaseId);
  else assert.equal((await api("releases/latest")).id, latest.id);
  console.log(`Published ${published.html_url}: ${expected.size} verified assets`);
  return published.html_url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await publishRelease();
