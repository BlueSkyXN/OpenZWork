import {
  mkdtemp,
  readlink,
  rename,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServerRemoteWorkspaceIdentity } from "@zcode/shared";
import { cliStorageRelocation } from "@zcode/adapters/storage";
import { dataDirectory, DATA_ROOT_RELOCATED_MARKER } from "@zcode/shared/data-directory";
import { isSamePath } from "@zcode/shared/managed-worktree";
import { parseWorktreeListPorcelain } from "../src/git/managed-worktree/index.js";

const runFile = promisify(execFile);
const envKeys = ["HOME", "ZCODE_DESKTOP_HOME_DIR", "ZCODE_DATA_BASE_DIR"] as const;
const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
const roots: string[] = [];
async function temp() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "openzwork-migration-")));
  roots.push(root);
  return root;
}
async function runtime() {
  const home = await temp();
  process.env.HOME = home;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  delete process.env.ZCODE_DATA_BASE_DIR;
  vi.resetModules();
  const paths = await import("../src/paths.js");
  paths.setDataBaseDir(home);
  const settings = await import("../src/setting/settingService.js");
  await mkdir(join(home, ".openzwork", "v2"), { recursive: true });
  return { home, ...paths, ...settings };
}
async function fixture(root: string, relativePath: string, content: string) {
  const parts = relativePath.split("/");
  const file = parts.pop()!;
  const directory = join(root, ".openzwork", ...parts);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, file), content);
}
afterEach(async () => {
  for (const key of envKeys) {
    const original = originalEnv.get(key);
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("OZ-C009 任务表已发布的普通索引缺项时只重建索引，不改任务", async () => {
  const { checkTasksIndexIntegrity } = await import("../src/project-storage/startup-integrity.js");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      await readFile(
        new URL("../src/project-storage/schema.baseline.sql", import.meta.url),
        "utf8",
      ),
    );
    const names = db
      .prepare(`SELECT name FROM pragma_index_list('tasks') WHERE origin = 'c' AND "unique" = 0`)
      .all()
      .map((row) => String(row.name));
    expect(names.length).toBeGreaterThan(0);
    // 用受控谓词制造每个索引都缺一条的真实 SQLite 诊断，无须改写数据库文件。
    db.exec(
      "DROP TABLE tasks; CREATE TABLE tasks(id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES(1);",
    );
    let visible = 0;
    db.function("include_task", { deterministic: true }, (_id) => visible);
    for (const name of names) db.exec(`CREATE INDEX "${name}" ON tasks(id) WHERE include_task(id)`);
    visible = 1;
    db.exec("BEGIN IMMEDIATE");
    expect(checkTasksIndexIntegrity(db).sort()).toEqual(names.sort());
    expect(db.prepare("SELECT * FROM tasks").all()).toEqual([{ id: 1 }]);
    expect(checkTasksIndexIntegrity(db)).toEqual([]);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
});

describe("data directory migration", () => {
  it.each([false, true])(
    "retries after a process exits during marker write (previous marker: %s)",
    async (retry) => {
      const context = await runtime();
      const target = await temp();
      await fixture(context.home, "v2/item.txt", "original");
      const service = context.createSettingService();
      await service.updateDataBaseDir(target);
      const pending = (await service.get()).pendingDataBaseDirMigration!;
      const markerPath = join(context.home, ".openzwork", DATA_ROOT_RELOCATED_MARKER);
      const previous = JSON.stringify({
        version: 2,
        id: pending.id,
        sourceRoot: join(context.home, ".openzwork"),
        targetRoot: join(target, ".openzwork"),
      });
      if (retry) await writeFile(markerPath, previous);
      // 在真实子进程写出半份封存记录后退出，覆盖普通 catch/finally 无法执行的崩溃边界。
      await expect(
        runFile(process.execPath, [
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "-e",
          `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const write = fs.promises.writeFile;
      fs.promises.writeFile = async (path, content, ...options) => {
        if (basename(String(path)).includes(process.argv[5])) {
          await write(path, String(content).slice(0, 12), ...options);
          process.exit(71);
        }
        return write(path, content, ...options);
      };
      syncBuiltinESMExports();
      const { copyDataDirectory } = await import(pathToFileURL(process.argv[1]).href);
      await copyDataDirectory(process.argv[2], process.argv[3], process.argv[4]);
    `,
          fileURLToPath(new URL("../src/paths.ts", import.meta.url)),
          context.home,
          target,
          pending.id,
          DATA_ROOT_RELOCATED_MARKER,
        ]),
      ).rejects.toMatchObject({ code: 71 });
      if (retry) expect(await readFile(markerPath, "utf8")).toBe(previous);
      else await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
      await context.applyPendingDataBaseDirMigration();
      expect((await service.get()).dataBaseDir).toBe(target);
      expect(await readFile(join(target, ".openzwork/v2/item.txt"), "utf8")).toBe("original");
    },
  );
  it("does not replace an unavailable original root with an empty published directory", async () => {
    const context = await runtime();
    const source = await temp();
    const target = await temp();
    await expect(context.copyDataDirectory(source, target)).rejects.toMatchObject({
      code: "DATA_DIRECTORY_SOURCE_UNAVAILABLE",
    });
    await expect(
      readFile(join(target, ".openzwork/.data-directory-migration.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("retains a completed snapshot after pointer failure and allows explicit cancellation", async () => {
    const context = await runtime();
    const target = await temp();
    await fixture(context.home, "v2/item.txt", "original");
    const service = context.createSettingService();
    await service.updateDataBaseDir(target);
    const plan = (await service.get()).pendingDataBaseDirMigration!;
    await expect(
      context.copyDataDirectory(context.home, target, plan.id, {
        commit: async () => {
          throw new Error("synthetic pointer failure");
        },
      }),
    ).rejects.toThrow("synthetic pointer failure");
    await expect(dataDirectory.acquireUse(join(context.home, ".openzwork"))).rejects.toMatchObject({
      code: "DATA_DIRECTORY_RELOCATED",
    });
    expect(await readFile(join(target, ".openzwork/v2/item.txt"), "utf8")).toBe("original");
    await context.cancelPendingDataBaseDirMigration();
    expect((await service.get()).pendingDataBaseDirMigration).toBeUndefined();
    await (
      await dataDirectory.acquireUse(join(context.home, ".openzwork"))
    )();
    await expect(
      readFile(join(context.home, ".openzwork", DATA_ROOT_RELOCATED_MARKER)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back an unpublished copy when the CLI owner cannot transform it", async () => {
    const context = await runtime();
    const target = await temp();
    await fixture(context.home, "cli/artifacts/output.txt", "unchanged");
    const service = context.createSettingService();
    await service.updateDataBaseDir(target);
    await expect(
      context.applyPendingDataBaseDirMigration(async () => {
        throw new Error("conversion failed");
      }),
    ).rejects.toThrow("conversion failed");
    await expect(
      readFile(join(target, ".openzwork/cli/artifacts/output.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await (
      await dataDirectory.acquireUse(join(context.home, ".openzwork"))
    )();
    expect(await readFile(join(context.home, ".openzwork/cli/artifacts/output.txt"), "utf8")).toBe(
      "unchanged",
    );
  });

  it("uses the canonical target path so default workspace memory does not diverge through an alias", async () => {
    const context = await runtime();
    const target = await temp();
    const aliases = await temp();
    const alias = join(aliases, "destination");
    await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
    const service = context.createSettingService();
    await service.updateDataBaseDir(alias);
    // 独立复核 G1（2026-11-15）：凭据密钥共享必须拿到与提交指针相同的 canonical 目标；
    // 系统条目按 resolve(凭据路径) 分条目，传别名会登记到别名条目而重启读取失败。
    const shareTargets: string[] = [];
    await context.applyPendingDataBaseDirMigration(undefined, {
      shareCredentialKeyWithDataRoot: async (plan) => {
        shareTargets.push(plan.targetBaseDir);
      },
    });
    expect((await service.get()).dataBaseDir).toBe(target);
    expect(shareTargets).toEqual([target]);
  });

  // 上游 v3.18.2（ZCT-2120723935487688704）移植回归：凭据密钥共享在指针提交前执行，
  // 且失败中止迁移（不产生半迁移态）。此处只验证服务层调用时序（share 边界 stub）；
  // Main 真实装配（源/目标路径绑定与真实 cipher）由 desktop 工程回归覆盖
  // （packages/desktop/test/credentialMigrationDataRootShare.test.ts）。
  it("shares the credential key before committing the pointer and aborts on share failure", async () => {
    const context = await runtime();
    const target = await temp();
    const service = context.createSettingService();
    await service.update({ locale: "en-US", dataBaseDir: context.home });
    await fixture(context.home, "cli/config.json", "{}");
    await service.updateDataBaseDir(target);

    const shareCalls: Array<{ sourceBaseDir: string; targetBaseDir: string }> = [];
    await expect(
      context.applyPendingDataBaseDirMigration(undefined, {
        shareCredentialKeyWithDataRoot: async (plan) => {
          shareCalls.push(plan);
          throw new Error("system credential storage unavailable");
        },
      }),
    ).rejects.toThrow("system credential storage unavailable");
    // 独立复核 F1 回归：源/目标都必须来自迁移计划，不允许只传目标让 Main 猜源。
    expect(shareCalls).toEqual([{ sourceBaseDir: context.home, targetBaseDir: target }]);
    const aborted = await context.createSettingService().get();
    expect(aborted.dataBaseDir).toBe(context.home);
    expect(aborted.pendingDataBaseDirMigration?.targetBaseDir).toBe(target);

    await context.applyPendingDataBaseDirMigration(undefined, {
      shareCredentialKeyWithDataRoot: async (plan) => {
        shareCalls.push(plan);
      },
    });
    expect(shareCalls).toEqual([
      { sourceBaseDir: context.home, targetBaseDir: target },
      { sourceBaseDir: context.home, targetBaseDir: target },
    ]);
    const committed = await context.createSettingService().get();
    expect(committed.dataBaseDir).toBe(target);
    expect(committed.pendingDataBaseDirMigration).toBeUndefined();
  });

  it("saves only a plan, includes later writes, and reopens both SQLite stores in a fresh process", async () => {
    const context = await runtime();
    const target = await temp();
    const service = context.createSettingService();
    await service.update({ locale: "en-US", dataBaseDir: context.home });
    await mkdir(join(context.home, ".openzwork/cli/db"), { recursive: true });
    const databasePaths = ["v2/tasks-index.sqlite", "cli/db/db.sqlite"];
    const databases = databasePaths.map((rel) => {
      const db = new DatabaseSync(join(context.home, ".openzwork", rel));
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id TEXT PRIMARY KEY, body TEXT);");
      db.prepare("INSERT INTO items VALUES (?, ?)").run("task-1", "before save");
      return db;
    });
    try {
      await service.updateDataBaseDir(target);
      expect((await service.get()).dataBaseDir).toBe(context.home);
      expect((await service.get()).pendingDataBaseDirMigration?.targetBaseDir).toBe(target);
      expect(await readdir(target)).toEqual([]);
      for (const db of databases)
        db.prepare("INSERT INTO items VALUES (?, ?)").run("task-2", "after save");
    } finally {
      for (const db of databases) db.close();
    }
    for (const rel of [
      "cli/memories/projects/work/memory.md",
      "cli/artifacts/result.txt",
      "workspace/default/note.txt",
      "clipboard/attachment.txt",
      "security/trust-canary.txt",
      "workspace/default/user-file.sqlite",
      "workspace/default/user-file.sqlite-wal",
    ]) {
      await fixture(context.home, rel, rel);
    }
    await fixture(context.home, "cli/config.json", '{"userConfig":true}');
    await context.applyPendingDataBaseDirMigration(cliStorageRelocation.relocate);
    const saved = await context.createSettingService().get();
    expect(saved.dataBaseDir).toBe(target);
    expect(saved.pendingDataBaseDirMigration).toBeUndefined();
    expect(saved.locale).toBe("en-US");
    for (const rel of databasePaths) {
      const file = join(target, ".openzwork", rel);
      const result = await runFile(process.execPath, [
        "--input-type=module",
        "-e",
        `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1]);
        console.log(JSON.stringify(db.prepare('SELECT * FROM items ORDER BY id').all()));
        db.prepare('INSERT INTO items VALUES (?, ?)').run('task-3', 'new root');
        db.close();
      `,
        file,
      ]);
      expect(JSON.parse(result.stdout)).toEqual([
        { id: "task-1", body: "before save" },
        { id: "task-2", body: "after save" },
      ]);
      const old = new DatabaseSync(join(context.home, ".openzwork", rel));
      try {
        expect(old.prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(2);
      } finally {
        old.close();
      }
    }
    expect(
      await readFile(join(target, ".openzwork/cli/memories/projects/work/memory.md"), "utf8"),
    ).toBe("cli/memories/projects/work/memory.md");
    expect(await readFile(join(target, ".openzwork/workspace/default/note.txt"), "utf8")).toBe(
      "workspace/default/note.txt",
    );
    for (const rel of [
      "security/trust-canary.txt",
      "workspace/default/user-file.sqlite",
      "workspace/default/user-file.sqlite-wal",
    ]) {
      expect(await readFile(join(target, ".openzwork", rel), "utf8")).toBe(rel);
    }
    await expect(readFile(join(target, ".openzwork/v2/setting.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(target, ".openzwork/cli/config.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("includes committed WAL pages without copying a mismatched WAL/SHM pair", async () => {
    const context = await runtime();
    const target = await temp();
    const db = new DatabaseSync(join(context.home, ".openzwork/v2/tasks-index.sqlite"));
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (body TEXT); INSERT INTO items VALUES ('wal-only');",
      );
      await context.copyDataDirectory(context.home, target);
      const copied = new DatabaseSync(join(target, ".openzwork/v2/tasks-index.sqlite"));
      try {
        expect(copied.prepare("SELECT body FROM items").get()?.body).toBe("wal-only");
      } finally {
        copied.close();
      }
      expect(await readdir(join(target, ".openzwork/v2"))).not.toContain("tasks-index.sqlite-wal");
    } finally {
      db.close();
    }
  });

  it("rejects occupied targets before changing the pointer or either data set", async () => {
    const context = await runtime();
    const target = await temp();
    await fixture(target, "v2/existing.txt", "target");
    const service = context.createSettingService();
    await service.update({ dataBaseDir: context.home });
    await expect(service.updateDataBaseDir(target)).rejects.toMatchObject({
      code: "DATA_DIRECTORY_NOT_EMPTY",
    });
    expect((await service.get()).pendingDataBaseDirMigration).toBeUndefined();
    expect((await service.get()).dataBaseDir).toBe(context.home);
    expect(await readFile(join(target, ".openzwork/v2/existing.txt"), "utf8")).toBe("target");
  });

  it("keeps the original pointer and plan when copying an invalid database fails", async () => {
    const context = await runtime();
    const target = await temp();
    const service = context.createSettingService();
    await service.update({ dataBaseDir: context.home });
    await fixture(context.home, "v2/tasks-index.sqlite", "invalid database");
    await service.updateDataBaseDir(target);
    await expect(context.applyPendingDataBaseDirMigration()).rejects.toThrow();
    expect((await service.get()).dataBaseDir).toBe(context.home);
    expect((await service.get()).pendingDataBaseDirMigration?.targetBaseDir).toBe(target);
    expect((await readdir(target)).filter((entry) => entry !== ".openzwork.data-access")).toEqual(
      [],
    );
    expect(await readFile(join(context.home, ".openzwork/v2/tasks-index.sqlite"), "utf8")).toBe(
      "invalid database",
    );
  });

  it.each(["empty", "index"])("refuses to publish invalid task storage (%s)", async (damage) => {
    const context = await runtime();
    const target = await temp();
    const path = join(context.home, ".openzwork/v2/tasks-index.sqlite");
    const db = new DatabaseSync(path);
    try {
      if (damage === "index") {
        // 仅在建库连接替换内置函数，下一次正常打开时可复现普通索引缺项。
        db.function("length", { deterministic: true }, (_id) => 0);
        db.exec(`CREATE TABLE tasks(id INTEGER);
          INSERT INTO tasks VALUES(1);
          CREATE INDEX idx_tasks_project ON tasks(id) WHERE length(id)>0;`);
      }
    } finally {
      db.close();
    }
    if (damage === "index") {
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        expect(check.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
        expect(check.prepare("PRAGMA integrity_check(1)").get()?.integrity_check).toContain(
          "missing from index",
        );
      } finally {
        check.close();
      }
    }
    await expect(context.copyDataDirectory(context.home, target)).rejects.toMatchObject({
      code: "DATA_DIRECTORY_DATABASE_INVALID",
    });
    await expect(readdir(join(target, ".openzwork"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["v2/tasks-index.sqlite-wal", "v2/zbot.sqlite-journal", "cli/db/db.sqlite-wal"])(
    "OZ-C009 缺少日志对应的主库时保留迁移计划（%s）",
    async (relativePath) => {
      const context = await runtime();
      const target = await temp();
      const service = context.createSettingService();
      await service.update({ dataBaseDir: context.home });
      await service.updateDataBaseDir(target);
      const pending = (await service.get()).pendingDataBaseDirMigration;
      await fixture(context.home, relativePath, "recovery data");
      await expect(context.applyPendingDataBaseDirMigration(async () => {})).rejects.toMatchObject({
        code: "DATA_DIRECTORY_DATABASE_INVALID",
      });
      expect(await service.get()).toMatchObject({
        dataBaseDir: context.home,
        pendingDataBaseDirMigration: pending,
      });
      expect(await readFile(join(context.home, ".openzwork", relativePath), "utf8")).toBe(
        "recovery data",
      );
      await expect(readdir(join(target, ".openzwork"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("OZ-C009 固定 HOME 的设置临时文件不参与数据库快照或重试检查", async () => {
    const context = await runtime();
    const target = await temp();
    const relativePath = "v2/setting.json.tmp.sqlite";
    await fixture(context.home, relativePath, "settings backup");
    const service = context.createSettingService();
    await service.updateDataBaseDir(target);
    const plan = (await service.get()).pendingDataBaseDirMigration!;
    await context.copyDataDirectory(context.home, target, plan.id);
    await context.applyPendingDataBaseDirMigration();
    expect((await service.get()).dataBaseDir).toBe(target);
    expect(await readFile(join(context.home, ".openzwork", relativePath), "utf8")).toBe(
      "settings backup",
    );
    await expect(readFile(join(target, ".openzwork", relativePath))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("OZ-C009 未建应用库时，工作区的同名日志仍按普通文件迁移", async () => {
    const context = await runtime();
    const target = await temp();
    const relativePath = "workspace/demo/tasks-index.sqlite-wal";
    await fixture(context.home, relativePath, "user file");
    await context.copyDataDirectory(context.home, target);
    expect(await readFile(join(target, ".openzwork", relativePath), "utf8")).toBe("user file");
  });

  it.each([
    "missing",
    "empty",
    "corrupt",
    ...(process.platform === "win32" ? [] : ["link"]),
    "root-link",
    "dir-link",
    "unsealed",
    "wrong-target",
    "cli",
    "cli-empty",
    "intact",
  ])("OZ-C009 目标已发布但指针提交失败，重试前重新核对数据库和封存记录（%s）", async (damage) => {
    const context = await runtime();
    const target = await temp();
    const service = context.createSettingService();
    const cli = damage.startsWith("cli");
    const relativePath = cli ? "cli/db/db.sqlite" : "v2/tasks-index.sqlite";
    const source = join(context.home, ".openzwork", relativePath);
    const destination = join(target, ".openzwork", relativePath);
    await mkdir(dirname(source), { recursive: true });
    const db = new DatabaseSync(source);
    db.exec("CREATE TABLE items(body TEXT); INSERT INTO items VALUES ('keep');");
    db.close();
    await service.update({ dataBaseDir: context.home });
    await service.updateDataBaseDir(target);
    const pending = (await service.get()).pendingDataBaseDirMigration!;
    const relocate = vi.fn(async () => {});
    await expect(
      context.applyPendingDataBaseDirMigration(relocate, {
        shareCredentialKeyWithDataRoot: async () => {
          throw new Error("synthetic pointer failure");
        },
      }),
    ).rejects.toThrow("synthetic pointer failure");
    const marker = join(target, ".openzwork/.data-directory-migration.json");
    const share = vi.fn(async () => {});
    if (damage === "missing" || damage === "cli" || damage === "link") await rm(destination);
    if (damage === "link") await symlink(source, destination, "file");
    if (damage === "empty" || damage === "cli-empty" || damage === "corrupt")
      await writeFile(destination, damage === "corrupt" ? "bad database" : "");
    if (damage === "root-link" || damage === "dir-link") {
      const dir = damage === "root-link" ? join(target, ".openzwork") : dirname(destination);
      await rename(dir, dir + ".moved");
      await symlink(dir + ".moved", dir, process.platform === "win32" ? "junction" : "dir");
    }
    if (damage === "unsealed")
      await rm(join(context.home, ".openzwork", DATA_ROOT_RELOCATED_MARKER));
    if (damage === "wrong-target") {
      const published = JSON.parse(await readFile(marker, "utf8"));
      await writeFile(marker, JSON.stringify({ ...published, targetRoot: context.home }));
    }
    const retry = context.applyPendingDataBaseDirMigration(relocate, {
      shareCredentialKeyWithDataRoot: share,
    });
    if (damage === "intact") {
      await retry;
      expect(share).toHaveBeenCalledOnce();
      expect((await service.get()).dataBaseDir).toBe(target);
    } else {
      await expect(retry).rejects.toThrow();
      expect(share).not.toHaveBeenCalled();
      expect(await service.get()).toMatchObject({
        dataBaseDir: context.home,
        pendingDataBaseDirMigration: pending,
      });
      expect(JSON.parse(await readFile(marker, "utf8")).id).toBe(pending.id);
    }
    expect(relocate).toHaveBeenCalledTimes(cli ? 1 : 0);
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      expect(original.prepare("SELECT body FROM items").get()?.body).toBe("keep");
    } finally {
      original.close();
    }
  });

  it("does not switch to an empty store when a database path is a directory", async () => {
    const context = await runtime();
    const target = await temp();
    await mkdir(join(context.home, ".openzwork/v2/tasks-index.sqlite"));
    const service = context.createSettingService();
    await service.update({ dataBaseDir: context.home });
    await service.updateDataBaseDir(target);
    await expect(context.applyPendingDataBaseDirMigration()).rejects.toMatchObject({
      code: "DATA_DIRECTORY_DATABASE_INVALID",
    });
    expect((await service.get()).dataBaseDir).toBe(context.home);
    expect((await readdir(target)).filter((entry) => entry !== ".openzwork.data-access")).toEqual(
      [],
    );
  });

  it("retries pointer commit for the same completed plan without merging a foreign target", async () => {
    const context = await runtime();
    const target = await temp();
    await fixture(context.home, "v2/item.txt", "original");
    const service = context.createSettingService();
    await service.updateDataBaseDir(target);
    const plan = (await service.get()).pendingDataBaseDirMigration!;
    await context.copyDataDirectory(plan.sourceBaseDir, plan.targetBaseDir, plan.id);
    await context.applyPendingDataBaseDirMigration();
    expect((await service.get()).dataBaseDir).toBe(target);
    await expect(
      context.copyDataDirectory(context.home, target, randomUUID()),
    ).rejects.toMatchObject({ code: "DATA_DIRECTORY_RELOCATED" });
  });

  it("rejects nested targets and aliases of the original root", async () => {
    const context = await runtime();
    const nested = join(context.home, ".openzwork", "nested");
    await mkdir(nested);
    await expect(context.copyDataDirectory(context.home, nested)).rejects.toMatchObject({
      code: "DATA_DIRECTORY_OVERLAP",
    });
    const alias = join(await temp(), "alias");
    await symlink(context.home, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(context.copyDataDirectory(context.home, alias)).rejects.toMatchObject({
      code: "DATA_DIRECTORY_OVERLAP",
    });
  });

  it("cancels a pending plan when the user chooses the current root", async () => {
    const context = await runtime();
    const target = await temp();
    const service = context.createSettingService();
    await service.updateDataBaseDir(target);
    await service.updateDataBaseDir(context.home);
    expect((await service.get()).pendingDataBaseDirMigration).toBeUndefined();
    expect(await readdir(target)).toEqual([]);
  });
});

it("OZ-C009：列出已登记形态的受管工作树，处理后允许保存计划", async () => {
  const context = await runtime();
  const target = await temp();
  const tree = "worktrees/0fab/sample";
  const repository = await temp();
  const checkout = join(context.home, ".openzwork", tree);
  await runFile("git", ["init", "-q", repository]);
  await runFile("git", [
    "-C",
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  ]);
  await mkdir(join(checkout, ".."), { recursive: true });
  await runFile("git", ["-C", repository, "worktree", "add", "--detach", checkout, "HEAD"]);
  const service = context.createSettingService();
  await expect(service.updateDataBaseDir(target)).rejects.toMatchObject({
    code: "DATA_DIRECTORY_MANAGED_WORKTREES",
    details: [join(context.home, ".openzwork", tree)],
  });
  expect((await service.get()).pendingDataBaseDirMigration).toBeUndefined();
  // Git for Windows 的登记路径使用正斜杠，按本机路径语义核对实际工作树。
  const { stdout } = await runFile("git", [
    "-C",
    repository,
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  const registered = parseWorktreeListPorcelain(stdout).find(({ path }) =>
    isSamePath(path, checkout),
  );
  expect(registered).toMatchObject({ prunable: false, bare: false });
  await runFile("git", ["-C", repository, "worktree", "remove", checkout]);
  await service.updateDataBaseDir(target);
  expect((await service.get()).pendingDataBaseDirMigration).toBeTruthy();
});

it("读取未知提示词章节后更新其他设置，保留已知章节、代理和已提交数据目录", async () => {
  const context = await runtime();
  const service = context.createSettingService();
  const known = { mode: "append", content: "fixture instructions" };
  const future = { ...known, content: "future fixture" };
  const systemPromptSettings = {
    version: 1,
    mode: "sections",
    sections: { role: known, future_section: future },
    replacement: "",
    customSections: [],
  };
  await fixture(
    context.home,
    "v2/setting.json",
    JSON.stringify({
      locale: "en-US",
      httpProxy: "http://localhost:8642",
      dataBaseDir: context.home,
      systemPromptSettings,
    }),
  );
  await service.update({ memoryEnabled: true });
  const saved = await service.get();
  expect(saved.httpProxy).toBe("http://localhost:8642");
  expect(saved.dataBaseDir).toBe(context.home);
  expect(saved.systemPromptSettings?.sections).toEqual({ role: known });
  await expect(service.update({ systemPromptSettings } as never)).rejects.toThrow();
});

it("OZ-C009：读取活动业务根，旧 HOME 的已迁移目录不再参与分类清理", async () => {
  const context = await runtime();
  const target = await temp();
  context.setDataBaseDir(target);
  const business = join(target, ".openzwork");
  const { resolveSubagentStateFile, resolveUserSubagentRoot } =
    await import("../src/subagents/subagentStorage.js");
  const { classifyStoragePath } = await import("../src/storage/domain/storageCatalog.js");
  expect(await resolveSubagentStateFile()).toBe(join(business, "v2", "agents-state.json"));
  expect(await resolveUserSubagentRoot()).toBe(join(context.home, ".openzwork", "agents"));
  const homeSnapshot = { rootId: "home", hasCustomDataBaseDir: true } as const;
  for (const path of ["cli/log/sample.log", "backup/sample.bak", "v2/logs/sample.log"]) {
    expect(classifyStoragePath(path, homeSnapshot).categoryId).toBe("other");
  }
  expect(classifyStoragePath("cli/config.json", homeSnapshot).categoryId).toBe("config");
});

it("迁移 Host 待删状态、仅存的删除记录与创建回执，保留远端键并回滚冲突", async () => {
  const context = await runtime();
  const target = await temp();
  const original = join(context.home, ".openzwork/workspace/project");
  const next = join(target, ".openzwork/workspace/project");
  const receipt = join(context.home, ".openzwork/workspace/creation-only");
  const nextReceipt = join(target, ".openzwork/workspace/creation-only");
  const remote = buildServerRemoteWorkspaceIdentity({
    serverId: "fixture",
    workspacePath: original,
  });
  const external = await temp();
  const dbFile = "v2/tasks-index.sqlite";
  const source = new DatabaseSync(join(context.home, ".openzwork", dbFile));
  try {
    source.exec(
      await readFile(
        new URL("../src/project-storage/schema.baseline.sql", import.meta.url),
        "utf8",
      ),
    );
    source
      .prepare(
        "INSERT INTO tasks(workspace_key,workspace_path,task_id,archived,created_at,updated_at) VALUES(?,?,'active',1,1,1)",
      )
      .run(original, original);
    const purge = source.prepare("INSERT INTO task_purge VALUES(?,?,?)");
    purge.run(original, "active", "pending");
    purge.run(original, "removed", "deleted");
    purge.run(remote, "remote", "deleted");
    purge.run(external, "external", "pending");
    const create = source.prepare(
      "INSERT INTO session_creation_commands VALUES(?,'client','command',?)",
    );
    create.run(receipt, "session");
    create.run(nextReceipt, "other-session");

    await expect(context.copyDataDirectory(context.home, target)).rejects.toThrow(/UNIQUE/);
    await expect(readdir(join(target, ".openzwork"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      source.prepare("SELECT archived FROM tasks WHERE workspace_key=?").get(original),
    ).toMatchObject({ archived: 1 });
    source.prepare("DELETE FROM session_creation_commands WHERE workspace_key=?").run(nextReceipt);
  } finally {
    source.close();
  }
  await context.copyDataDirectory(context.home, target);
  const migrated = new DatabaseSync(join(target, ".openzwork", dbFile));
  try {
    expect(
      migrated.prepare("SELECT workspace_key,task_id,state FROM task_purge ORDER BY task_id").all(),
    ).toEqual([
      { workspace_key: next, task_id: "active", state: "pending" },
      { workspace_key: external, task_id: "external", state: "pending" },
      { workspace_key: remote, task_id: "remote", state: "deleted" },
      { workspace_key: next, task_id: "removed", state: "deleted" },
    ]);
    expect(() =>
      migrated.prepare("UPDATE tasks SET archived=0 WHERE workspace_key=?").run(next),
    ).toThrow("permanent-deletion-pending");
    expect(() =>
      migrated
        .prepare(
          "INSERT INTO tasks(workspace_key,workspace_path,task_id,created_at,updated_at) VALUES(?,?,'removed',1,1)",
        )
        .run(next, next),
    ).toThrow("permanently-deleted");
    expect(migrated.prepare("SELECT * FROM session_creation_commands").all()).toEqual([
      {
        workspace_key: nextReceipt,
        client_id: "client",
        command_id: "command",
        session_id: "session",
      },
    ]);
  } finally {
    migrated.close();
  }
});

it("仅信任记录需要 CLI 转换，固定 HOME 配置和无关文件可以独立迁移", async () => {
  const context = await runtime();
  const target = await temp();
  const name = "security/workspace-mcp-trust-v1.json";
  const workspace = join(context.home, ".openzwork/workspace/project");
  const record = { workspaceIdentity: workspace, sourcePathAtGrant: workspace, digest: "fixture" };
  await fixture(context.home, "cli/config.json", "{}");
  await fixture(context.home, name, JSON.stringify({ records: [record] }));
  await expect(context.copyDataDirectory(context.home, target)).rejects.toMatchObject({
    code: "DATA_DIRECTORY_AGENT_REQUIRED",
  });
  await expect(readdir(join(target, ".openzwork"))).rejects.toMatchObject({ code: "ENOENT" });
  await context.copyDataDirectory(context.home, target, randomUUID(), {
    relocateAgent: cliStorageRelocation.relocate,
  });
  const moved = join(target, ".openzwork/workspace/project");
  expect(JSON.parse(await readFile(join(target, ".openzwork", name), "utf8"))).toEqual({
    records: [{ ...record, workspaceIdentity: moved, sourcePathAtGrant: moved }],
  });
  const other = await temp();
  await fixture(other, "cli/config.json", "{}");
  await fixture(other, "security/notes.txt", "fixture");
  const destination = await temp();
  await context.copyDataDirectory(other, destination);
  expect(await readFile(join(destination, ".openzwork/security/notes.txt"), "utf8")).toBe(
    "fixture",
  );
});

it("OZ-C009 切根时迁移 Zbot 工作区和本机路径，保留签名原文与远端身份", async () => {
  const context = await runtime();
  const target = await temp();
  const root = join(context.home, ".openzwork");
  const workspace = join(root, "zbot", "assistants", "core");
  const moved = join(target, ".openzwork", "zbot", "assistants", "core");
  await fixture(context.home, "zbot/assistants/core/SOUL.md", "本人资料");
  const db = new DatabaseSync(join(root, "v2", "zbot.sqlite"));
  try {
    db.exec(`CREATE TABLE zbot_assistants (id, source_server_id, workspace_path, session_workspace_path, session_workspace_identity, additional_dirs);
      CREATE TABLE zbot_delegations (assistant_id,source_server_id,workspace_path,workspace_identity);
      CREATE TABLE zbot_dispatch_grants (source_key, signature);`);
    db.prepare("INSERT INTO zbot_assistants VALUES ('core', 'local-host', ?, ?, ?, ?)").run(
      workspace,
      workspace,
      workspace,
      JSON.stringify([workspace, "/outside"]),
    );
    db.prepare("INSERT INTO zbot_delegations VALUES ('core', 'local-host', ?, ?)").run(
      workspace,
      null,
    );
    db.prepare("INSERT INTO zbot_delegations VALUES ('core', 'local-host', ?, ?)").run(
      workspace,
      "foreign-identity",
    );
    db.prepare("INSERT INTO zbot_delegations VALUES ('core', 'remote-host', ?, NULL)").run(
      workspace,
    );
    db.prepare("INSERT INTO zbot_dispatch_grants VALUES (?, ?)").run(
      workspace,
      "fixture-signature",
    );
  } finally {
    db.close();
  }
  await context.createSettingService().updateDataBaseDir(target);
  await context.applyPendingDataBaseDirMigration();
  expect(await readFile(join(moved, "SOUL.md"), "utf8")).toBe("本人资料");
  expect(await readFile(join(workspace, "SOUL.md"), "utf8")).toBe("本人资料");
  const copy = new DatabaseSync(join(target, ".openzwork", "v2", "zbot.sqlite"), {
    readOnly: true,
  });
  try {
    expect(copy.prepare("SELECT * FROM zbot_assistants").get()).toMatchObject({
      workspace_path: moved,
      session_workspace_path: moved,
      session_workspace_identity: moved,
      additional_dirs: JSON.stringify([moved, "/outside"]),
    });
    expect(
      copy.prepare("SELECT workspace_path FROM zbot_delegations ORDER BY rowid").all(),
    ).toEqual([
      { workspace_path: moved },
      { workspace_path: workspace },
      { workspace_path: workspace },
    ]);
    expect(copy.prepare("SELECT * FROM zbot_dispatch_grants").get()).toMatchObject({
      source_key: workspace,
      signature: "fixture-signature",
    });
  } finally {
    copy.close();
  }
});

it.skipIf(process.platform === "win32")("OZ-C009 迁移不跟随悬空、循环或相对链接", async () => {
  const context = await runtime();
  const target = await temp();
  const workspace = (base: string) => join(base, ".openzwork", "workspace", "default");
  const from = workspace(context.home),
    to = workspace(target);
  await mkdir(from, { recursive: true });
  await symlink(join(from, "missing"), join(from, "broken"));
  await symlink(join(from, "loop"), join(from, "loop"));
  await symlink("missing", join(from, "relative"));
  await context.copyDataDirectory(context.home, target);
  expect(await readlink(join(to, "broken"))).toBe(join(to, "missing"));
  expect(await readlink(join(to, "loop"))).toBe(join(to, "loop"));
  expect(await readlink(join(to, "relative"))).toBe("missing");
});

it("OZ-C009 请教历史随根迁移，保留正文、原请求顺序和远端身份", async () => {
  const context = await runtime();
  const target = await temp();
  const workspace = (base: string) => join(base, ".openzwork", "workspace", "default");
  const from = workspace(context.home),
    to = workspace(target);
  const dbPath = (base: string) => join(base, ".openzwork", "v2", "zbot.sqlite");
  const db = new DatabaseSync(dbPath(context.home));
  const key = (path: string, id: string) => JSON.stringify(["host", path, id]);
  const digest = (path: string) =>
    createHash("sha256")
      .update(JSON.stringify([key(path, "q"), from, ["core", key(path, "a")]]))
      .digest("hex");
  const ref = (sessionId: string) => ({ sessionId, workspacePath: from, sourceServerId: "host" });
  const record = {
    origin: { session: ref("q") },
    question: from,
    replies: [
      { kind: "session", session: ref("a"), answer: from },
      { kind: "core", session: { ...ref("c"), workspaceIdentity: "remote" } },
    ],
  };
  try {
    db.exec("CREATE TABLE zbot_discussions (origin TEXT, fingerprint TEXT, record TEXT)");
    db.prepare("INSERT INTO zbot_discussions VALUES(?,?,?)").run(
      key(from, "q"),
      digest(from),
      JSON.stringify(record),
    );
  } finally {
    db.close();
  }
  await context.copyDataDirectory(context.home, target);
  const copy = new DatabaseSync(dbPath(target), { readOnly: true });
  try {
    const row = copy.prepare("SELECT * FROM zbot_discussions").get()!;
    expect(row.origin).toBe(key(to, "q"));
    expect(row.fingerprint).toBe(digest(to));
    const moved = JSON.parse(String(row.record));
    expect(moved.origin.session.workspacePath).toBe(to);
    expect(moved.replies[0]).toMatchObject({ session: { workspacePath: to }, answer: from });
    expect(moved.replies[1]).toEqual(record.replies[1]);
    expect(moved.question).toBe(from);
  } finally {
    copy.close();
  }
});
