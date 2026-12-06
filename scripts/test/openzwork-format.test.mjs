// OpenZWork 格式化入口（.agents/skills/openzwork-maintenance/scripts/format.mjs）的回归。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatOwnFiles,
  selectFormatFiles,
} from "../../.agents/skills/openzwork-maintenance/scripts/format.mjs";
import { fixture } from "./openzwork-maintenance-fixture.mjs";

test("格式化只选择自有文件，保留上游原文、修改、改名、保留和移动文件", async () => {
  const repo = fixture();
  repo.git("mv", "src/keep.ts", "src/renamed.ts");
  repo.write("src/new file.ts", "export const fresh=1\n");
  repo.write(".gitignore", "local/\n");
  repo.write("local/ignored.ts", "export const ignored=1\n");
  repo.write("src/gone.ts", "export const resurrected=1\n");
  const files = await selectFormatFiles(repo.dir, ["src", "docs"]);
  assert.ok(files.includes("src/new file.ts"));
  assert.ok(files.includes("src/ours.ts"));
  assert.ok(files.includes("docs/b-openzwork.md"));
  for (const path of [
    "src/renamed.ts",
    "src/gone.ts",
    "src/home.ts",
    "src/fmt.ts",
    "docs/a.md",
    "docs/old.md",
    "local/ignored.ts",
  ])
    assert.ok(!files.includes(path), path);
  assert.deepEqual(await selectFormatFiles(repo.dir, ["src/**/*.ts", "!src/ours.test.ts"]), [
    "src/new file.ts",
    "src/ours.ts",
  ]);
  await assert.rejects(selectFormatFiles(repo.dir, ["src/home.ts"]), /上游文件/);
});

test("格式化空范围不启动工具，检查模式与错误状态透传", async () => {
  const repo = fixture();
  let called = false;
  const formatter = async (_repo, files, mode) => {
    called = true;
    assert.deepEqual(files, ["src/ours.ts"]);
    assert.equal(mode, "check");
    return 1;
  };
  assert.deepEqual(await formatOwnFiles(repo.dir, { selectors: ["!**"], formatter }), {
    files: [],
    code: 0,
  });
  assert.equal(called, false);
  assert.equal(
    (await formatOwnFiles(repo.dir, { selectors: ["src/ours.ts"], mode: "check", formatter })).code,
    1,
  );
  assert.equal(called, true);
});

test("子目录带自己的 oxfmt 配置时，按该目录分组并传入相对路径", async () => {
  const repo = fixture();
  repo.write("tools/cli/.oxfmtrc.json", "{}\n");
  repo.write("tools/cli/src/own.ts", "export const own = 1;\n");
  const calls = [];
  const formatter = async (root, files, mode) => {
    calls.push([root, files, mode]);
    return root === repo.dir ? 0 : 1;
  };
  const result = await formatOwnFiles(repo.dir, {
    selectors: ["src/ours.ts", "tools/cli/src"],
    mode: "check",
    formatter,
  });
  assert.deepEqual(result, { files: ["src/ours.ts", "tools/cli/src/own.ts"], code: 1 });
  assert.deepEqual(calls, [
    [repo.dir, ["src/ours.ts"], "check"],
    [join(repo.dir, "tools/cli"), ["src/own.ts"], "check"],
  ]);
});

// 上游根目录的 .prettierignore 忽略 apps/zcode-cli（它自带 oxfmt），曾让 fmt:check 对整个 CLI 子树返回 0。
test("根目录忽略的子目录仍由它自己的配置检查出排版错误", async () => {
  const repo = fixture();
  repo.write(".prettierignore", "tools/cli/\n");
  repo.write("tools/cli/.oxfmtrc.json", "{}\n");
  const options = { selectors: ["tools/cli/src"], mode: "check" };
  repo.write("tools/cli/src/own.ts", "export  const own=1\n");
  assert.equal((await formatOwnFiles(repo.dir, options)).code, 1);
  repo.write("tools/cli/src/own.ts", "export const own = 1;\n");
  assert.equal((await formatOwnFiles(repo.dir, options)).code, 0);
});

test("Windows 自动检出的 CRLF 不触发格式误报，检查仍发现排版错误且不写工作区", async () => {
  const repo = fixture();
  repo.git("config", "core.autocrlf", "true");
  repo.write(".oxfmtrc.json", JSON.stringify({ ignorePatterns: ["src/ignored.ts"] }));
  repo.write("src/ignored.ts", "invalid ???\r\n");
  const options = { selectors: ["src/ours.ts", "src/ignored.ts"], mode: "check" };
  const formatted = "export const ours = 1;\r\n";
  repo.write("src/ours.ts", formatted);
  assert.equal((await formatOwnFiles(repo.dir, options)).code, 0);
  assert.equal(readFileSync(join(repo.dir, "src/ours.ts"), "utf8"), formatted);
  const unformatted = "export  const ours=1\r\n";
  repo.write("src/ours.ts", unformatted);
  assert.equal((await formatOwnFiles(repo.dir, options)).code, 1);
  assert.equal(readFileSync(join(repo.dir, "src/ours.ts"), "utf8"), unformatted);
  assert.equal(readFileSync(join(repo.dir, "src/ignored.ts"), "utf8"), "invalid ???\r\n");
});
