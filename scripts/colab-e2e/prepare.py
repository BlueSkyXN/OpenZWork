"""在临时 Linux 实例中核对并准备所选目标。"""
import hashlib
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import tarfile


def digest(path):
    with Path(path).open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def command(args, *, cwd=None, env=None):
    subprocess.run([str(x) for x in args], cwd=cwd, env=env, check=True)


def download(url, path):
    tmp = path.with_suffix(".partial")
    command(["curl", "--fail", "--silent", "--show-error", "--location", "--retry", "1",
             "--connect-timeout", "10", "--max-time", "150", "--output", tmp, url])
    tmp.replace(path)


def unpack(archive, directory):
    directory.mkdir(exist_ok=True, parents=True)
    with tarfile.open(archive) as tar:
        tar.extractall(directory, filter="data")


def missing_libraries(binary):
    result = subprocess.run(["ldd", str(binary)], text=True, capture_output=True)
    return [line.split()[0] for line in result.stdout.splitlines() if "=> not found" in line]


def prepare_electron_libraries(source, node, env):
    binary = subprocess.check_output([node, "-p", "require('electron')"], cwd=source / "packages/desktop",
                                     env=env, text=True).strip()
    missing = missing_libraries(binary)
    if missing:
        command([node, source / "node_modules/playwright-core/cli.js", "install-deps", "chromium"], env=env)
        # Ubuntu 24.04 上 Chromium 的依赖清单安装 GTK4，Electron 实际链接 GTK3。
        if "libgtk-3.so.0" in missing_libraries(binary):
            probe = subprocess.run(["apt-cache", "show", "libgtk-3-0t64"], capture_output=True, env=env)
            gtk = "libgtk-3-0t64" if probe.returncode == 0 and probe.stdout.strip() else "libgtk-3-0"
            command(["apt-get", "-qq", "install", "-y", gtk], env=env)
    missing = missing_libraries(binary)
    if missing:
        raise RuntimeError("Electron 缺少动态库 " + ", ".join(missing))


