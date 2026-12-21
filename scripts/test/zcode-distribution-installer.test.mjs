import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
  lstat,
  readlink,
  realpath,
  chmod,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installScriptSource } from "../zcode-distribution/installer.mjs";

const run = promisify(execFile);
const options = { skip: process.platform === "win32" };
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "openzwork-installer-")));
  const home = join(root, "home");
  const bin = join(home, ".local/bin");
  const runtime = join(home, ".openzwork/runtime");
  await mkdir(bin, { recursive: true });
  const script = join(root, "install.sh");
  const distribution = join(root, "distribution");
  await writeFile(script, installScriptSource(pathToFileURL(distribution).href));
  return {
    root,
    home,
    bin,
    runtime,
    script,
    distribution,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ZCODE_DIST_HOME: runtime,
      ZCODE_DIST_BIN_DIR: bin,
      ZCODE_DIST_BASE_URL: pathToFileURL(distribution).href,
    },
  };
}

test("installer preserves unknown files and symlinks before downloading", options, async () => {
  const f = await fixture();
  try {
    const entry = join(f.bin, "openzwork");
    await writeFile(entry, "upstream sentinel");
    await assert.rejects(run("/bin/sh", [f.script], { env: f.env }), (error) => {
      assert.match(error.stderr, /belongs to another installation/);
      return true;
    });
    assert.equal(await readFile(entry, "utf8"), "upstream sentinel");
    await assert.rejects(lstat(f.runtime), { code: "ENOENT" });
    await rm(entry);
    const external = join(f.root, "external");
    await writeFile(external, "other command");
    await symlink(external, entry);
    await assert.rejects(run("/bin/sh", [f.script], { env: f.env }));
    assert.equal((await lstat(entry)).isSymbolicLink(), true);
    assert.equal(await readFile(external, "utf8"), "other command");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

const fixtureVersion = "0.0.0-fixture";
async function stageDistribution(
  f,
  { version = fixtureVersion, productName = "OpenZWork", fail = "" } = {},
) {
  const stage = join(f.root, "stage");
  const pkg = join(stage, "zcode");
  for (const folder of ["bin", "agent", "server", "web"])
    await mkdir(join(pkg, folder), { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({ name: "zcode-runtime", productName, version }),
  );
  await writeFile(join(pkg, "server/entry-http.js"), "// fixture");
  await writeFile(join(pkg, "web/index.html"), "<title>OpenZWork</title>");
  await writeFile(
    join(pkg, "agent/zcode.cjs"),
    fail === "agent" ? "process.exit(42);" : "// fixture",
  );
  await writeFile(
    join(pkg, "bin/zcode.mjs"),
    `
    const args = process.argv.slice(2);
    if (args.join(" ") === "--json skills list") {
      if (${fail === "bootstrap"}) throw new Error("Plugin seed sources changed");
      console.log(JSON.stringify({ skills: ${fail === "empty"} ? [] : [{ name: "dynamic-workflows", source: "bundled" }] }));
    } else if (args.includes("--help")) {
      if (!args.includes("--web")) await import("../agent/zcode.cjs");
      if (${fail === "web"} && args.includes("--web")) process.exit(43);
      if (${fail === "activation"} && import.meta.url.includes("/releases/")) process.exit(44);
      console.log(args.includes("--web") ? "OpenZWork Web ${version}" : "OpenZWork ${version}");
    } else console.log("fixture " + args.join(" "));
  `,
  );
  const releases = join(f.distribution, "releases", version);
  await mkdir(releases, { recursive: true });
  await run("tar", ["-czf", join(releases, "runtime.tar.gz"), "-C", stage, "zcode"]);
  await writeFile(
    join(f.distribution, "latest.json"),
    JSON.stringify({ version, tarball: "runtime.tar.gz" }),
  );
}

const install = (f) => run("/bin/sh", [f.script], { env: f.env, cwd: f.home });
const oldWrapper = (f, marked) =>
  "#!/usr/bin/env sh\n" +
  (marked ? "# Managed by OpenZWork\n" : "") +
  'exec node "' +
  f.runtime +
  '/current/bin/zcode.mjs" "$@"\n';

test("OZ-C001 · 干净安装只提供 openzwork，后装的 zcode 和再次安装互不覆盖", options, async () => {
  const f = await fixture();
  try {
    await stageDistribution(f);
    const other = join(f.bin, "zcode");
    const entry = join(f.bin, "openzwork");
    const first = await install(f);
    assert.match(first.stdout, /openzwork --web/);
    await assert.rejects(lstat(other), { code: "ENOENT" });
    await writeFile(other, "#!/bin/sh\necho other\n", { mode: 0o755 });
    await install(f);
    const env = { ...f.env, PATH: f.bin + ":" + f.env.PATH };
    assert.equal((await run("zcode", [], { env })).stdout.trim(), "other");
    assert.equal(
      (await run("openzwork", ["--cwd", "a b", "--version"], { env })).stdout.trim(),
      "fixture --cwd a b --version",
    );
    assert.match(await readFile(entry, "utf8"), /Managed by OpenZWork/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test(
  "OZ-C001 · 已有 zcode 文件、符号链接、其他安装根及自定义脚本均不影响新入口",
  options,
  async () => {
    const f = await fixture();
    try {
      await stageDistribution(f);
      const other = join(f.bin, "zcode");
      for (const value of [
        "upstream sentinel",
        oldWrapper({ ...f, runtime: join(f.home, ".zcode/runtime") }, true),
        oldWrapper(f, true) + "# custom\n",
      ]) {
        await writeFile(other, value);
        await install(f);
        assert.equal(await readFile(other, "utf8"), value);
      }
      await rm(other);
      await symlink(join(f.bin, "missing"), other);
      await install(f);
      assert.ok((await lstat(other)).isSymbolicLink());
      await rm(other);
      await mkdir(other);
      await install(f);
      assert.ok((await lstat(other)).isDirectory());
      assert.equal(
        (await run(join(f.bin, "openzwork"), ["--help"], { env: f.env })).stdout.trim(),
        "OpenZWork " + fixtureVersion,
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test("OZ-C001 · 不完整的发行包不能释放旧入口", options, async () => {
  const f = await fixture();
  try {
    await stageDistribution(f);
    const old = join(f.bin, "zcode");
    await writeFile(old, oldWrapper(f, true));
    await rm(join(f.root, "stage/zcode/bin/zcode.mjs"));
    await run("tar", [
      "-czf",
      join(f.distribution, "releases/0.0.0-fixture/runtime.tar.gz"),
      "-C",
      join(f.root, "stage"),
      "zcode",
    ]);
    await assert.rejects(install(f), /launcher missing/);
    assert.equal(await readFile(old, "utf8"), oldWrapper(f, true));
    await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

for (const marked of [true, false]) {
  test("OZ-C001 · 升级只释放本安装根的旧入口，失败时保留，旧标记=" + marked, options, async () => {
    const f = await fixture();
    try {
      const old = join(f.bin, "zcode");
      await writeFile(old, oldWrapper(f, marked));
      await assert.rejects(install(f));
      assert.equal(await readFile(old, "utf8"), oldWrapper(f, marked));
      await stageDistribution(f);
      await install(f);
      await assert.rejects(lstat(old), { code: "ENOENT" });
      const entry = join(f.bin, "openzwork");
      assert.equal(
        (await run(entry, ["--version"], { env: f.env })).stdout.trim(),
        "fixture --version",
      );
      await install(f);
      await assert.rejects(lstat(old), { code: "ENOENT" });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("OZ-C001 · 自定义安装根的无标记旧脚本不能确认归属", options, async () => {
  const f = await fixture();
  try {
    f.runtime = join(f.home, "custom runtime's $trial");
    f.env.ZCODE_DIST_HOME = f.runtime;
    const old = join(f.bin, "zcode");
    await writeFile(old, oldWrapper(f, false));
    await stageDistribution(f);
    await install(f);
    assert.equal(await readFile(old, "utf8"), oldWrapper(f, false));
    assert.equal(
      (await run(join(f.bin, "openzwork"), ["--version"], { env: f.env })).stdout.trim(),
      "fixture --version",
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

async function previousRelease(f, root = f.runtime, productName = "OpenZWork", version = "prior") {
  const dir = join(root, "releases", version);
  await mkdir(join(dir, "bin"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "zcode-runtime", productName, version }),
  );
  await writeFile(join(dir, "bin/zcode.mjs"), 'console.log("previous");');
  await symlink(dir, join(root, "current"));
  return dir;
}

test("OZ-C001 · 旧环境、符号链接和自定义目录不能接管原版运行时", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f);
  const peer = join(f.home, ".zcode/runtime");
  const old = await previousRelease(f, peer, "ZCode");
  const other = join(f.bin, "zcode");
  await writeFile(other, oldWrapper({ runtime: peer }, false), { mode: 0o755 });
  await symlink(join(f.home, ".zcode"), join(f.home, ".openzwork"));
  for (const root of [peer, f.runtime, join(f.home, ".openzwork/new/runtime")]) {
    f.env.ZCODE_DIST_HOME = root;
    await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
    assert.equal(await readlink(join(peer, "current")), old);
    assert.equal((await run(other, ["--help"], { env: f.env })).stdout.trim(), "previous");
    await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
  }
  await assert.rejects(lstat(join(f.home, ".zcode/new")), { code: "ENOENT" });
  const foreign = join(f.home, "another runtime");
  const original = await previousRelease(f, foreign, "ZCode");
  f.env.ZCODE_DIST_HOME = foreign;
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  assert.equal(await readlink(join(foreign, "current")), original);
});

test("OZ-C001 · 拒绝非本产品的版本目录、外部链接及落在原版目录的命令", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f);
  const other = await previousRelease(f, join(f.home, "foreign"), "ZCode", fixtureVersion);
  await mkdir(f.runtime, { recursive: true });
  const releases = join(f.runtime, "releases");
  await symlink(join(other, ".."), releases);
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  await rm(releases);
  await symlink(other, join(f.runtime, "current"));
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  await rm(join(f.runtime, "current"));
  await mkdir(join(releases, fixtureVersion), { recursive: true });
  await writeFile(join(releases, fixtureVersion, "keep"), "other");
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  assert.equal(await readFile(join(releases, fixtureVersion, "keep"), "utf8"), "other");
  assert.equal(JSON.parse(await readFile(join(other, "package.json"))).productName, "ZCode");
  f.env.OPENZWORK_DIST_BIN_DIR = ".zcode/bin";
  await assert.rejects(install(f), /OPENZWORK_DIST_BIN_DIR/);
  await assert.rejects(lstat(join(f.home, ".zcode")), { code: "ENOENT" });
});

test("OZ-C001 · 专用选项优先于旧变量，两个相对路径在换目录后仍可用", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f);
  f.env.ZCODE_DIST_HOME = join(f.home, ".zcode/runtime");
  f.env.OPENZWORK_DIST_HOME = "my runtime's $trial";
  f.env.OPENZWORK_DIST_BIN_DIR = "local bin";
  await install(f);
  const entry = join(f.home, "local bin/openzwork");
  const result = await run(entry, ["--help"], { env: f.env, cwd: f.root });
  assert.equal(result.stdout.trim(), "OpenZWork " + fixtureVersion);
  await assert.rejects(lstat(join(f.home, ".zcode")), { code: "ENOENT" });
  await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
});

for (const fail of ["agent", "web", "product", "activation", "bootstrap", "empty"]) {
  test("OZ-C001 · 同版本重装验证失败后旧入口和运行时仍可用 · " + fail, options, async (t) => {
    const f = await fixture();
    t.after(() => rm(f.root, { recursive: true, force: true }));
    const prior = await previousRelease(f, f.runtime, "OpenZWork", fixtureVersion);
    const legacy = join(f.bin, "zcode");
    await writeFile(legacy, oldWrapper(f, true), { mode: 0o755 });
    await stageDistribution(f, { fail, productName: fail === "product" ? "ZCode" : "OpenZWork" });
    await assert.rejects(install(f), /OpenZWork/);
    assert.equal(await readlink(join(f.runtime, "current")), prior);
    assert.equal((await run(legacy, ["--help"], { env: f.env })).stdout.trim(), "previous");
    await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
  });
}

test("OZ-C001 · 已有入口不可执行时，升级保留可用版本和旧命令", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f);
  await install(f);
  const prior = await readlink(join(f.runtime, "current"));
  await chmod(join(f.bin, "openzwork"), 0o644);
  await writeFile(join(f.bin, "zcode"), oldWrapper(f, true), { mode: 0o755 });
  await stageDistribution(f, { version: "2.0.0" });
  await assert.rejects(install(f), /execute permission/);
  assert.equal(await readlink(join(f.runtime, "current")), prior);
  assert.equal(
    (await run(join(f.bin, "zcode"), ["--help"], { env: f.env })).stdout.trim(),
    "OpenZWork " + fixtureVersion,
  );
});

test("OZ-C001 · 首装和跨版本激活失败时回到安装前的入口", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f, { fail: "activation" });
  await assert.rejects(install(f), /OpenZWork/);
  await assert.rejects(lstat(join(f.runtime, "current")), { code: "ENOENT" });
  await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
  await stageDistribution(f);
  await install(f);
  const previous = await readlink(join(f.runtime, "current"));
  const prior = await readFile(join(f.bin, "openzwork"), "utf8");
  await stageDistribution(f, { version: "2.0.0", fail: "activation" });
  await assert.rejects(install(f), /OpenZWork/);
  assert.equal(await readlink(join(f.runtime, "current")), previous);
  assert.equal(await readFile(join(f.bin, "openzwork"), "utf8"), prior);
  assert.equal(
    (await run(join(f.bin, "openzwork"), ["--help"], { env: f.env })).stdout.trim(),
    "OpenZWork " + fixtureVersion,
  );
  await assert.rejects(lstat(join(f.runtime, "releases/2.0.0")), { code: "ENOENT" });
});

test("OZ-C001 · 发行索引校验失败时不执行下载包或变更当前版本", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const prior = await previousRelease(f);
  await stageDistribution(f);
  const file = join(f.distribution, "latest.json");
  const release = JSON.parse(await readFile(file, "utf8"));
  for (const change of [
    { version: ".." },
    { tarball: "../runtime.tar.gz" },
    { sha256: "0".repeat(64) },
  ]) {
    await writeFile(file, JSON.stringify({ ...release, ...change }));
    await assert.rejects(install(f), /Invalid OpenZWork release|checksum mismatch/);
    assert.equal(await readlink(join(f.runtime, "current")), prior);
    await assert.rejects(lstat(join(f.bin, "openzwork")), { code: "ENOENT" });
  }
});

test("OZ-C001 · 现有运行目录归属不明时先报错，不下载、不修复旧文件", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const old = await previousRelease(f);
  const manifest = join(old, "package.json");
  for (const value of ["broken", '{"name":"zcode-runtime"}']) {
    await writeFile(manifest, value);
    await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
    assert.equal(await readFile(manifest, "utf8"), value);
    assert.equal(await readlink(join(f.runtime, "current")), old);
  }
  await rm(join(f.runtime, "current"));
  await writeFile(join(f.runtime, "current"), "foreign");
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  assert.equal(await readFile(join(f.runtime, "current"), "utf8"), "foreign");
});

test("OZ-C001 · 原版目录链接指向尚未创建的运行目录时在下载前拒绝", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await stageDistribution(f);
  await symlink(f.runtime, join(f.home, ".zcode"));
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  await assert.rejects(lstat(f.runtime), { code: "ENOENT" });
});

test("OZ-C001 · 安装前按链接的实际所在目录判断尚不存在的相对目标", options, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const legacy = join(f.root, "other", "legacy");
  await mkdir(legacy, { recursive: true });
  await symlink(legacy, join(f.home, ".zcode"));
  await symlink("../future-runtime", join(legacy, "runtime"));
  f.env.ZCODE_DIST_HOME = join(f.root, "other", "future-runtime");
  await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
  await assert.rejects(lstat(f.env.ZCODE_DIST_HOME), { code: "ENOENT" });
});

for (const exists of [true, false]) {
  test(
    `OZ-C001 · 链接目标经过目录别名再回退，安装前保护原版根（已存在 ${exists}）`,
    options,
    async (t) => {
      const f = await fixture();
      t.after(() => rm(f.root, { recursive: true, force: true }));
      await stageDistribution(f);
      const parent = join(f.home, "drive", "profiles");
      await mkdir(join(parent, "nested"), { recursive: true });
      if (exists) await mkdir(join(parent, "app"));
      await symlink("drive/profiles/nested", join(f.home, "alias"));
      await symlink("alias/../app", join(f.home, ".zcode"));
      for (const subdir of ["runtime", "tools"]) {
        f.env.ZCODE_DIST_HOME = join(parent, "app", subdir);
        await assert.rejects(install(f), /OPENZWORK_DIST_HOME/);
        await assert.rejects(lstat(f.env.ZCODE_DIST_HOME), { code: "ENOENT" });
      }
    },
  );
}
