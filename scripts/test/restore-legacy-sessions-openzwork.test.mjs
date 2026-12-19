import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { TASK_INDEX_SCHEMA } from "../../packages/services/src/session/tasksDatabase/schema-v1.ts";
import * as assets from "../../apps/zcode-cli/packages/bootstrap/src/app/official-plugin-cache-fs.ts";

const run = promisify(execFile);
const source = new URL(
  "../../apps/zcode-cli/packages/restore-legacy-sessions-plugin/",
  import.meta.url,
);
const schema = await readFile(
  new URL(
    "../../apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql",
    import.meta.url,
  ),
  "utf8",
);

async function stores(root) {
  const task = join(root, "v2", "tasks-index.sqlite");
  const cli = join(root, "cli", "db", "db.sqlite");
  for (const [path, sql] of [
    [
      task,
      TASK_INDEX_SCHEMA + "ALTER TABLE tasks ADD COLUMN searchable_text TEXT NOT NULL DEFAULT '';",
    ],
    [cli, schema],
  ]) {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  return { task, cli };
}

function count(file, table) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT count(*) AS n FROM " + table).get().n;
  } finally {
    db.close();
  }
}

async function fixture(t, stage = true) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "oz-restore-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plugin = join(home, "plugin");
  await cp(source, plugin, { recursive: true });
  if (stage) await assets.stageOpenZWorkPluginAssets("restore-legacy-sessions", plugin);
  const dir = join(plugin, "skills", "restore-legacy-sessions", "scripts");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  const origin = join(home, ".zcode");
  const dest = join(home, ".openzwork");
  const snapshot = join(origin, "v2", "sessions", "example", "a.json");
  await mkdir(dirname(snapshot), { recursive: true });
  await writeFile(
    snapshot,
    JSON.stringify({
      meta: { taskId: "a", workspacePath: home, provider: "glm" },
      messages: [{ role: "user", content: "example" }],
    }),
  );
  const invoke = (name, args) =>
    run(process.execPath, [join(dir, name + ".mjs"), ...args], { cwd: home, env });
  const restore = (...args) => invoke("restore-conversation", ["--snapshot", snapshot, ...args]);
  const scan = async (...args) =>
    JSON.parse((await invoke("scan-legacy-sessions", ["conversations", "--json", ...args])).stdout);
  return { home, dest, origin, env, restore, scan, snapshot, invoke, plugin };
}

test("OZ-C001 · 仓库源码和发行副本执行相同检查，不能把原版库作为输出", async (t) => {
  const { dest, origin, restore, plugin } = await fixture(t, false);
  const original = await stores(origin);
  await stores(dest);
  const args = ["--task-index", original.task, "--cli-db", original.cli];
  await assert.rejects(restore(...args, "--dry-run"), /OpenZWork/);
  await assert.rejects(restore(...args), /OpenZWork/);
  assert.equal(count(original.task, "tasks"), 0);
  assert.equal(count(original.cli, "session"), 0);
  const scripts = join(plugin, "skills/restore-legacy-sessions/scripts");
  const files = (await readdir(scripts)).map((name) => join(scripts, name));
  const before = await Promise.all(files.map((file) => readFile(file)));
  await assets.stageOpenZWorkPluginAssets("restore-legacy-sessions", plugin);
  assert.deepEqual(await Promise.all(files.map((file) => readFile(file))), before);
});

test("OZ-C001 · 默认扫描不能通过目录、工作区或文件链接读取原版快照", async (t) => {
  const { dest, origin, scan, snapshot } = await fixture(t);
  const root = join(dest, "v2/sessions");
  const original = join(origin, "v2/sessions");
  const directory = process.platform === "win32" ? "junction" : "dir";
  await mkdir(dirname(root), { recursive: true });
  await symlink(original, root, directory);
  await assert.rejects(scan(), /--legacy-dir/);
  assert.equal((await scan("--legacy-dir", original)).length, 1);
  await rm(root);
  await mkdir(root);
  const workspace = join(root, "alias");
  await symlink(dirname(snapshot), workspace, directory);
  await assert.rejects(scan(), /--legacy-dir/);
  await rm(workspace);
  await mkdir(workspace);
  const entry = join(workspace, "a.json");
  if (process.platform !== "win32") {
    await symlink(snapshot, entry, "file");
    await assert.rejects(scan(), /--legacy-dir/);
    await rm(entry);
  }
  await link(snapshot, entry);
  await assert.rejects(scan(), /--snapshot/);
  await rm(entry);
  await cp(snapshot, entry);
  assert.equal((await scan()).length, 1);
});

