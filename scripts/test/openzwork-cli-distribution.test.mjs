import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { finished } from "node:stream/promises";
import { test } from "node:test";
import {
  stagePlatformPty,
  verifyPlatformRuntime,
} from "../zcode-distribution/platform-archive-openzwork.mjs";
import {
  closeSmokeWebSocket,
  copyRuntimeNodeModules,
  didTuiExitSuccessfully,
  isFirstRunTuiReady,
  shouldSkipSmokeCleanup,
  stageOfficialPlugins,
  tarCreateArgs,
  tarExtractArgs,
  tarSupportsForceLocal,
  withSmokeTimeout,
} from "../zcode-distribution/assets.mjs";
import { officialSeaPlugins } from "../../apps/zcode-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), "oz-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, path, text = "") {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

// OW-P101：用 HTTP 正式入口和发行复制逻辑，防止仓库的提升依赖掩盖缺包或版本冲突。
test("独立 Web 从包内动态加载飞书 SDK，SDK 和 Server 分别使用锁定的 Axios", async (t) => {
  const root = await realpath(await temp(t));
  const server = join(root, "server");
  const entry = join(server, "entry-http.js");
  const packages = join(import.meta.dirname, "../../packages");
  const run = promisify(execFile);
  await write(root, "package.json", JSON.stringify({ type: "module" }));
  // 只重定向输出，跳过写入工作区 dist 的声明文件钩子。
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { build } from "tsup";
       import config from "./tsup.config.ts";
       await build({ ...config, config: false, onSuccess: undefined, outDir: process.argv[1] });`,
      server,
    ],
    { cwd: join(packages, "server") },
  );
  const http = await readFile(entry, "utf8");
  assert.ok(http.includes('import("@larksuiteoapi/node-sdk")'), "HTTP 必须保留 SDK 裸导入");
  // OW-P101：检查型 CI 用 --ignore-scripts 安装，Linux 没有编译出的 pty.node。
  // 走发行脚本的通用依赖复制路径，平台 PTY 文件由下方专项用例验证。
  await copyRuntimeNodeModules(root);

  const manifest = async (file) => JSON.parse(await readFile(file, "utf8"));
  const checked = new Set();
  async function checkDependency(name, source, staged) {
    const expected = findPackageJSON(name, source);
    const actual = findPackageJSON(name, staged);
    assert.ok(actual.startsWith(root + sep), `${name} 解析到了发行包外`);
    const pkg = await manifest(expected);
    assert.equal((await manifest(actual)).version, pkg.version, name);
    if (checked.has(actual)) return;
    checked.add(actual);
    for (const child of Object.keys(pkg.dependencies ?? {})) {
      await checkDependency(child, expected, actual);
    }
  }
  const sdk = "@larksuiteoapi/node-sdk";
  await checkDependency(sdk, join(packages, "services/package.json"), entry);
  assert.equal((await manifest(findPackageJSON(sdk, entry))).version, "1.74.0");
  // 在独立进程中只执行 SDK 导入，从模块缓存确认它实际加载了自己的 Axios。
  await run(
    process.execPath,
    [
      "--no-global-search-paths",
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
       import { createRequire } from "node:module";
       const server = createRequire(import.meta.url);
       const sdk = await import("@larksuiteoapi/node-sdk");
       assert.equal(typeof sdk.EventDispatcher, "function");
       assert.equal(typeof sdk.WSClient, "function");
       const fromSdk = createRequire(server.resolve("@larksuiteoapi/node-sdk"));
       assert.equal(server.cache[fromSdk.resolve("axios")].exports.VERSION, "1.21.1");
       assert.equal(server("axios/package.json").version, "1.13.6");
       assert.equal(server.cache[server.resolve("axios")], undefined);`,
    ],
    { cwd: server, env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" } },
  );
});

test("OZ-C001 · 首启输入框早于模型检测出现时继续等待配置指引", () => {
  const prompt = "OpenZWork 4.2.0 Starting… Type a prompt";
  assert.equal(isFirstRunTuiReady(prompt), false);
  assert.equal(isFirstRunTuiReady(prompt + " No available models."), false);
  assert.equal(isFirstRunTuiReady(prompt + " No available models. See openzwork --help"), true);
});

