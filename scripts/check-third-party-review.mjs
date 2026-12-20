// OpenZWork(OZ-C010)：基础检查已经核过声明和输入的新鲜度，这里独立检查待核验事项的变化。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { OPENZWORK_TAG_PATTERN } from "./openzwork-version.mjs";
import { hashBytes, readWorkspaceProductionGraph } from "./third-party-npm.mjs";

const exec = promisify(execFile);
const sources = [
  "third-party/npm-overrides.json",
  "third-party/copied-components.json",
  "third-party/embedded-components.json",
  "third-party/native-search/sources.json",
];
const git = async (...args) => (await exec("git", args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
const trackedFiles = async (roots) =>
  (await git("--literal-pathspecs", "ls-files", "-z", "--", ...roots))
    .split("\0")
    .filter(Boolean)
    .sort();

async function comparisonBases(ref) {
  try {
    if (ref)
      return [(await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)).trim()];
    // 新 tag 的 before 为零。只看上一个版本或最后一次登记，都会漏掉期间已关闭又重新出现的事项。
    const tags = (await git("tag", "--list", "v*openzwork*"))
      .split("\n")
      .filter((tag) => OPENZWORK_TAG_PATTERN.test(tag));
    if (!tags.length) throw new Error("缺少正式标签");
    const tag = (
      await git(
        "describe",
        "--first-parent",
        "--tags",
        "--abbrev=0",
        ...tags.map((name) => `--match=${name}`),
        "HEAD^1",
      )
    ).trim();
    const base = (await git("rev-parse", `refs/tags/${tag}^{commit}`)).trim();
    const changes = await git("rev-list", "--first-parent", `${base}..HEAD`, "--", ...sources);
    return [base, ...changes.split("\n").filter(Boolean)];
  } catch {
    throw new Error(
      `无法读取第三方材料基线 ${ref || "上一正式标签"}，请确认提交存在且已检出完整历史`,
    );
  }
}

async function snapshot(ref) {
  const [npm, copied, embedded, native, inventory] = await Promise.all(
    [...sources, "third-party/inventory.json"].map(async (file) =>
      JSON.parse(ref ? await git("show", `${ref}:${file}`) : await readFile(file, "utf8")),
    ),
  );
  const pending = new Map();
  function add(id, kind, record, ...revision) {
    if (!id || pending.has(id)) throw new Error(`待核验材料标识为空或重复：${id}`);
    pending.set(id, { kind, record, revision });
  }
  for (const item of npm)
    if (item.acceptedMissingNotice || item.evidenceKind)
      add(item.package, "npm", item, item.repo, item.reviewEvidence?.sourceRevision);
  for (const item of copied) {
    if (!item.reviewRequired) continue;
    const component = inventory.copied.find((entry) => entry.id === item.id);
    if (!component?.files.length) throw new Error(`清单缺少复制文件：${item.id}`);
    const files = component.files
      .map(({ file, sha256 }) => [file, sha256])
      .sort(([a], [b]) => a.localeCompare(b, "en"));
    // 输入哈希只能覆盖已登记的文件，新加入复制目录的文件还没有对应哈希。
    if (
      !ref &&
      !isDeepStrictEqual(await trackedFiles(item.roots), files.map(([file]) => file).sort())
    )
      throw new Error(`${item.id} 复制文件与清单不一致，请运行 node scripts/licenses.mjs notices`);
    add(item.id, "copied", item, item.referenceRevision, item.importRevision, item.roots, files);
  }
  for (const item of embedded)
    if (item.reviewRequired) add(item.id, "embedded", item, item.parentPackage, item.revision);
  for (const item of native.components)
    if (!item.notices.length) add(`${item.id}@${item.version}`, "native", item);

  const ids = inventory.reviewRequired?.map((item) => item.id).sort();
  if (!isDeepStrictEqual(ids, [...pending.keys()].sort()))
    throw new Error(
      `材料登记与 ${ref ?? "工作区"} 的 reviewRequired 不一致，请运行 node scripts/licenses.mjs notices`,
    );
  const packages = new Map(
    inventory.packages.map((item) => [`${item.name}@${item.version}`, item]),
  );
  return { pending, npm, copied, embedded, native, packages };
}

async function hasSnapshot(item) {
  return item?.file && item.sha256 && hashBytes(await readFile(item.file)) === item.sha256;
}

async function compare(base, current, removed) {
  const problems = [];
  const closed = [];
  for (const [id, item] of current.pending) {
    const previous = base.pending.get(id);
    if (
      !previous ||
      previous.kind !== item.kind ||
      !isDeepStrictEqual(previous.revision, item.revision)
    )
      problems.push(`${id} 新增、重新出现或来源有变，需重新核验`);
  }

  async function resolved(id, { kind, record }) {
    if (kind === "npm") {
      if (await removed(id)) return true;
      const next = current.npm.find((item) => item.package === id);
      const authorization = next?.reviewEvidence?.authorizationUrl;
      return (
        next?.source &&
        (next.source !== record.source ||
          (authorization && authorization !== record.reviewEvidence?.authorizationUrl)) &&
        next.sha256 !== record.sha256 &&
        current.packages
          .get(id)
          ?.notices.some((n) => n.sha256 === next.sha256 && n.member === next.source) &&
        (await hasSnapshot(next))
      );
    }
    if (kind === "copied") {
      const next = current.copied.find((item) => item.id === id);
      if (!next) return (await trackedFiles(record.roots)).length === 0;
      return next.source && next.sha256 !== record.sha256 && (await hasSnapshot(next));
    }
    if (kind === "embedded") {
      const next = current.embedded.find((item) => item.id === id);
      if (!next) return removed(record.parentPackage);
      const evidence = (item) => [...(item?.buildEvidence ?? []), ...(item?.notices ?? [])];
      const previous = new Set(evidence(record).map((entry) => entry.sha256));
      for (const entry of evidence(next))
        if (!previous.has(entry.sha256) && (await hasSnapshot(entry))) return true;
      return false;
    }
    const next = current.native.components.find((item) => `${item.id}@${item.version}` === id);
    // 原生登记按工具归档的并集收集，未指明组件对应哪个归档。不能用其他归档换版证明该组件已退出。
    if (!next) {
      const kept = new Set(current.native.archives.map((archive) => archive.sha256));
      return (
        base.native.archives.length > 0 &&
        base.native.archives.every((archive) => !kept.has(archive.sha256))
      );
    }
    return next.notices.length && (await Promise.all(next.notices.map(hasSnapshot))).every(Boolean);
  }
  for (const [id, item] of base.pending) {
    if (current.pending.has(id)) continue;
    if (await resolved(id, item)) closed.push(id);
    else problems.push(`${id} 缺少新增原文、构建证据或移除依据，请保留待核验登记`);
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return closed;
}

async function main() {
  const [base, ...changes] = await comparisonBases(
    process.argv[2] || process.env.THIRD_PARTY_REVIEW_BASE,
  );
  const [previous, current] = await Promise.all([snapshot(base), snapshot()]);
  // 只有声称依赖已移除时才重查生产图。多个基线共用同一份工作区结果。
  let graph;
  async function removed(pkg) {
    if (current.packages.has(pkg)) return false;
    graph ??= await readWorkspaceProductionGraph(process.cwd());
    return !graph.required.has(pkg);
  }
  console.log(`第三方材料基线 ${base}`);
  const closed = await compare(previous, current, removed);
  for (const revision of changes) {
    console.log(`复核材料变更 ${revision}`);
    await compare(await snapshot(revision), current, removed);
  }
  console.log(`第三方材料待核验 ${previous.pending.size} → ${current.pending.size} 项`);
  for (const id of closed) console.log(`已减少 ${id}`);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