def prepare(root, target, spec):
    if (platform.system(), platform.machine()) != ("Linux", "x86_64"):
        raise RuntimeError("需要 Linux x86_64")
    tools = root / "tools"
    dest = root / "targets" / target["role"]
    tools.mkdir(exist_ok=True)
    dest.mkdir(exist_ok=True, parents=True)
    home = dest / "build-home"
    home.mkdir(exist_ok=True)
    env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": str(home), "CI": "true",
           "LANG": "C.UTF-8", "NO_COLOR": "1"}
    node = shutil.which("node", path=env["PATH"])
    version = "v" + target["node"]
    if not node or subprocess.check_output([node, "-v"], text=True).strip() != version:
        stem = "node-" + version + "-linux-x64"
        node = str(tools / stem / "bin/node")
        if not Path(node).is_file():
            name = stem + ".tar.xz"
            base = "https://nodejs.org/dist/" + version + "/"
            download(base + "SHASUMS256.txt", tools / "node-shasums")
            expected, = [line.split()[0] for line in (tools / "node-shasums").read_text().splitlines()
                         if len(line.split()) == 2 and line.split()[1] == name]
            download(base + name, tools / name)
            if digest(tools / name) != expected:
                raise ValueError("Node SHA-256 不匹配")
            unpack(tools / name, tools)
    if subprocess.check_output([node, "-v"], text=True).strip() != version:
        raise ValueError("Node 版本不匹配")
    env["PATH"] = str(Path(node).parent) + os.pathsep + env["PATH"]
    result = {"node": node, "path": env["PATH"], "os": platform.platform(), "nodeVersion": version,
              "targetDigest": target["digest"]}
    if target["kind"] in ("release", "local-package"):
        archive = root / "packages" / (target["role"] + ".tar.gz")
        archive.parent.mkdir(exist_ok=True)
        if target["kind"] == "release" and not archive.exists():
            download(target["url"], archive)
        if archive.stat().st_size != target["size"] or digest(archive) != target["digest"]:
            raise ValueError("发行包大小或 SHA-256 不匹配")
        # 同一角色可先后验收新旧包，不能复用另一份归档的入口。
        package = dest / "package" / target["digest"]
        if not (package / ".ready").is_file():
            unpack(archive, package)
            (package / ".ready").touch()
        for name in ("openzwork", "zcode"):
            entry = package / "zcode" / name
            if entry.is_file() and not entry.is_symlink():
                break
        else:
            raise ValueError("发行包缺少 zcode/openzwork 或旧版 zcode/zcode")
        result["launcher"] = str(entry)
    else:
        source = dest / "source"
        source.mkdir(exist_ok=True)
        if not (source / ".git").is_dir():
            command(["git", "init", "--quiet", source], env=env)
        current = subprocess.run(["git", "rev-parse", "--verify", "HEAD"], cwd=source,
                                 env=env, text=True, capture_output=True)
        if current.stdout.strip() != target["commit"]:
            command(["git", "fetch", "--depth=1", "https://github.com/" + target["repo"] + ".git",
                     target["commit"]], cwd=source, env=env)
            command(["git", "checkout", "--detach", "FETCH_HEAD"], cwd=source, env=env)
        if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, env=env, text=True).strip() != target["commit"]:
            raise ValueError("源码提交不匹配")
        prefix = tools / ("pnpm-" + target["pnpm"])
        if not (prefix / "node_modules/.bin/pnpm").exists():
            command(["npm", "install", "--prefix", prefix, "--no-save", "--no-audit", "--no-fund",
                     "pnpm@" + target["pnpm"]], env=env)
        env["PATH"] = str(prefix / "node_modules/.bin") + os.pathsep + env["PATH"]
        if "xvfb" in spec["requires"] and not all(shutil.which(tool) for tool in ("Xvfb", "xauth", "dbus-run-session")):
            if os.geteuid() != 0 or not shutil.which("apt-get"):
                raise RuntimeError("桌面用例需要 Xvfb 和 xauth")
            command(["apt-get", "-qq", "update"], env=env)
            command(["apt-get", "-qq", "install", "-y", "xvfb", "xauth", "dbus-x11", "libsecret-1-0",
                     "libgtk-3-0", "libgbm1", "libxkbfile1"], env=env)
        if not (dest / "built").exists():
            command(["pnpm", "install", "--frozen-lockfile"], cwd=source, env=env)
            prepare_electron_libraries(source, node, env)
            command([node, "scripts/build-desktop-agent-cli.mjs"], cwd=source, env=env)
            command(["pnpm", "--filter", "@zcode/e2e-report", "build:node"], cwd=source, env=env)
            (dest / "built").touch()
        driver_cache = tools / "desktop-drivers"
        preflight = source / "packages/desktop/scripts/chromedriver-preflight.mjs"
        command([node, preflight, "prepare", driver_cache], cwd=source, env=env)
        driver = subprocess.check_output([node, preflight, "path", driver_cache], cwd=source, env=env, text=True).strip()
        result.update(source=str(source), path=env["PATH"], buildHome=str(home), chromedriver=driver)
    if "chromium" in spec["requires"]:
        browser = tools / "playwright-1.59.1"
        cli = browser / "node_modules/playwright-core/cli.js"
        browser_cache = browser / "browsers"
        env["PLAYWRIGHT_BROWSERS_PATH"] = str(browser_cache)
        if not (browser / "ready").exists():
            command(["npm", "install", "--prefix", browser, "--ignore-scripts", "--no-audit",
                     "--no-fund", "--no-save", "playwright-core@1.59.1", "esbuild@0.25.12"], env=env)
            command([node, cli, "install", "chromium", "--only-shell"], env=env)
            shell, = browser_cache.glob("chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell")
            if missing_libraries(shell):
                command([node, cli, "install-deps", "chromium"], env=env)
            command([node, "--input-type=module", "-e",
                     "const {chromium}=await import(process.argv[1]);const b=await chromium.launch();await b.close()",
                     (cli.parent / "index.mjs").as_uri()], env=env)
            (browser / "ready").touch()
        result.update(playwright=str(cli.parent / "index.mjs"), browsers=str(browser_cache))
    return result