test("platform archives use matching Linux PTY, keep Windows runtime files and omit build objects", async (t) => {
  const root = await temp(t);
  const source = join(root, "source");
  await write(source, "package.json", "{}");
  await write(source, "LICENSE", "license");
  await write(source, "lib/index.js");
  await write(source, "build/Release/pty.node", "official-linux-module");
  await write(source, "build/Release/obj/foo.o");
  await write(source, "prebuilds/win32-x64/conpty.node", "windows-module");
  await write(source, "prebuilds/win32-x64/conpty.pdb");
  await write(source, "prebuilds/win32-x64/conpty/conpty.dll");
  for (const target of ["linux-x64", "win32-x64"]) {
    const destination = join(root, target);
    await stagePlatformPty(source, destination, target);
    assert.deepEqual(await readdir(join(destination, "prebuilds")), [target]);
    assert.ok(!(await readdir(destination)).includes("build"));
  }
  assert.equal(
    await readFile(join(root, "linux-x64/prebuilds/linux-x64/pty.node"), "utf8"),
    "official-linux-module",
  );
  const windows = join(root, "win32-x64/prebuilds/win32-x64");
  assert.deepEqual((await readdir(windows)).sort(), ["conpty", "conpty.node"]);
  await readFile(join(windows, "conpty/conpty.dll"));
});

test("CLI tar commands follow the selected Windows tar implementation", async () => {
  const tarball = "D:\\a\\OpenZWork\\zcode-1.2.3.tar.gz";
  const packageParent = "D:\\a\\OpenZWork\\.work";
  const windows = { platform: "win32" };
  const createArgs = tarCreateArgs({
    tarball,
    packageParent,
    packageDirName: "zcode",
    forceLocal: true,
    ...windows,
  });
  const extractArgs = tarExtractArgs({ archive: tarball, forceLocal: true, ...windows });

  for (const args of [createArgs, extractArgs]) {
    assert.equal(args[0], "--force-local");
    assert.ok(args.includes(tarball));
    if (args === createArgs) assert.ok(args.includes(packageParent));
  }

  assert.equal(
    tarCreateArgs({
      tarball,
      packageParent,
      packageDirName: "zcode",
      forceLocal: false,
      ...windows,
    }).includes("--force-local"),
    false,
  );
  assert.equal(
    tarExtractArgs({ archive: tarball, forceLocal: false, ...windows }).includes("--force-local"),
    false,
  );
  assert.equal(
    await tarSupportsForceLocal({
      platform: "win32",
      execVersion: async () => ({ stdout: "tar (GNU tar) 1.35\n" }),
    }),
    true,
  );
  assert.equal(
    await tarSupportsForceLocal({
      platform: "win32",
      execVersion: async () => ({ stdout: "bsdtar 3.7\n" }),
    }),
    false,
  );
});

test("CLI smoke skips cleanup only after Windows loads ConPTY", () => {
  assert.equal(shouldSkipSmokeCleanup({ platform: "win32", conptyLoaded: false }), false);
  assert.equal(shouldSkipSmokeCleanup({ platform: "win32", conptyLoaded: true }), true);
  assert.equal(shouldSkipSmokeCleanup({ platform: "linux", conptyLoaded: true }), false);
  assert.equal(shouldSkipSmokeCleanup({ platform: "darwin", conptyLoaded: true }), false);
});

test("CLI smoke accepts a ConPTY exit without a numeric exit code", () => {
  assert.equal(didTuiExitSuccessfully({ exitCode: 0 }, "win32"), true);
  assert.equal(didTuiExitSuccessfully({ exitCode: undefined }, "win32"), true);
  assert.equal(didTuiExitSuccessfully({ exitCode: 1 }, "win32"), false);
  assert.equal(didTuiExitSuccessfully({ exitCode: undefined }, "darwin"), false);
  assert.equal(didTuiExitSuccessfully(undefined, "win32"), false);
});

test("CLI smoke WebSocket close falls back to terminating a stalled client", async () => {
  const createSocket = (terminateCloses) => {
    const socket = new EventEmitter();
    socket.close = () => {
      if (terminateCloses) socket.emit("close");
    };
    socket.terminate = () => {
      socket.emit("close");
    };
    return socket;
  };

  await closeSmokeWebSocket(createSocket(true), 20);
  await closeSmokeWebSocket(createSocket(false), 20);
});

