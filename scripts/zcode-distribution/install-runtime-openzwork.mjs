// OpenZWork(OZ-C001)：此模块原样嵌入 install.sh，只依赖 Node.js、curl 和 tar。
import { execFile } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const rootConflict = "Choose a separate OpenZWork runtime directory with OPENZWORK_DIST_HOME.";
const binConflict =
  "Existing openzwork command belongs to another installation. Choose a different OPENZWORK_DIST_BIN_DIR.";

async function entry(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// 安装前目录可能还不存在。先解析已有祖先，防止经父目录链接写入原版运行时。
async function physical(path, links = 0) {
  // OZ-C001：已有路径按文件系统解析。先用 resolve 折叠链接目标中的 ..
  // 会跳过中途的目录链接，导致安装器误把原版目录当成独立目录。
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const info = await entry(path);
  if (info?.isSymbolicLink()) {
    if (links >= 40) throw new Error(rootConflict);
    const target = await readlink(path);
    const raw = isAbsolute(target) ? target : (await realpath(dirname(path))) + sep + target;
    return physical(raw, links + 1);
  }
  if (dirname(path) === path || basename(path) === "..") throw new Error(rootConflict);
  return join(await physical(dirname(path), links), basename(path));
}

async function checkDirectories(root, bin) {
  const home = process.env.HOME;
  const official = resolve(home, ".zcode");
  const original = await entry(official);
  if (original && !original.isDirectory() && !original.isSymbolicLink())
    throw new Error("Check the ZCode home directory before installing OpenZWork. " + rootConflict);
  const protectedPaths = [
    official,
    await physical(official),
    await physical(join(official, "runtime")),
  ];
  const inside = (path, base) => path === base || path.startsWith(base + "/");
  const forbidden = (path) =>
    protectedPaths.some(
      (base) =>
        inside(path, base) ||
        (process.platform === "darwin" && inside(path.toLowerCase(), base.toLowerCase())),
    );
  const actual = await physical(root);
  if (forbidden(root) || forbidden(actual)) throw new Error(rootConflict);
  const commands = await physical(bin);
  if (
    forbidden(bin) ||
    forbidden(commands) ||
    inside(commands, join(actual, "releases")) ||
    inside(bin, join(root, "current"))
  ) {
    throw new Error("Select a separate command directory with OPENZWORK_DIST_BIN_DIR.");
  }
  const releases = await entry(join(root, "releases"));
  if (releases && !releases.isDirectory()) throw new Error(rootConflict);
  return actual;
}

async function ownedRelease(path, version) {
  const file = join(path, "package.json");
  if (!(await entry(path))?.isDirectory() || !(await entry(file))?.isFile()) return false;
  try {
    const pkg = JSON.parse(await readFile(file, "utf8"));
    return (
      pkg?.name === "zcode-runtime" && pkg.productName === "OpenZWork" && pkg.version === version
    );
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "EACCES", "EPERM"].includes(error.code))
      return false;
    throw error;
  }
}

async function currentRelease(current, actual) {
  const link = await entry(current);
  if (!link) return;
  if (!link.isSymbolicLink()) throw new Error(rootConflict);
  const target = await readlink(current);
  const dir = resolve(actual, target);
  if (!(await entry(dir))?.isDirectory()) throw new Error(rootConflict);
  const resolved = await realpath(current);
  if (
    dirname(resolved) !== join(actual, "releases") ||
    resolved !== (await realpath(dir)) ||
    !(await ownedRelease(resolved, basename(resolved)))
  ) {
    throw new Error(rootConflict);
  }
  return target;
}

async function readCommand(file, candidates) {
  const stat = await entry(file);
  if (!stat) return;
  if (!stat.isFile() || !candidates.some((text) => stat.size === Buffer.byteLength(text)))
    return null;
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "EACCES" || error.code === "EPERM") return null;
    throw error;
  }
}

function commands(root, bin) {
  const header = "#!/usr/bin/env sh\n";
  const marker = "# Managed by OpenZWork\n";
  const quoted = "'" + root.replaceAll("'", "'\\''") + "'";
  const wrapper = header + marker + "exec node " + quoted + '/current/bin/zcode.mjs "$@"\n';
  const file = join(bin, "openzwork");
  const legacy = join(bin, "zcode");
  const original = 'exec node "' + root + '/current/bin/zcode.mjs" "$@"\n';
  const known = [header + marker + original];
  if (root === join(process.env.HOME, ".openzwork", "runtime")) known.push(header + original);
  return {
    file,
    async exists() {
      const value = await readCommand(file, [wrapper]);
      if (value === undefined) return false;
      if (value !== wrapper) throw new Error(binConflict);
      try {
        await access(file, constants.X_OK);
      } catch {
        throw new Error(
          "Restore execute permission on " +
            file +
            " or choose a different OPENZWORK_DIST_BIN_DIR.",
        );
      }
      return true;
    },
    async create() {
      await writeFile(file, wrapper, { flag: "wx", mode: 0o755 });
    },
    async undo() {
      if ((await readCommand(file, [wrapper])) === wrapper) await unlink(file);
    },
    async retireLegacy() {
      if (known.includes(await readCommand(legacy, known))) {
        await unlink(legacy);
        console.log("Migrated the OpenZWork launcher. Update your scripts to use openzwork.");
      }
    },
  };
}