test("OZ-C001 · 预演验证库角色，拒绝互换和缺表，不创建备份或 WAL 文件", async (t) => {
  const { home, restore } = await fixture(t);
  const root = join(home, "copy #1 % 中文");
  const target = await stores(root);
  const bad = join(root, "wrong.sqlite");
  for (const file of [target.task, target.cli, bad]) {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE unrelated(id TEXT)");
    db.close();
  }
  const before = (await readdir(root, { recursive: true })).sort();
  for (const [task, cli] of [
    [target.cli, target.task],
    [target.task, bad],
  ]) {
    const args = ["--task-index", task, "--cli-db", cli];
    await assert.rejects(restore(...args, "--dry-run"), /OpenZWork.*SQLite/);
    await assert.rejects(restore(...args), /OpenZWork.*SQLite/);
  }
  await restore("--task-index", target.task, "--cli-db", target.cli, "--dry-run");
  assert.deepEqual((await readdir(root, { recursive: true })).sort(), before);
});

test("OZ-C001 · 扫描帮助和随包说明标出当前产品，保留旧快照来源", async (t) => {
  const { plugin, invoke } = await fixture(t);
  const help = await invoke("scan-legacy-sessions", ["summary", "--help"]);
  assert.match(help.stdout, /--cli-db <path> +OpenZWork CLI session database/);
  const readme = await readFile(join(plugin, "README.md"), "utf8");
  assert.match(readme, /ACP-era ZCode session snapshots/);
  assert.match(readme, /inside an OpenZWork session/);
  assert.match(readme, /OpenZWork Agent history/);
});