test("CLI smoke timeout reports the stalled stage", async () => {
  await assert.rejects(
    withSmokeTimeout(new Promise(() => {}), "stalled stage", 10, () => "diagnostic"),
    /stalled stage timed out:\ndiagnostic/u,
  );
  assert.equal(await withSmokeTimeout(Promise.resolve("done"), "fast stage", 10), "done");
});

test("archive verifier distinguishes required TUI FFI and keyring binding from removed plugins", async (t) => {
  const root = await temp(t);
  for (const path of [
    "openzwork",
    "openzwork.cmd",
    "agent/node_modules/@mbears/opentui-core-linux-x64/libopentui.so",
    "agent/node_modules/@napi-rs/keyring/index.js",
    "agent/node_modules/@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node",
    "agent/node_modules/koffi/build/koffi/linux_x64/koffi.node",
    "agent/node_modules/unsafe-pointer/prebuilds/linux-x64/unsafe-pointer.glibc.node",
    "node_modules/node-pty/prebuilds/linux-x64/pty.node",
  ])
    await write(root, path);
  assert.deepEqual(await verifyPlatformRuntime(root, "linux-x64"), []);
  await write(root, "zcode");
  await write(root, "zcode.cmd");
  const extra = await verifyPlatformRuntime(root, "linux-x64");
  assert.equal(extra.filter((error) => error.includes("Unexpected CLI launcher")).length, 2);
  await write(root, "agent/node_modules/@zcode/zcode-cua-plugin/package.json");
  await write(root, "agent/packages/zcode-site-plugin/package.json");
  await write(root, "agent/node_modules/@napi-rs/keyring-darwin-arm64/keyring.darwin-arm64.node");
  await write(root, "agent/node_modules/@mbears/opentui-core-win32-x64/opentui.dll");
  await write(root, "node_modules/node-pty/build/Release/obj/foo.o");
  const errors = (await verifyPlatformRuntime(root, "linux-x64")).join("\n");
  assert.match(errors, /zcode-cua-plugin/);
  assert.match(errors, /zcode-site-plugin/);
  assert.match(errors, /keyring-darwin-arm64/);
  assert.match(errors, /opentui-core-win32-x64/);
  assert.match(errors, /node-pty[/\\]build/);
});

test("stageOfficialPlugins stages all retained official plugins and node-repl-host without stripped plugins", async (t) => {
  const root = await temp(t);
  const cliRoot = join(root, "cli");
  const packageRoot = join(root, "pkg");
  for (const plugin of officialSeaPlugins) {
    const pluginRoot = join(cliRoot, plugin.rootPath);
    await write(pluginRoot, ".zcode-plugin/plugin.json", JSON.stringify({ name: plugin.name }));
    await write(pluginRoot, "package.json", JSON.stringify({ name: plugin.packageName }));
    await write(pluginRoot, "node_modules/ignored/index.js", "ignored");
    if (["restore-legacy-sessions", "ios-simulator", "android-emulator"].includes(plugin.name)) {
      const original = new URL("../../apps/zcode-cli/" + plugin.rootPath + "/", import.meta.url);
      await cp(new URL("README.md", original), join(pluginRoot, "README.md"));
      await cp(
        new URL(".zcode-plugin/plugin.json", original),
        join(pluginRoot, ".zcode-plugin/plugin.json"),
      );
      if (plugin.name === "restore-legacy-sessions") {
        await cp(new URL("skills", original), join(pluginRoot, "skills"), { recursive: true });
      }
    }
    if (plugin.name === "plugin-creator") {
      await cp(
        new URL("../../apps/zcode-cli/packages/plugin-creator-plugin/skills", import.meta.url),
        join(pluginRoot, "skills"),
        { recursive: true },
      );
    }
    const required = [
      ...(plugin.requiresRuntime !== false
        ? (plugin.requiredRuntimePaths ?? ["dist/mcp/server.js"])
        : []),
      ...(plugin.requiredSeedPaths ?? []),
    ];
    for (const relPath of required) {
      await write(pluginRoot, relPath, "asset");
    }
  }
  await stageOfficialPlugins(packageRoot, cliRoot);
  const stagedPackages = (await readdir(join(packageRoot, "agent/packages"))).sort();
  assert.equal(stagedPackages.length, 15);
  assert.ok(stagedPackages.includes("zbot-plugin"));
  await verifyCreatorCommand(root, packageRoot);
  for (const name of ["restore-legacy-sessions", "ios-simulator", "android-emulator"]) {
    const readme = await readFile(
      join(packageRoot, "agent/packages", name + "-plugin", "README.md"),
      "utf8",
    );
    assert.doesNotMatch(readme, /^zcode /m);
    assert.equal(
      readme.split(/\r?\n/).find((line) => line.startsWith("openzwork ")),
      "openzwork plugins enable " + name + "@zcode-plugins-official",
    );
    assert.doesNotMatch(readme, /--plugin-dir/);
    const manifest = JSON.parse(
      await readFile(
        join(packageRoot, "agent/packages", name + "-plugin", ".zcode-plugin/plugin.json"),
        "utf8",
      ),
    );
    assert.equal(manifest.name, name);
    assert.match(manifest.description, /OpenZWork/);
    if (name === "restore-legacy-sessions")
      assert.match(manifest.description, /ACP-era ZCode sessions/);
  }
  for (const file of ["workspace-hook.js"]) {
    assert.equal(
      await readFile(join(packageRoot, "agent/packages/zbot-plugin/dist", file), "utf8"),
      "asset",
    );
  }
  assert.ok(stagedPackages.includes("browser-use-plugin"));
  assert.ok(stagedPackages.includes("node-repl-host"));
  assert.ok(stagedPackages.includes("documents-plugin"));
  assert.ok(stagedPackages.includes("design-plugin"));
  assert.ok(!stagedPackages.includes("zcode-cua-plugin"));
  assert.ok(!stagedPackages.includes("zcode-site-plugin"));
  assert.ok(!stagedPackages.includes("image-search-plugin"));
  assert.equal(
    (await readdir(join(packageRoot, "agent/packages/browser-use-plugin"))).includes(
      "node_modules",
    ),
    false,
  );
});

