// 在仓库外验证发行包，避免开发机 node_modules 掩盖缺失的 TUI/native/worker 依赖。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";

import {
  closeSmokeWebSocket,
  didTuiExitSuccessfully,
  isFirstRunTuiReady,
  shouldSkipSmokeCleanup,
  tarSupportsForceLocal,
  tarExtractArgs,
  withSmokeTimeout,
} from "./zcode-distribution/assets.mjs";

const exec = promisify(execFile);
const archive = process.argv[2];
assert.ok(archive, "Usage: node scripts/zcode-distribution-smoke.mjs <archive.tar.gz>");
const directory = await realpath(await mkdtemp(join(tmpdir(), "zcode-release-smoke-")));
const root = join(directory, "zcode");
const runner = join(root, "bin/zcode.mjs");
const workspace = join(directory, "workspace");
// OpenZWork(OZ-F011)：在空用户目录验证首次启动，避免使用开发机的密钥与模型配置。
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|TEMP|TMP|TMPDIR|SYSTEMDRIVE)$/i.test(key))),
  HOME: directory,
  USERPROFILE: directory,
  APPDATA: join(directory, "AppData", "Roaming"),
  LOCALAPPDATA: join(directory, "AppData", "Local"),
  LANG: "en_US.UTF-8",
  TERM: "xterm-256color",
};
let web;
let terminal;
let cleanupError;
let conptyLoaded = false;
try {
  const forceLocal = await tarSupportsForceLocal();
  await exec("tar", tarExtractArgs({ archive: resolve(archive), forceLocal }), { cwd: directory });
  await mkdir(workspace);
  const version = (
    await exec(process.execPath, [runner, "--version"], { cwd: workspace, env })
  ).stdout.trim();
  for (const locale of ["en-US", "zh-CN"]) {
    const { stdout } = await exec(process.execPath, [runner, "--locale", locale, "--help"], { cwd: workspace, env });
    assert.ok(stdout.includes(`OpenZWork ${version}`));
    assert.match(stdout, /openzwork --web/);
    assert.doesNotMatch(stdout, /\bzcode (?:--web|-p |app-server|\[command\])/u);
  }
  const launcher = join(root, "openzwork");
  const invoke = (args) => process.platform === "win32"
    ? exec(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "openzwork.cmd", ...args], { cwd: root, env })
    : exec(launcher, args, { cwd: workspace, env });
  assert.equal((await invoke(["--version"])).stdout.trim(), version);
  const diagnostics = JSON.parse((await invoke(["--cwd", workspace, "doctor", "--json"])).stdout);
  assert.equal(diagnostics.runtime.cwd, workspace);
  assert.equal(diagnostics.cli.name, "zcode");
  assert.equal(diagnostics.cli.processName, "zcode-cli");
  assert.equal(diagnostics.cli.version, (await exec(process.execPath, [runner, "version"], { cwd: workspace, env })).stdout.trim());
  const require = createRequire(join(root, "package.json"));
  const pty = require("node-pty");
  conptyLoaded = true;
  const runtimeCheck = join(root, "agent/check-tui.mjs");
  await writeFile(
    runtimeCheck,
    'import { runTui } from "@zcode/tui"; if (typeof runTui !== "function") throw new Error("Missing TUI export"); console.log("tui-runtime-ok");',
  );
  const imported = await exec(process.execPath, [runtimeCheck], { cwd: workspace, env });
  assert.match(imported.stdout, /tui-runtime-ok/);

  terminal = pty.spawn(process.execPath, [runner], { cwd: workspace, env, cols: 132, rows: 34 });
  let screen = "";
  let terminalExit;
  terminal.onData((data) => {
    screen += data;
  });
  const tuiExited = new Promise((done) =>
    terminal.onExit((event) => {
      terminalExit = event;
      done(event);
    }),
  );
  await until(
    () => {
      // 修复：TUI 渲染器会在相邻字符之间插入 SGR/光标定位序列，原始 PTY 输出里的提示词不连续；
      // 先去掉终端控制序列再匹配可见文本，避免界面已就绪却被判定为超时。
      const visible = stripVTControlCharacters(screen);
      return isFirstRunTuiReady(visible);
    },
    "TUI first-run model configuration guide",
    () => stripVTControlCharacters(screen),
  );
  const visible = stripVTControlCharacters(screen);
  assert.match(visible, /OpenZWork/);
  assert.ok(visible.includes(version), "Sidebar must show the distribution version");
  assert.match(visible, /No available models\./i);
  assert.match(visible, /openzwork --help/);
  terminal.resize(80, 24);
  assert.equal(terminalExit, undefined, screen);
  assert.doesNotMatch(screen, /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/);
  // 保留真实键盘退出链路；不发送 prompt，不调用模型。
  terminal.write("\u0003");
  await setTimeout(200);
  if (!terminalExit) terminal.write("\u0003");
  const tuiExit = await Promise.race([
    tuiExited,
    setTimeout(8000).then(() => {
      throw new Error("TUI keyboard exit timed out");
    }),
  ]);
  // Windows ConPTY 关闭 socket 时可能先触发 exit event，此时 node-pty 尚未写入退出码。
  assert.ok(
    didTuiExitSuccessfully(tuiExit),
    `${JSON.stringify(tuiExit)}\n${stripVTControlCharacters(screen)}`,
  );
  terminal = undefined;

  let webOutput = "";
  web = spawn(process.execPath, [runner, "--web", "--workspace", workspace, "--no-open"], {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  web.stdout.on("data", (data) => {
    webOutput += data;
  });
  web.stderr.on("data", (data) => {
    webOutput += data;
  });
  let base;
  await until(
    () => {
      base = webOutput.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      return Boolean(base);
    },
    "Web URL",
    () => webOutput,
  );
  let info;
  await until(
    async () => {
      try {
        const response = await fetch(new URL("api/server-info", base), {
          signal: AbortSignal.timeout(1000),
        });
        if (!response.ok) return false;
        info = await response.json();
        return true;
      } catch {
        return false;
      }
    },
    "Web readiness",
    () => webOutput,
  );
  assert.equal(info.workspaces[0].path, workspace);
  const html = await withSmokeTimeout(
    fetch(base, { signal: AbortSignal.timeout(8000) }),
    "Web HTML",
    10000,
    () => webOutput,
  );
  assert.equal(html.status, 200);
  assert.match(
    await withSmokeTimeout(html.text(), "Web HTML body", 10000, () => webOutput),
    /<title>OpenZWork<\/title>/,
  );
  const { default: WebSocket } = await import(pathToFileURL(require.resolve("ws")).href);
  const socket = new WebSocket(new URL("ws", base.replace("http:", "ws:")));
  await withSmokeTimeout(once(socket, "open"), "WebSocket open", 10000, () => webOutput);
  await withSmokeTimeout(
    closeSmokeWebSocket(socket),
    "WebSocket close",
    10000,
    () => webOutput,
  );
  const exited = once(web, "exit");
  web.disconnect();
  assert.deepEqual(
    await withSmokeTimeout(exited, "Web shutdown", 10000, () => webOutput),
    [0, null],
  );
  web = undefined;
  console.log(
    JSON.stringify({
      version,
      platform: process.platform,
      arch: process.arch,
      tui: "native import, initialized render, keyboard exit passed",
      web: "HTML, server-info, workspace, WebSocket, shutdown passed",
      isolated: true,
    }),
  );
} finally {
  terminal?.kill();
  web?.kill();
  if (!shouldSkipSmokeCleanup({ conptyLoaded })) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      cleanupError = error;
    }
  }
}
if (cleanupError) throw cleanupError;
// Windows ConPTY native handle 会维持事件循环；验收成功后显式收敛 job。
if (shouldSkipSmokeCleanup({ conptyLoaded })) process.exit(0);

async function until(check, label, diagnostic) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await setTimeout(100);
  }
  throw new Error(`${label} timed out:\n${diagnostic()}`);
}
