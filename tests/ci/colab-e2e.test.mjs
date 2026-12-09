import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Colab 旁路的计划、证据、恢复和 A/B 判定（离线）", () => {
  const script = fileURLToPath(new URL("./colab_e2e_offline.py", import.meta.url));
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(python, ["-B", script], {
    encoding: "utf8",
    timeout: 90000,
    // Windows CI 的重定向管道默认使用本地代码页，JSON 和中文用例回执统一走 UTF-8。
    env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