// 直接运行随包脚本和缓存副本。外部 zcode 即使返回成功也必须能被识别。
async function verifyCreatorCommand(root, packageRoot) {
  const skill = join(packageRoot, "agent/packages/plugin-creator-plugin/skills/plugin-creator");
  const validator = join(skill, "scripts/validate-plugin.mjs");
  const plugin = join(root, "demo plugin");
  const cli = join(packageRoot, "agent/zcode.cjs");
  const explicit = join(root, "other CLI.mjs");
  await write(
    plugin,
    ".zcode-plugin/plugin.json",
    JSON.stringify({ name: "demo", version: "1.0.0" }),
  );
  await write(
    packageRoot,
    "agent/zcode.cjs",
    'console.log("package", JSON.stringify(process.argv.slice(2)))',
  );
  await write(root, "other CLI.mjs", 'console.log("override")');
  const env = { HOME: root, PATH: root };
  if (process.platform !== "win32") {
    for (const name of ["zcode", "openzwork"]) {
      await write(root, name, "#!/bin/sh\necho " + name + "\n");
      await chmod(join(root, name), 0o755);
    }
  }
  const run = async (file, overrides = {}, ...args) =>
    (
      await promisify(execFile)(process.execPath, [file, plugin, ...args], {
        env: { ...env, ...overrides },
      })
    ).stdout.trim();
  const own = "package " + JSON.stringify(["plugins", "validate", plugin]);
  assert.equal(await run(await realpath(validator), { OPENZWORK_CLI_ENTRY: explicit }), own);
  const current = join(root, "current");
  await symlink(packageRoot, current, process.platform === "win32" ? "junction" : "dir");
  const linked = validator.replace(packageRoot, current);
  assert.equal(await run(linked), own);
  assert.equal(await run(validator, {}, "--cli", explicit), "override");
  // Windows 临时目录可能使用短路径。保留主入口链接也能重现 URL 与真实路径不一致的情况。
  assert.equal(
    await run(linked, { NODE_OPTIONS: "--preserve-symlinks-main" }, "--cli", explicit),
    "override",
  );
  await write(
    root,
    "import-only.mjs",
    'import { pathToFileURL } from "node:url"; const mod = await import(pathToFileURL(process.argv[2])); console.log(typeof mod.validatePlugin);',
  );
  const imported = await promisify(execFile)(
    process.execPath,
    [join(root, "import-only.mjs"), validator],
    { env },
  );
  assert.equal(imported.stdout.trim(), "function");
  const cached = join(
    root,
    "cache/plugin-creator/0.1.1/skills/plugin-creator/scripts/validate-plugin.mjs",
  );
  await mkdir(dirname(cached), { recursive: true });
  await cp(validator, cached);
  assert.equal(await run(cached, { OPENZWORK_CLI_ENTRY: cli }), own);
  assert.equal(await run(cached, { OPENZWORK_CLI_ENTRY: cli }, "--cli", explicit), "override");
  if (process.platform !== "win32") assert.equal(await run(cached), "openzwork");
  else await assert.rejects(run(cached), /--cli/);
  for (const path of [
    "SKILL.md",
    "scripts/scaffold-files.mjs",
    "scripts/create-basic-plugin.mjs",
  ]) {
    assert.match(await readFile(join(skill, path), "utf8"), /openzwork plugins validate/);
  }
}

