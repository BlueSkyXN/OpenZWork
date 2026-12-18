import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
