import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { bundledSkillPackRequiredPaths } from "../apps/zcode-cli/packages/cli/scripts/sea-bundled-skill-assets.mjs";

const execute = promisify(execFile);
const archive = process.argv[2];
assert.ok(
  archive,
  "Usage: node scripts/zcode-distribution-skills-smoke.mjs <archive> [install.sh]",
);
const fixture = await realpath(await mkdtemp(join(tmpdir(), "ozw-release-skills-")));
const workspace = join(fixture, "workspace");
const home = join(fixture, "home");
const sourceRoot = resolve(import.meta.dirname, "../apps/zcode-cli/packages/bundled-skills");
const env = {
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: home,
  USERPROFILE: home,
  NODE_PATH: "",
  NODE_OPTIONS: "",
};
try {
  await mkdir(workspace);
  await mkdir(home);
  await execute("tar", ["-xzf", resolve(archive), "-C", fixture]);
  async function inspect(packageRoot) {
    const runner = join(packageRoot, "bin/zcode.mjs");
    const listed = JSON.parse(
      (
        await execute(process.execPath, [runner, "--json", "skills", "list"], {
          cwd: workspace,
          env,
        })
      ).stdout,
    );
    assert.ok(
      listed.skills.some(
        (skill) => skill.name === "dynamic-workflows" && skill.source === "bundled",
      ),
    );
    const inspected = JSON.parse(
      (
        await execute(
          process.execPath,
          [runner, "--json", "skills", "inspect", "dynamic-workflows"],
          { cwd: workspace, env },
        )
      ).stdout,
    );
    assert.equal(inspected.skill.metadata.source, "bundled");
    assert.match(inspected.skill.content, /CreateWorkflow/);
    for (const path of bundledSkillPackRequiredPaths) {
      assert.deepEqual(
        await readFile(join(packageRoot, "agent/packages/bundled-skills", path)),
        await readFile(join(sourceRoot, path)),
      );
    }
    // OpenZWork(OZ-C001)：空 PATH 排除本机其他 CLI。走 current 链接时也必须真的运行验证。
    const validator = join(
      packageRoot,
      "agent/packages/plugin-creator-plugin/skills/plugin-creator/scripts/validate-plugin.mjs",
    );
    const plugin = join(workspace, "example");
    const manifest = join(plugin, ".zcode-plugin/plugin.json");
    await mkdir(join(plugin, ".zcode-plugin"), { recursive: true });
    const validate = () =>
      execute(process.execPath, [validator, plugin], {
        cwd: workspace,
        env: { ...env, PATH: workspace },
      });
    await writeFile(
      manifest,
      JSON.stringify({ name: "example", version: "1.0.0", description: "Example plugin." }),
    );
    assert.match((await validate()).stdout, /Plugin manifest is valid/);
    await writeFile(manifest, JSON.stringify({ name: 123, version: 1 }));
    await assert.rejects(validate(), /Plugin manifest is invalid/);
    await rm(plugin, { recursive: true });
    // OpenZWork(OZ-C001)：确认随包说明给出的命令能被本包实际解析并启用对应插件。
    for (const name of ["restore-legacy-sessions", "android-emulator", "ios-simulator"]) {
      const id = name + "@zcode-plugins-official";
      const readme = await readFile(
        join(packageRoot, "agent/packages", name + "-plugin", "README.md"),
        "utf8",
      );
      const command = readme.split(/\r?\n/).find((line) => line.startsWith("openzwork "));
      assert.equal(command, "openzwork plugins enable " + id);
      await execute(process.execPath, [runner, "plugins", "enable", id], { cwd: workspace, env });
      const config = JSON.parse(await readFile(join(home, ".openzwork/cli/config.json"), "utf8"));
      assert.equal(config.plugins.enabledPlugins[id], true);
    }
    return {
      source: inspected.skill.metadata.source,
      bytesRead: inspected.skill.bytesRead,
      pluginValidation: "passed",
    };
  }
  const unpacked = await inspect(join(fixture, "zcode"));
  let installed;
  if (process.argv[3]) {
    const installer = resolve(process.argv[3]);
    const distRoot = resolve(installer, "..");
    await execute("/bin/sh", [installer], {
      cwd: workspace,
      env: { ...env, ZCODE_DIST_BASE_URL: pathToFileURL(distRoot).href },
    });
    const bin = join(home, ".local/bin");
    await assert.rejects(readFile(join(bin, "zcode")), { code: "ENOENT" });
    const version = (
      await execute(join(bin, "openzwork"), ["--version"], { cwd: workspace, env })
    ).stdout.trim();
    const manifest = JSON.parse(
      await readFile(join(home, ".openzwork/runtime/current/package.json"), "utf8"),
    );
    assert.equal(version, manifest.version);
    installed = await inspect(join(home, ".openzwork/runtime/current"));
  }
  console.log(
    JSON.stringify({
      archive: resolve(archive),
      isolated: true,
      unpacked,
      installed,
      modelRequests: 0,
    }),
  );
} finally {
  await rm(fixture, { recursive: true, force: true });
}