test("OZ-C001 · Web 帮助标明运行包来源，版本查询仍只输出发行号", async (t) => {
  const root = await temp(t);
  const runner = join(root, "bin/zcode.mjs");
  await mkdir(dirname(runner));
  await cp(new URL("../zcode-distribution/runner.mjs", import.meta.url), runner);
  const version = "4.2.0+openzwork.2";
  await write(root, "package.json", JSON.stringify({ productName: "OpenZWork", version }));
  const run = (option) => promisify(execFile)(process.execPath, [runner, "--web", option]);
  const help = await run("--help");
  assert.equal(help.stdout.split("\n")[0], `OpenZWork Web ${version}`);
  assert.match(help.stdout, /openzwork --web \[--host/);
  assert.equal((await run("--version")).stdout.trim(), version);
});

test("Web only advertises the port confirmed by its own child", { timeout: 15000 }, async (t) => {
  // OW-P045：子进程实际监听后再宣布成功，启动失败时不能输出 URL。
  const root = await temp(t);
  await write(
    root,
    "package.json",
    JSON.stringify({ type: "module", productName: "OpenZWork", version: "1.2.3" }),
  );
  await write(root, "agent/zcode.cjs");
  await write(root, "web/index.html");
  const runner = join(root, "bin/zcode.mjs");
  await mkdir(dirname(runner));
  await cp(new URL("../zcode-distribution/runner.mjs", import.meta.url), runner);
  for (const { failure, args, lanOptOut, hasToken } of [
    { failure: true, args: [], lanOptOut: false, hasToken: false },
    { failure: false, args: [], lanOptOut: false, hasToken: false },
    { failure: false, args: ["--host", "::1"], lanOptOut: false, hasToken: false },
    {
      failure: false,
      args: ["--host", "2001:db8::2", "--token", "fixture"],
      lanOptOut: false,
      hasToken: true,
    },
    { failure: false, args: ["--host", "::"], lanOptOut: false, hasToken: true },
    { failure: false, args: ["--host", "0.0.0.0"], lanOptOut: false, hasToken: true },
    { failure: false, args: ["--host", "0.0.0.0", "--no-token"], lanOptOut: true, hasToken: false },
  ]) {
    await write(
      root,
      "server/entry-http.js",
      failure
        ? "process.exit(1)"
        : [
            "import assert from 'node:assert/strict';",
            "assert.equal(process.argv.includes('--no-token'), " + lanOptOut + ");",
            "assert.equal(Boolean(process.env.ZCODE_SERVER_AUTH_TOKEN), " + hasToken + ");",
            "process.send({ type: 'web-listening', port: 48123 });",
            "process.on('disconnect', () => process.stdout.write('fixture shutdown complete\\n', () => process.exit(0)));",
          ].join("\n"),
    );
    const child = spawn(process.execPath, [runner, "--web", "--no-open", ...args], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!failure && child.connected && stdout.includes("Local:")) child.disconnect();
    });
    const [code] = await once(child, "exit");
    await finished(child.stdout);
    assert.equal(code, failure ? 1 : 0);
    if (failure) assert.doesNotMatch(stdout, /Local:|is running/);
    else {
      assert.match(stdout, /OpenZWork Web is running/);
      assert.match(stdout, /fixture shutdown complete/);
      const url = new URL(stdout.match(/Local:\s+(\S+)/)[1]);
      const host = args[1];
      assert.equal(
        url.hostname,
        host === "::1" || host === "2001:db8::2" ? `[${host}]` : "127.0.0.1",
      );
      assert.equal(url.port, "48123");
      assert.equal(url.searchParams.has("token"), hasToken);
    }
  }
});
