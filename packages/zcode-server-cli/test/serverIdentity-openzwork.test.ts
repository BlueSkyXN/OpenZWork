import {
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
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DataRootLock } from "../src/runtime/lock.js";
import { resolveCanonicalServerLayout, resolveServerLayout } from "../src/runtime/paths.js";
import {
  ensureServerInstallOwnership,
  validateServerInstallOwnership,
} from "../src/runtime/installationOwnership.js";
import { writeStableLauncher } from "../src/runtime/stableLauncher.js";
import { createDaemonServiceDescriptor } from "../src/platform/serviceManager.js";
import { runServerCli } from "../src/cli.js";

it("OZ-C001 · 主目录和配置基目录的原版 Server 根不能由别名、共享标记或控制目录接管", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "oz-server-root-")));
  const home = join(dir, "user");
  const base = join(dir, "relocated");
  const kind = process.platform === "win32" ? "junction" : "dir";
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
  try {
    for (const root of [home, base]) {
      const original = join(root, ".zcode");
      const peer = join(original, "server");
      await expect(resolveCanonicalServerLayout(join(original, "..server"))).rejects.toThrow(
        /OpenZWork/,
      );
      let diagnostic = "";
      await runServerCli(["running-tasks", "--server-root", peer], {
        stderr: {
          write: (text) => {
            diagnostic += text;
            return true;
          },
        },
      });
      expect(diagnostic).toMatch(/OpenZWork/);
      const self = join(root, ".openzwork", "server");
      await mkdir(join(peer, "run"), { recursive: true });
      await mkdir(join(root, ".openzwork"));
      const record = JSON.stringify({
        product: "zcode-server",
        schemaVersion: 1,
        canonicalServerRoot: await realpath(peer),
        installationId: "4d1b4148-c6bd-4619-a010-497d02fa9315",
        installedAt: 0,
      });
      await writeFile(join(peer, "install.json"), record);
      await symlink(peer, self, kind);
      await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
      await expect(resolveCanonicalServerLayout(peer)).rejects.toThrow(/OpenZWork/);
      await expect(validateServerInstallOwnership(resolveServerLayout(self))).rejects.toThrow(
        /OpenZWork/,
      );
      await expect(ensureServerInstallOwnership(resolveServerLayout(self))).rejects.toThrow(
        /OpenZWork/,
      );
      const prompts: string[] = [];
      let stderr = "";
      const code = await runServerCli(["uninstall", "--server-root", self], {
        stderr: {
          write: (text) => {
            stderr += text;
          },
        },
        confirm: async (prompt) => {
          prompts.push(prompt);
          return "cancel";
        },
      });
      expect(code).toBe(1);
      expect(stderr).toMatch(/OpenZWork/);
      expect(prompts).toEqual([]);
      await rm(self);
      await mkdir(self);
      await symlink(join(peer, "run"), join(self, "run"), kind);
      await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
      expect(await readFile(join(peer, "install.json"), "utf8")).toBe(record);
      expect(await readdir(join(peer, "run"))).toEqual([]);
      await rm(join(self, "run"));
      if (process.platform !== "win32") {
        const peerSocket = join(peer, "run/control.sock");
        const ownSocket = join(self, "run/control.sock");
        await mkdir(join(self, "run"));
        await writeFile(peerSocket, "peer");
        await symlink(peerSocket, ownSocket);
        await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
        await rm(ownSocket);
        await rm(peerSocket);
        await symlink(ownSocket, peerSocket);
        await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
        await writeFile(ownSocket, "own");
        await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
      }
      await rm(peer, { recursive: true });
      await symlink(self, peer, kind);
      await expect(resolveCanonicalServerLayout(self)).rejects.toThrow(/OpenZWork/);
    }
    const custom = join(dir, "separate");
    const alias = join(dir, "alias");
    const own = await resolveCanonicalServerLayout(custom);
    await ensureServerInstallOwnership(own);
    await symlink(custom, alias, kind);
    expect((await resolveCanonicalServerLayout(alias)).controlEndpoint).toBe(own.controlEndpoint);
    expect((await validateServerInstallOwnership(own)).product).toBe("zcode-server");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("OZ-C001 · 启动器和服务说明显示本产品，服务 ID 和入口文件名不变", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oz-launcher-"));
  try {
    const layout = await resolveCanonicalServerLayout(dir);
    for (const platform of ["linux", "win32"] as const) {
      const file = await writeStableLauncher(layout, platform);
      expect(file).toBe(join(layout.stableBinDir, platform === "win32" ? "zcode.cmd" : "zcode"));
      const source = await readFile(file, "utf8");
      expect(source).toContain("No current OpenZWork Server release");
      expect(source).toContain("Invalid current OpenZWork Server release");
    }
    const service = createDaemonServiceDescriptor({ layout, platform: "linux" });
    expect(service.name).toMatch(/^com\.zhipu\.zcode\.server\./);
    expect(service.content).toContain("Description=OpenZWork Server");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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

it.skipIf(process.platform !== "darwin")("OZ-C001 · 新建原版目录前按卷判定大小写别名", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "oz-case-")));
  vi.stubEnv("HOME", home);
  try {
    await mkdir(join(home, "probe"));
    const insensitive = await realpath(join(home, "PROBE")).then(
      () => true,
      () => false,
    );
    const result = resolveCanonicalServerLayout(join(home, ".Zcode", "server"));
    if (insensitive) await expect(result).rejects.toThrow(/OpenZWork/);
    else await expect(result).resolves.toBeDefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "OZ-C001 · 悬空目标先经过目录别名再回退时按真实位置检查 Server",
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "oz-server-alias-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("ZCODE_DATA_BASE_DIR", home);
    try {
      const target = join(home, ".openzwork", "server");
      await mkdir(join(home, ".zcode"));
      await mkdir(join(home, ".openzwork", "nested"), { recursive: true });
      await symlink(".openzwork/nested", join(home, "alias"));
      await symlink("../alias/../server", join(home, ".zcode", "server"));
      await expect(resolveCanonicalServerLayout(target)).rejects.toThrow(/OpenZWork/);
      await expect(resolveCanonicalServerLayout(join(home, "server"))).resolves.toBeDefined();
      await mkdir(target);
      expect(await realpath(join(home, ".zcode", "server"))).toBe(target);
      await expect(resolveCanonicalServerLayout(target)).rejects.toThrow(/OpenZWork/);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "OZ-C001 · 原版根是目录链接时按实际父目录解析相对悬空链接",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "oz-server-nested-")));
    const home = join(root, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("ZCODE_DATA_BASE_DIR", home);
    try {
      await mkdir(home);
      const legacy = join(root, "other", "legacy");
      await mkdir(legacy, { recursive: true });
      await symlink(legacy, join(home, ".zcode"));
      await symlink("../future-server", join(legacy, "server"));
      await expect(
        resolveCanonicalServerLayout(join(root, "other", "future-server")),
      ).rejects.toThrow(/OpenZWork/);
      await expect(
        resolveCanonicalServerLayout(join(home, "future-server")),
      ).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