async function probe(program, args, home) {
  // --version 只读清单。必须实际加载 Agent，并让帮助命令远离用户的工作区和配置。
  const { stdout } = await run(program, args, {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, LANG: "C" },
    timeout: 30000,
  });
  return stdout;
}

async function checkHelp(program, args, home, expected) {
  const stdout = await probe(program, args, home);
  if (!stdout.split(/\r?\n/).includes(expected))
    throw new Error("Unexpected help output. Check the OpenZWork release.");
}

async function unpack(base, temp, { version, tarball, sha256 }) {
  const archive = join(temp, "download.tar.gz");
  await run("curl", ["-fsSL", "-o", archive, "--", base + "/releases/" + version + "/" + tarball]);
  if (sha256 !== undefined) {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    if (digest.digest("hex") !== sha256) throw new Error("OpenZWork archive checksum mismatch.");
  }
  const unpacked = join(temp, "unpacked");
  await mkdir(unpacked);
  await run("tar", ["-xzf", archive, "-C", unpacked]);
  const stage = join(unpacked, "zcode");
  for (const name of [
    "bin/zcode.mjs",
    "agent/zcode.cjs",
    "server/entry-http.js",
    "web/index.html",
  ]) {
    const file = join(stage, name);
    if (!(await entry(dirname(file)))?.isDirectory() || !(await entry(file))?.isFile()) {
      throw new Error("OpenZWork launcher missing a required file: " + name);
    }
  }
  if (!(await ownedRelease(stage, version)))
    throw new Error("Expected an OpenZWork archive matching the release version.");
  const home = join(temp, "home");
  await mkdir(home);
  const launcher = join(stage, "bin/zcode.mjs");
  await checkHelp(process.execPath, [launcher, "--help"], home, "OpenZWork " + version);
  await checkHelp(
    process.execPath,
    [launcher, "--web", "--help"],
    home,
    "OpenZWork Web " + version,
  );
  // 帮助页不初始化插件。技能发现可以在不发模型请求的情况下覆盖真实启动路径。
  const { skills } = JSON.parse(
    await probe(process.execPath, [launcher, "--json", "skills", "list"], home),
  );
  if (
    !Array.isArray(skills) ||
    !skills.some((skill) => skill.name === "dynamic-workflows" && skill.source === "bundled")
  ) {
    throw new Error("OpenZWork cannot load its bundled skills. Check the release archive.");
  }
  return { stage, home };
}

export async function installRuntime(url, runtime, commandDir) {
  const root = resolve(runtime);
  const bin = resolve(commandDir);
  const actual = await checkDirectories(root, bin);
  const current = join(root, "current");
  const previous = await currentRelease(current, actual);
  const command = commands(root, bin);
  await command.exists();

  const base = url.replace(/\/+$/, "");
  const latest = JSON.parse((await run("curl", ["-fsSL", "--", base + "/latest.json"])).stdout);
  const { version, tarball } = latest;
  if (
    ![version, tarball].every(
      (value) => typeof value === "string" && /^[\w+-][\w.+-]*$/.test(value),
    )
  ) {
    throw new Error("Invalid OpenZWork release version or archive name.");
  }
  const releases = join(root, "releases");
  const target = join(releases, version);
  await mkdir(releases, { recursive: true });
  if ((await entry(target)) && !(await ownedRelease(target, version)))
    throw new Error(rootConflict);
  const temp = await mkdtemp(join(actual, ".install-"));
  const backup = join(temp, "previous");
  const lock = join(actual, ".openzwork-activating");
  let locked = false;
  let saved = false;
  let moved = false;
  let switched = false;
  let created = false;
  try {
    const { stage, home } = await unpack(base, temp, latest);
    // 下载期间其他安装可能已经完成。串行切换，重新检查双方归属，再动原版本。
    try {
      await mkdir(lock);
      locked = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(
        "Another installation is activating. Wait for it to finish or check " +
          lock +
          " before retrying.",
      );
    }
    if (
      (await checkDirectories(root, bin)) !== actual ||
      (await currentRelease(current, actual)) !== previous
    ) {
      throw new Error(rootConflict);
    }
    await mkdir(bin, { recursive: true });
    if (!(await command.exists())) {
      await command.create();
      created = true;
    }
    if (await entry(target)) {
      if (!(await ownedRelease(target, version))) throw new Error(rootConflict);
      await rename(target, backup);
      saved = true;
    }
    await rename(stage, target);
    moved = true;
    const link = join(temp, "next");
    await symlink(target, link);
    await rename(link, current);
    switched = true;
    await checkHelp(command.file, ["--help"], home, "OpenZWork " + version);
    await command.retireLegacy();
    saved = false;
  } catch (error) {
    // 同版本覆盖时，旧目录也必须能恢复。回滚本身失败则保留备份，不能让清理动作删掉它。
    if (switched && previous !== target) {
      if (previous === undefined) await unlink(current);
      else {
        const link = join(temp, "restore");
        await symlink(previous, link);
        await rename(link, current);
      }
    }
    if (moved) await rename(target, join(temp, "failed"));
    if (saved) {
      await rename(backup, target);
      saved = false;
    }
    if (created) await command.undo();
    throw error;
  } finally {
    if (locked) await rmdir(lock);
    if (!saved) await rm(temp, { recursive: true, force: true });
  }
  console.log("OpenZWork " + version + " installed.");
  console.log("Run: openzwork (TUI) or openzwork --web (Web)");
  if (!process.env.PATH.split(":").includes(bin)) console.log("Note: " + bin + " is not in PATH.");
}
