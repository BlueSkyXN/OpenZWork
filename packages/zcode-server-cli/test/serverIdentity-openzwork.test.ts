import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DataRootLock } from "../src/runtime/lock.js";
import { resolveCanonicalServerLayout } from "../src/runtime/paths.js";
import { runServerCli } from "../src/cli.js";

it.each([false, true])(
  "OZ-C001 · 卸载首问区分交互与自动化，第二次确认可取消（JSON=%s）",
  async (json) => {
    const dir = await mkdtemp(join(tmpdir(), "oz-server-identity-"));
    const prompts: string[] = [];
    let stdout = "",
      stderr = "";
    try {
      const args = ["uninstall", "--server-root", join(dir, ".openzwork", "server")];
      if (json) args.push("--json");
      const result = await runServerCli(args, {
        stdout: {
          write: (text) => {
            stdout += text;
          },
        },
        stderr: {
          write: (text) => {
            stderr += text;
          },
        },
        confirm: async (prompt) => {
          prompts.push(prompt);
          return prompts.length === 1 ? "DELETE" : "cancel";
        },
      });
      expect(prompts).toEqual([
        json
          ? "Type DELETE to uninstall ZCode Server: "
          : "Type DELETE to uninstall OpenZWork Server: ",
        "Type DELETE again to confirm: ",
      ]);
      expect(result).toBe(1);
      if (json) expect(JSON.parse(stdout)).toMatchObject({ ok: false });
      else expect(stderr).toContain("Uninstall cancelled");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each([false, true])("OZ-C001 · 更新冲突和缺失发布源仅调整人工提示（JSON=%s）", async (json) => {
  const dir = await mkdtemp(join(tmpdir(), "oz-server-errors-"));
  const root = join(dir, ".openzwork", "server");
  const lock = new DataRootLock((await resolveCanonicalServerLayout(root)).updateLockFile);
  const check = async (command: string, expected: string) => {
    let stdout = "",
      stderr = "";
    const result = await runServerCli(
      [command, "--server-root", root, "--force", ...(json ? ["--json"] : [])],
      {
        stdout: {
          write: (s) => {
            stdout += s;
          },
        },
        stderr: {
          write: (s) => {
            stderr += s;
          },
        },
        confirm: async () => "cancel",
      },
    );
    expect(result).toBe(1);
    if (json) {
      expect(JSON.parse(stdout)).toEqual({ ok: false, error: expected });
      expect(stderr).toBe("");
    } else {
      expect(stderr.trim()).toBe(expected.replace("ZCode Server", "OpenZWork Server"));
      expect(stdout).toBe("");
    }
  };
  vi.stubEnv("ZCODE_SERVER_RELEASE_MANIFEST_URL", "");
  try {
    await lock.acquire();
    try {
      await check("update", "Another ZCode Server update is already running");
      await check("restart", "A ZCode Server update is already running");
      await check("uninstall", "A ZCode Server update is already running");
    } finally {
      await lock.release();
    }
    await check(
      "update",
      "ZCode Server release source is not configured and no offline pending release is available",
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  [
    "ZCode Server ownership marker is invalid: /tmp/ZCode Server/app",
    "OpenZWork Server ownership marker is invalid: /tmp/ZCode Server/app",
  ],
  [
    "Downgrading ZCode Server from 4.2 to 4.1 requires --allow-downgrade",
    "Downgrading OpenZWork Server from 4.2 to 4.1 requires --allow-downgrade",
  ],
  [
    "Remote returned: ZCode Server ownership marker is invalid",
    "Remote returned: ZCode Server ownership marker is invalid",
  ],
])("OZ-C001 · 保留错误中的路径和外部诊断 %s", async (message, expected) => {
  let output = "";
  const code = await runServerCli(["test-delegate"], {
    legacyDelegate: async () => {
      throw new Error(message);
    },
    stderr: {
      write: (text) => {
        output += text;
      },
    },
  });
  expect(code).toBe(1);
  expect(output.trim()).toBe(expected);
});
