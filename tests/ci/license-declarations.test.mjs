// OZ-C010：守住已有声明和上游许可原文，防止同步或打包维护时误替换、遗漏。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { readWorkspaceProductionGraph } from "../../scripts/third-party-npm.mjs";

const root = new URL("../../", import.meta.url);
const text = async (path) => (await readFile(new URL(path, root), "utf8")).replace(/\r\n/g, "\n");

test("发行声明保留当前 GPL-3.0 全文、上游 Apache 原文和声明入口", async () => {
  const [license, apache, notice, ledger] = await Promise.all([
    text("LICENSE"),
    text("LICENSE.Apache-2.0.txt"),
    text("NOTICE.md"),
    text("docs/openzwork/ledger.yaml"),
  ]);
  const { stdout } = await promisify(execFile)(
    "git",
    ["show", `${parse(ledger).upstream.commit}:LICENSE`],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(apache, stdout.replace(/\r\n/g, "\n"), "上游许可变化时先复核保留原文与分支声明");
  assert.equal(
    createHash("sha256").update(license).digest("hex"),
    "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986",
    "根 LICENSE 应保持已声明的 GPL-3.0 全文",
  );
  for (const path of ["LICENSE", "LICENSE.Apache-2.0.txt", "THIRD-PARTY-NOTICES.md"])
    assert.ok(notice.includes(`](${path})`), `NOTICE 缺少声明入口：${path}`);
});

test("react-remove-scroll-bar 2.3.8 随发行声明保留发布方明确授权的原文", async (t) => {
  const id = "react-remove-scroll-bar@2.3.8";
  const inventory = JSON.parse(await text("third-party/inventory.json"));
  const pkg = inventory.packages.find((item) => `${item.name}@${item.version}` === id);
  const override = JSON.parse(await text("third-party/npm-overrides.json")).find(
    (item) => item.package === id,
  );
  if (!pkg && !override) {
    // 两份登记同时被删时，先核对精确版本确已退出，避免把漏登误判为升级。
    if (parse(await text("pnpm-lock.yaml")).packages[id]) {
      const { required } = await readWorkspaceProductionGraph(fileURLToPath(root));
      assert.ok(!required.has(id), `${id} 仍在生产图内，需恢复原文和登记`);
    }
    return t.skip(`${id} 已退出生产依赖图`);
  }

  const sha256 = "a79aae0c0f21990d9d963bb3c5a79cdcea9a46f8523ba55c58d7fe776b6ebc84";
  const source =
    "https://github.com/theKashey/react-remove-scroll-bar/blob/40feef13e0eb9df430e0e425c5664de93dc2750b/LICENSE";
  assert.equal(
    override?.reviewEvidence?.authorizationUrl,
    "https://github.com/theKashey/react-remove-scroll-bar/issues/98#issuecomment-7572704424",
  );
  assert.equal(override.source, source);
  assert.equal(override.sha256, sha256);
  assert.equal(override.file, `third-party/upstream/${sha256}.txt`);
  const bytes = await readFile(new URL(override.file, root));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  assert.ok(pkg?.notices.some((notice) => notice.member === source && notice.sha256 === sha256));
  assert.ok(!inventory.reviewRequired.some((item) => item.id === id));
  const notices = await readFile(new URL("THIRD-PARTY-NOTICES.md", root), "utf8");
  const section = notices.split(`### Notice ${sha256}\n`)[1]?.split("\n### Notice ")[0];
  assert.ok(section?.includes(`- ${id}: ${source}`));
  assert.ok(section.includes(bytes.toString("utf8")));
});
