// OpenZWork 维护工具测试共用的临时仓库：两版上游快照加一版 OpenZWork 分支。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// 旧用户级根按片段拼出，避免本文件被净化门禁当作旧根残留。
const legacyRoot = ["~", ".zcode"].join("/");
const legacyHomeJoin = `join(homedir(), "${[".", "zcode"].join("")}")`;
// 上游的两个较长文件：big 每行带行尾空白（不符合替身格式化器的格式），plain 符合格式。
export const bigSource = Array.from(
  { length: 30 },
  (_, n) => `export const a${n} = ${n};   \n`,
).join("");
export const plainSource = Array.from(
  { length: 30 },
  (_, n) => `export const p${n} = ${n};\n`,
).join("");

export function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "openzwork-scan-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const remove = (path) => rmSync(join(dir, path));
  const edit = (path, from, to) => {
    const text = readFileSync(join(dir, path), "utf8");
    assert.ok(text.includes(from), `${path} 中找不到：${from}`);
    write(path, text.replace(from, to));
  };
  const commit = (message) => {
    // 强制加入：开发机的全局忽略规则可能包含 .agents/，夹具不能受本机配置影响。
    git("add", "-A", "--force");
    git("commit", "-q", "--no-verify", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.email", "scan-test@example.invalid");
  git("config", "user.name", "scan-test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  write("package.json", JSON.stringify({ version: "1.0.0" }));
  write("architecture-policy.yaml", "version: 1\nmodules:\n  - id: upstream\n    roots: [src]\n");
  write(".github/workflows/ci.yml", "jobs: {}\n");
  write("docs/a.md", "# A\n");
  write("docs/b.md", "# B\n");
  write("docs/old.md", "# Old\n");
  write("src/keep.ts", "export const keep = 1;\n");
  write("src/gone.ts", "export const gone = 1;\n");
  write("src/home.ts", `export const root = "${legacyRoot}/cli";\n`);
  write("src/fmt.ts", "export const fmt = 1;   \n");
  // 上游技能：一份文档和一个带用户级根的脚本。
  write("src/big.ts", bigSource);
  write("src/plain.ts", plainSource);
  write(".agents/skills/up/SKILL.md", "# Up\n");
  write(".agents/skills/up/scripts/run.mjs", `export const root = ${legacyHomeJoin};\n`);
  const v1 = commit("upstream 1.0.0");
  write("package.json", JSON.stringify({ version: "1.1.0" }));
  remove("docs/old.md");
  const v2 = commit("upstream 1.1.0");
  git("checkout", "-q", "-b", "fork");
  write("package.json", JSON.stringify({ version: "1.1.0+openzwork.1" }));
  write("src/keep.ts", "export const keep = 2;\n");
  remove("src/gone.ts");
  // 代码读取 docs/b-openzwork.md，对应登记表中的 role: tool。
  write("src/ours.ts", 'export const ours = 1;\nexport const doc = "docs/b-openzwork.md";\n');
  // OZ-F001 的保证：回归测试列入核心清单。
  write("src/ours.test.ts", "export {};\n");
  write(
    "tests/ci/core-tests.json",
    JSON.stringify({ version: 1, suites: [{ capability: "ours", files: ["src/ours.test.ts"] }] }),
  );
  write("docs/openzwork/upstream/v1.1.0-integration.md", "# 1.1.0 整合\n");
  write("docs/old.md", "# Old\n");
  write("src/home.ts", 'export const root = "~/.openzwork/cli";\n');
  write("src/fmt.ts", "export const fmt = 1;\n");
  // 上游文档保持原文，OpenZWork 版本另存为同目录的 -openzwork 文件。
  write("docs/b-openzwork.md", "# B\n\nOpenZWork 说明\n");
  write(
    "docs/openzwork/ledger.yaml",
    `version: 1
upstream:
  version: 1.1.0
  commit: ${v2}
entries:
  - id: OZ-F001
    kind: feature
    status: active
    title: 维护体系
    summary: 台账与工具。
    paths: ["src/ours.ts", "docs/openzwork/**", ".agents/skills/openzwork-maintenance/**", "tests/ci/core-tests.json"]
    hooks: ["src/keep.ts"]
    tests: ["src/ours.test.ts"]
    source: 测试
  - id: OZ-D001
    kind: drop
    status: active
    title: 裁剪
    summary: 移除 gone。
    paths: ["src/gone*.ts"]
    source: 测试
  - id: OZ-R001
    kind: retain
    status: active
    title: 保留
    summary: 上游已删、我方保留。
    paths: ["docs/old.md"]
    unguarded: 夹具：保留的文档没有测试。
    source: 测试
`,
  );
  write(
    "docs/openzwork/upstream-doc-variants.yaml",
    `version: 1\nvariants:\n  - upstream: docs/b.md\n    variant: docs/b-openzwork.md\n    role: tool\n    usedBy: [src/ours.ts]\n    kind: content\n    upstreamBlob: ${git("rev-parse", `${v2}:docs/b.md`)}\n`,
  );
  write(
    "docs/openzwork/README.md",
    "# 索引\n\n## 与上游的差异\n\n- OZ-F001、OZ-D001、OZ-R001\n\n## 维护\n",
  );
  const knowledge = ".agents/skills/openzwork-maintenance/knowledge";
  write(
    `${knowledge}/pitfalls.yaml`,
    `version: 1
kind: pitfall
entries:
  - id: OZK-PIT-001
    title: 示例
    when: 场景。
    do: 做法。
    why: 依据。
    evidence: ["PR #1", "src/ours.ts"]
    since: 2026-11-07
    checked: 1.1.0
    status: active
`,
  );
  write(`${knowledge}/diff.yaml`, "version: 1\nkind: diff\nentries: []\n");
  write(`${knowledge}/decisions.yaml`, "version: 1\nkind: decision\nentries: []\n");
  const fork = commit("openzwork");
  return { dir, git, write, remove, edit, commit, v1, v2, fork };
}