test("OZ-C001 · 原版子目录反向指向目标库时，扫描、预演和写入都拒绝", async (t) => {
  const { home, origin, dest, restore, scan, env } = await fixture(t);
  const target = await stores(dest);
  const base = join(home, "alternate");
  env.ZCODE_DATA_BASE_DIR = base;
  env.ZCODE_STORAGE_DIR = dest;
  for (const root of [origin, join(base, ".zcode")]) {
    await mkdir(root, { recursive: true });
    const alias = join(root, "cli");
    await symlink(join(dest, "cli"), alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(scan(), /OpenZWork/);
    await assert.rejects(restore("--dry-run"), /OpenZWork/);
    await assert.rejects(restore(), /OpenZWork/);
    assert.equal(count(target.cli, "session"), 0);
    assert.equal(count(target.task, "tasks"), 0);
    assert.equal(
      (await readdir(dest, { recursive: true })).some((x) => x.includes(".bak-")),
      false,
    );
    await rm(alias);
  }
  await restore();
  assert.equal(count(target.task, "tasks"), 1);
  assert.equal(count(target.cli, "session"), 1);
});

test("OZ-C001 · 原版任务库反向链接到离线副本时不得写入", async (t) => {
  const { home, origin, restore } = await fixture(t);
  const offline = await stores(join(home, "offline"));
  const alias = join(origin, "v2", "tasks-index.sqlite");
  // Windows 文件符号链接需要开发者权限，使用硬链接覆盖共享文件，目录联接另有跨平台回归。
  if (process.platform === "win32") await link(offline.task, alias);
  else await symlink(offline.task, alias, "file");
  const args = ["--task-index", offline.task, "--cli-db", offline.cli];
  await assert.rejects(restore(...args, "--dry-run"), /OpenZWork/);
  await assert.rejects(restore(...args), /OpenZWork/);
  assert.equal(count(alias, "tasks"), 0);
  assert.equal(
    (await readdir(home, { recursive: true })).some((x) => x.includes(".bak-")),
    false,
  );
});

test("OZ-C001 · 显式选取原版快照，扫描、预演和恢复均以 OpenZWork 两库为目标", async (t) => {
  const { origin, dest, scan, restore, snapshot } = await fixture(t);
  const original = await stores(origin);
  const target = await stores(dest);
  const capture = async () =>
    Promise.all([
      readFile(original.task),
      readFile(original.cli),
      readFile(snapshot),
      readdir(origin, { recursive: true }).then((files) => files.sort()),
    ]);
  const before = await capture();
  const fromOld = ["--legacy-dir", join(origin, "v2", "sessions")];
  assert.deepEqual(await scan(), []);
  assert.equal((await scan(...fromOld))[0].restoreState, "needs-full-import");
  const preview = await restore("--dry-run");
  for (const path of [target.task, target.cli]) assert.ok(preview.stdout.includes(path));
  assert.equal(count(target.task, "tasks"), 0);
  assert.equal(count(target.cli, "session"), 0);
  assert.equal(
    (await readdir(dest, { recursive: true })).filter((x) => x.includes(".bak-")).length,
    0,
  );
  await restore();
  assert.equal(count(target.task, "tasks"), 1);
  for (const table of ["session", "message", "part"]) assert.equal(count(target.cli, table), 1);
  assert.equal((await scan(...fromOld))[0].restoreState, "ready");
  assert.equal(
    (await readdir(dest, { recursive: true })).filter((x) => x.includes(".bak-")).length,
    2,
  );
  assert.deepEqual(await capture(), before);
});

test("OZ-C001 · 缺少目标时预演和执行均失败，单独安装可用，业务根优先于基目录", async (t) => {
  const { origin, home, env, restore, snapshot } = await fixture(t);
  await stores(origin);
  for (const args of [["--dry-run"], []])
    await assert.rejects(restore(...args), /OpenZWork.*tasks-index/);
  const local = join(home, "local.json");
  await cp(snapshot, local);
  await rm(origin, { recursive: true });
  env.ZCODE_DATA_BASE_DIR = join(home, "base");
  const base = await stores(join(env.ZCODE_DATA_BASE_DIR, ".openzwork"));
  await restore("--snapshot", local);
  assert.equal(count(base.task, "tasks"), 1);
  env.ZCODE_STORAGE_DIR = join(home, "custom");
  const custom = await stores(env.ZCODE_STORAGE_DIR);
  await restore("--snapshot", local);
  assert.equal(count(custom.cli, "session"), 1);
});

test("OZ-C001 · 原版目录、链接、共用目标均在备份前被拒绝", async (t) => {
  const { origin, dest, home, env, restore } = await fixture(t);
  const original = await stores(origin);
  const target = await stores(dest);
  const alias = join(home, "alias");
  await symlink(origin, alias, process.platform === "win32" ? "junction" : "dir");
  const linked = join(home, "linked.db");
  await link(original.cli, linked);
  for (const args of [
    ["--task-index", original.task],
    ["--cli-db", join(alias, "cli/db/db.sqlite")],
    ["--cli-db", linked],
    ["--cli-db", target.task],
  ]) {
    await assert.rejects(restore(...args, "--dry-run"), /OpenZWork/);
    await assert.rejects(restore(...args), /OpenZWork/);
  }
  env.ZCODE_STORAGE_DIR = alias;
  await assert.rejects(restore(), /OpenZWork/);
  assert.equal(
    (await readdir(home, { recursive: true })).filter((x) => x.includes(".bak-")).length,
    0,
  );
  assert.equal(count(original.task, "tasks"), 0);
  assert.equal(count(original.cli, "session"), 0);
});

test("OZ-C001 · 离线副本可以显式选择，错误文件与原版的日志别名均不得写入", async (t) => {
  const { origin, home, restore } = await fixture(t);
  const original = await stores(origin);
  const offline = await stores(join(home, "offline"));
  const args = ["--task-index", offline.task, "--cli-db", offline.cli];
  const bad = join(home, "not-sqlite");
  await writeFile(bad, "non-empty text");
  await assert.rejects(
    restore("--task-index", offline.task, "--cli-db", bad, "--dry-run"),
    /SQLite/,
  );
  await link(original.cli, offline.cli + "-wal");
  await assert.rejects(restore(...args), /sidecar/);
  await rm(offline.cli + "-wal");
  await restore(...args);
  assert.equal(count(offline.task, "tasks"), 1);
  assert.equal(count(offline.cli, "session"), 1);
  assert.equal(count(original.cli, "session"), 0);
});
