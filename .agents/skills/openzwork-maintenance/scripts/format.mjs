#!/usr/bin/env node
// OpenZWork 格式化入口：先按上游历史限制文件范围，再调用仓库已有的 oxfmt。
import { spawn } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { classify, gitText, globToRegExp, loadMaintenance, readTree } from "./scan.mjs";

const normalize = (path) => path.split(sep).join("/");
const matches = (path, selector) =>
  selector === "." ||
  path === selector ||
  path.startsWith(`${selector}/`) ||
  globToRegExp(selector).test(path);

/** 使用当前工作区文件；来源保护取自已合入的上游历史，包含未提交的新文件和已暂存的移动。 */
export async function selectFormatFiles(repo, selectors = []) {
  const base = loadMaintenance(repo).ledger?.upstream?.commit;
  if (!base) throw new Error("台账缺少 upstream.commit，无法确定格式化范围");
  const context = classify(repo, base);
  const upstream = new Set(context.baseTree.keys());
  for (const { commit } of context.history.slice(1))
    for (const path of readTree(repo, commit).keys()) upstream.add(path);
  const own = (path) => {
    const category = context.result.get(path)?.category;
    return category === "openzwork" || (category === undefined && !upstream.has(path));
  };
  const moved = new Set();
  const renames = gitText(repo, [
    "diff",
    "--name-status",
    "--find-renames",
    "--diff-filter=R",
    "-z",
    "HEAD",
    "--",
  ])
    .split("\0")
    .filter(Boolean);
  for (let i = 0; i < renames.length; i += 3) if (!own(renames[i + 1])) moved.add(renames[i + 2]);

  const filters = selectors.map((selector) => {
    const exclude = selector.startsWith("!");
    const value = exclude ? selector.slice(1) : selector;
    if (!value) throw new Error("格式化路径不能为空");
    const path = normalize(relative(repo, resolve(repo, value))) || ".";
    if (isAbsolute(path) || path === ".." || path.startsWith("../"))
      throw new Error(`路径在仓库外：${selector}`);
    if (
      !exclude &&
      (upstream.has(path) || moved.has(path) || (context.result.has(path) && !own(path)))
    )
      throw new Error(`上游文件不参与格式化：${path}；只修改行为必需的行`);
    return { exclude, path };
  });
  const includes = filters.filter(({ exclude }) => !exclude);
  const excludes = filters.filter(({ exclude }) => exclude);
  const candidates = [
    ...new Set(
      gitText(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .split("\0")
        .filter(Boolean),
    ),
  ]
    .filter((path) => own(path) && !moved.has(path))
    .filter((path) => !includes.length || includes.some((filter) => matches(path, filter.path)))
    .filter((path) => !excludes.some((filter) => matches(path, filter.path)))
    .sort();
  const files = [];
  for (const path of candidates) {
    try {
      // 只传普通文件；目录或符号链接不能把格式化范围扩展到候选清单之外。
      if ((await lstat(join(repo, path))).isFile()) files.push(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files;
}

/**
 * 子目录带自己的 .oxfmtrc.json 时（上游的 apps/zcode-cli 自带更高版本的 oxfmt），根仓的
 * .prettierignore 会让根目录的 oxfmt 跳过整个子目录，检查照常返回 0。这类文件按最近的配置目录分组，
 * 交给该目录自己的 oxfmt 与配置。返回 [配置目录（相对仓库，根为 "."）, 相对该目录的文件][]。
 */
export async function groupByFormatRoot(repo, files) {
  const configured = new Map();
  const hasConfig = async (dir) => {
    if (!configured.has(dir))
      configured.set(
        dir,
        access(join(repo, dir, ".oxfmtrc.json")).then(
          () => true,
          () => false,
        ),
      );
    return configured.get(dir);
  };
  const groups = new Map();
  for (const file of files) {
    let root = ".";
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir))
      if (await hasConfig(dir)) {
        root = dir;
        break;
      }
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(root === "." ? file : file.slice(root.length + 1));
  }
  return [...groups];
}

/** 优先用配置目录自己安装的 oxfmt；目录没有单独安装时用仓库根的版本。 */
function resolveOxfmt(root) {
  for (const base of [join(root, "package.json"), import.meta.url]) {
    try {
      return join(dirname(createRequire(base).resolve("oxfmt/package.json")), "bin/oxfmt");
    } catch {
      // 继续尝试下一个位置。
    }
  }
  throw new Error("找不到 oxfmt；先执行 pnpm install");
}

async function runOxfmt(repo, files, mode) {
  const bin = resolveOxfmt(repo);
  // Windows checkout 会把已合格式的 LF 文件变成 CRLF；检查 Git 内容的排版，不能因此误报。
  // 临时副本保留相同路径与忽略配置，不改写用户的工作区。
  if (
    mode !== "write" &&
    gitText(repo, ["config", "--get", "core.autocrlf"], { allowFail: true }).trim() === "true"
  ) {
    const copy = await mkdtemp(join(tmpdir(), "openzwork-format-check-"));
    try {
      const ignores = new Set([".oxfmtrc.json", ".gitignore", ".prettierignore"]);
      for (const file of files) {
        for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) {
          ignores.add(join(dir, ".gitignore"));
          ignores.add(join(dir, ".prettierignore"));
        }
        const buffer = await readFile(join(repo, file));
        await mkdir(dirname(join(copy, file)), { recursive: true });
        await writeFile(
          join(copy, file),
          buffer.includes(0) ? buffer : buffer.toString("utf8").replace(/\r\n/g, "\n"),
        );
      }
      for (const path of ignores) {
        try {
          const buffer = await readFile(join(repo, path));
          await mkdir(dirname(join(copy, path)), { recursive: true });
          await writeFile(join(copy, path), buffer);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      return await runOxfmtBatches(copy, files, mode, bin);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  }
  return runOxfmtBatches(repo, files, mode, bin);
}

async function runOxfmtBatches(repo, files, mode, bin) {
  // Windows 的命令行有长度限制；每批仍只包含明确选中的文件。
  const batches = [[]];
  let length = 0;
  for (const file of files) {
    if (length + file.length > 16000) {
      batches.push([]);
      length = 0;
    }
    batches.at(-1).push(`./${file}`);
    length += file.length + 4;
  }
  let code = 0;
  for (const paths of batches) {
    const status = await new Promise((done, reject) => {
      const child = spawn(
        process.execPath,
        [bin, `--${mode}`, "--no-error-on-unmatched-pattern", ...paths],
        { cwd: repo, stdio: "inherit" },
      );
      child.once("error", reject);
      child.once("close", (status, signal) =>
        status === null ? reject(new Error(`oxfmt 被信号 ${signal} 中断`)) : done(status),
      );
    });
    code = Math.max(code, status);
  }
  return code;
}

export async function formatOwnFiles(
  repo,
  { selectors = [], mode = "write", formatter = runOxfmt } = {},
) {
  const files = await selectFormatFiles(repo, selectors);
  // oxfmt 没有路径参数时会遍历当前目录；只为有文件的分组启动，空清单不调用。
  let code = 0;
  for (const [root, group] of await groupByFormatRoot(repo, files))
    code = Math.max(code, await formatter(root === "." ? repo : join(repo, root), group, mode));
  return { files, code };
}

const HELP = `用法：pnpm fmt [--check | --list-different] [--list] [文件、目录或 glob…]
默认格式化 OpenZWork 自有文件；pnpm fmt:check 检查同一范围。
--list 只列出候选文件，不写入。glob 支持 *、**、?，可以用 ! 前缀排除。
上游原文、改名、修改、保留和移动文件不参与；沿用 oxfmt 的类型支持与忽略配置。
带自己 .oxfmtrc.json 的子目录（如 apps/zcode-cli）用该目录的 oxfmt 与配置处理。`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return console.log(HELP);
  const modes = args.filter((arg) => ["--check", "--write", "--list-different"].includes(arg));
  if (new Set(modes).size > 1) throw new Error("--check、--write、--list-different 只能选择一种");
  const selectors = args.filter((arg) => ![...modes, "--list", "--"].includes(arg));
  for (const arg of selectors)
    if (arg.startsWith("-")) throw new Error(`未知选项：${arg}；使用 --help 查看用法`);
  const repo = gitText(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  if (args.includes("--list")) {
    for (const file of await selectFormatFiles(repo, selectors)) console.log(file);
    return;
  }
  const { files, code } = await formatOwnFiles(repo, {
    selectors,
    mode: modes[0]?.slice(2) ?? "write",
  });
  if (!files.length) console.log("没有匹配的 OpenZWork 自有文件");
  process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
