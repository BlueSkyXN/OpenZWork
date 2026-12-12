"""内置产品用例。模型回放只从工具返回值提取测试标记。"""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time

SPEC = "test/e2e/plugins/installation/plugin-management-persistence-source.test.ts"
TITLE = "重启保留 user-scope 状态，删除来源后保留安装并可重新关联"


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def load(path):
    return json.loads(path.read_text(encoding="utf8"))


def fixture(workspace, steps):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            msgs = req.get("messages", [])
            users = [json.dumps(m.get("content", "")) for m in msgs if m.get("role") == "user"]
            results = {m.get("tool_call_id"): m.get("content") for m in msgs if m.get("role") == "tool"}
            found = re.search(r"OZCOLAB-[a-f0-9]{32}", json.dumps(results.get("oz_read", "")))
            call = None
            text = "Colab test"
            current = users[-1] if users else ""
            if "OZ_RESUME_OBSERVE" in current:
                steps.append("resume")
                text = "OZ_RESUMED " + (found.group(0) if found else "missing")
            elif any("OZ_REMOTE_FILE" in u or "OZ_REMOTE_WEB" in u for u in users):
                if "oz_write" in results:
                    steps.append("written")
                    text = "OZ_FILE_COPY_COMPLETE"
                elif found and any("OZ_REMOTE_WEB" in u for u in users):
                    steps.append("web_answer")
                    text = "OZ_WEB_RESULT " + found.group(0)
                elif found:
                    steps.append("write")
                    call = ("oz_write", "Write", {"file_path": str(workspace / "copy.txt"),
                                                  "content": found.group(0) + "\n"})
                elif "oz_read" in results:
                    text = "OZ_READ_RESULT_MISSING"
                elif {"Read", "Write"} <= {t.get("function", {}).get("name") for t in req.get("tools", [])}:
                    steps.append("read")
                    call = ("oz_read", "Read", {"file_path": str(workspace / "source.txt")})
            message = {"role": "assistant", "content": text}
            if call:
                cid, tool, arguments = call
                message = {"role": "assistant", "tool_calls": [{"id": cid, "type": "function",
                           "function": {"name": tool, "arguments": json.dumps(arguments)}}]}
            finish = "tool_calls" if call else "stop"
            base = {"id": "colab-replay", "created": 1, "model": req.get("model")}
            usage = {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}
            if req.get("stream"):
                if call:
                    message["tool_calls"][0]["index"] = 0

                def frame(choices, **extra):
                    return "data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": choices, **extra}) + "\n\n"

                body = (frame([{"index": 0, "delta": message, "finish_reason": None}])
                        + frame([{"index": 0, "delta": {}, "finish_reason": finish}])
                        + frame([], usage=usage) + "data: [DONE]\n\n").encode()
                mime = "text/event-stream"
            else:
                body = json.dumps({**base, "object": "chat.completion", "usage": usage,
                                   "choices": [{"index": 0, "message": message, "finish_reason": finish}]}).encode()
                mime = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def environment(ctx, port):
    home = Path(ctx["home"])
    cfg = home / ".openzwork/cli"
    cfg.mkdir(exist_ok=True, parents=True)
    save(cfg / "config.json", {"features": dict.fromkeys(("memory", "mcp", "subagent", "skill"), False),
                               "skills": {"enabled": False}, "plugins": {"enabled": False}})
    # Web 服务从 App 配置目录加载个人供应商，CLI 的子进程也指向同一份夹具。
    personal = home / ".openzwork/v2/provider_config.json"
    personal.parent.mkdir(parents=True, exist_ok=True)
    provider = {"group": "standard-personal", "personalModelIds": ["gpt-4.1"],
                "access": {"type": "api-key", "apiKey": "unused-loopback-fixture"},
                "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{port}/v1"}}
    save(personal, {"schemaVersion": 1, "config": {
        "providerConfigRules": {"providerRules": [{"providerId": "fixture", "config": provider}]},
        "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
        "defaultModelSelection": {"providerId": "fixture", "modelId": "gpt-4.1"}}})
    return {**os.environ, "HOME": str(home), "PATH": ctx["environment"]["path"],
            "ZCODE_DATA_BASE_DIR": str(home), "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
            "ZCODE_MODEL_TELEMETRY_ENABLED": "false", "NO_COLOR": "1"}


def check(checks, key, expected, actual, evidence="observations.json"):
    checks.append({"id": key, "state": "pass" if expected == actual else "fail",
                   "expected": expected, "actual": actual, "evidence": evidence})


def run_cli(ctx, out, env, steps, checks, obs):
    workspace = Path(ctx["workspace"])
    launcher = ctx["environment"]["launcher"]
    challenge = (Path(ctx["inputs"]) / "challenge.txt").read_bytes()
    source, copy = workspace / "source.txt", workspace / "copy.txt"
    fresh = not copy.exists()
    version = subprocess.check_output([launcher, "--version"], cwd=workspace, env=env, text=True).strip()

    def prompt(message, previous=None):
        args = [launcher, "--cwd", str(workspace), "--prompt", message, "--output-format", "json"]
        if previous:
            args += ["--resume", previous]
        proc = subprocess.run(args, cwd=workspace, env=env, capture_output=True, text=True)
        try:
            result = json.loads(proc.stdout)
        except ValueError:
            result = {}
        return {"exit": proc.returncode, "session": result.get("sessionId"), "reply": result.get("response")}

    first = prompt("OZ_REMOTE_FILE: use Read to read source.txt and Write to copy its contents to copy.txt.")
    obs.update(first=first, version=version)
    if ctx["spec"]["caseId"] == "cli-session-resume":
        second = prompt("OZ_RESUME_OBSERVE: return the marker from the previous turn without calling tools.",
                        first["session"]) if first["session"] else {}
        obs["second"] = second
        check(checks, "same_session", True, bool(first["session"] and first["session"] == second.get("session")
                                                 and first["exit"] == second.get("exit") == 0))
        check(checks, "prior_marker", "OZ_RESUMED " + challenge.decode().strip(), second.get("reply"))
        check(checks, "write_once", ["read", "write", "written", "resume"], steps)
    else:
        check(checks, "release_version", ctx["target"]["version"], version)
        check(checks, "cli_exit_zero", 0, first["exit"])
        check(checks, "tool_sequence", ["read", "write", "written"], steps)
        check(checks, "agent_completed", "OZ_FILE_COPY_COMPLETE", first["reply"])
        check(checks, "original_matches_input", True, source.read_bytes() == challenge, "source.txt")
        obs["newRegularFile"] = fresh and copy.is_file() and not copy.is_symlink()
        check(checks, "new_file_in_workspace", True, obs["newRegularFile"])
        shutil.copyfile(source, out / "source.txt")
    check(checks, "copy_matches_input", True, copy.is_file() and copy.read_bytes() == challenge, "copy.txt")
    if copy.is_file() and not copy.is_symlink():
        shutil.copyfile(copy, out / "copy.txt")
    obs["steps"] = steps


def run_web(ctx, out, env, steps, checks, obs):
    workspace = Path(ctx["workspace"])
    log = Path(ctx["home"]) / "web.log"
    with log.open("w") as stream:
        web = subprocess.Popen([ctx["environment"]["launcher"], "--web", "--workspace", str(workspace), "--no-open"],
                               cwd=workspace, env=env, stdout=stream, stderr=subprocess.STDOUT)
    try:
        end = min(time.time() + 45, ctx["deadline"])
        while time.time() < end:
            match = re.search(r"Local:\s+(http://127\.0\.0\.1:\d+/)", log.read_text(errors="replace"))
            if match:
                break
            if web.poll() is not None:
                raise RuntimeError(f"Web 启动器退出 {web.returncode}")
            time.sleep(.25)
        else:
            raise RuntimeError("Web 服务未报告回环地址")
        marker = (workspace / "source.txt").read_text().strip()
        run = subprocess.run([ctx["environment"]["node"], str(Path(__file__).with_name("web.mjs")),
                              ctx["environment"]["playwright"], match.group(1), marker, str(out), str(workspace),
                              str(Path(__file__).parent / "rpc-src") if (Path(__file__).parent / "rpc-src").is_dir()
                              else str(Path(__file__).resolve().parents[2] / "packages/rpc/src")],
                             env={**env, "PLAYWRIGHT_BROWSERS_PATH": ctx["environment"]["browsers"]})
        obs.update(load(out / "observations.json"))
        if run.returncode or obs.get("error"):
            raise RuntimeError(obs.get("error", "浏览器驱动退出"))
        expected = "OZ_WEB_RESULT " + marker
        check(checks, "composer_ready", True, obs.get("composer"))
        check(checks, "same_task", True, bool(obs.get("beforeId") and obs["beforeId"] == obs.get("afterId")))
        check(checks, "answer_before", expected, obs.get("before"))
        check(checks, "answer_after", expected, obs.get("after"))
        check(checks, "read_once", ["read", "web_answer"], steps)
        obs["steps"] = steps
    finally:
        web.terminate()
        try:
            web.wait(8)
        except subprocess.TimeoutExpired:
            web.kill()
            web.wait()


def run_electron(ctx, out, checks, obs):
    source = Path(ctx["environment"]["source"])
    desktop = source / "packages/desktop"
    # WDIO 会在 beforeSession 清空 E2E_HOME_DIR。报告、显示会话和控制台必须归测试进程所有。
    attempt = Path(ctx["home"]).parent
    wd = attempt / "wdio-artifacts"
    env = {**os.environ, "HOME": ctx["environment"]["buildHome"], "PATH": ctx["environment"]["path"],
           "CI": "true", "ZCODE_E2E_CONTAINER": "1", "ZCODE_E2E_HOME_DIR": ctx["home"],
           "ZCODE_E2E_ARTIFACT_DIR": str(wd), "CHROMEDRIVER_PATH": ctx["environment"]["chromedriver"],
           "E2E_PROVIDER_HTTP_MODE": "replay",
           # 当前目标已在 prepare 中用同一提交构建并暂存 Agent，桌面套件继续执行自己的应用构建。
           "ZCODE_E2E_SKIP_AGENT_BUILD": "1"}
    spec_file = desktop / SPEC
    if not spec_file.is_file():
        raise RuntimeError("该提交缺少指定桌面 spec")
    runtime_dir = attempt / "xdg-runtime"
    runtime_dir.mkdir(mode=0o700, exist_ok=True)
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    log_path = attempt / "wdio-console.log"
    # 桌面 Host 和窗口启动都需要真实 DISPLAY，沿用容器入口的独立 D-Bus 会话。
    argv = ["dbus-run-session", "--", "xvfb-run", "--auto-servernum", "--server-args=-screen 0 1440x900x24",
            "pnpm", "exec", "wdio", "run", "wdio.conf.ts", "--spec", "./" + SPEC]
    with log_path.open("wb") as console:
        code = subprocess.run(argv, cwd=desktop, env=env, stdout=console, stderr=subprocess.STDOUT).returncode
    with log_path.open("rb") as console:
        console.seek(max(0, log_path.stat().st_size - 65536))
        tail = console.read().decode(errors="replace")
    tail = re.sub(r"\x1b\[[0-9;]*m", "", tail)
    tail = re.sub(r"https?://\S+|(?i:bearer)\s+\S+|(?i:(?:api[_-]?key|token))\s*[=:]\s*\S+", "[redacted]", tail)
    (out / "wdio-diagnostics.txt").write_text(tail[-24000:])
    summary = load(wd / "summary.json")
    # 只归档核销所需的结构化结果，WDIO 原始日志留在实例内。
    rows = [{"file": r.get("file", "").replace("\\", "/"), "title": r.get("title"),
             "fullTitle": r.get("fullTitle"), "passed": r.get("passed"), "state": r.get("state"), "status": r.get("status"),
             "skipped": r.get("skipped"), "pending": r.get("pending")}
            for r in summary.get("tests", {}).get("results", [])]
    selected = [r for r in rows if r["file"].endswith(SPEC) and (r["title"] == TITLE or (r["fullTitle"] or "").endswith(TITLE))]
    save(out / "wdio-summary.json", {"exitCode": summary.get("exitCode"), "results": rows,
                                     "stability": summary.get("stability", {})})
    if len(selected) != 1 or selected[0]["skipped"] or selected[0]["pending"] or any(
            selected[0][key] in ("pending", "skipped") for key in ("state", "status")):
        raise RuntimeError("所选 WDIO 标题未执行恰好一次，请查看 wdio-diagnostics.txt")
    fingerprints = {}
    for path in [spec_file, *sorted((desktop / "test/e2e/fixtures").rglob("*persistence-source*.json"))]:
        fingerprints[str(path.relative_to(source))] = hashlib.sha256(path.read_bytes()).hexdigest()
    # WDIO 执行目标提交自带的测试。共享 helper 或回放材料变化时两侧结论仍可看，A/B 单独标记不可比。
    for path in ("packages/desktop/wdio.conf.ts", "packages/desktop/test/e2e/helpers",
                 "packages/desktop/test/e2e/fixtures"):
        fingerprints[path] = subprocess.check_output(["git", "rev-parse", "HEAD:" + path],
                                                     cwd=source, text=True).strip()
    obs.update(wdioExit=code, testSources=fingerprints, title=TITLE, spec=SPEC)
    check(checks, "selected_spec", TITLE, selected[0]["title"] or (TITLE if selected[0]["fullTitle"].endswith(TITLE) else ""))
    if summary.get("stability", {}).get("infraFailureCount") or summary.get("stability", {}).get("flakyCount"):
        raise RuntimeError("WDIO 报告含环境故障或不稳定结果")
    ok = code == summary.get("exitCode") == 0 and selected[0]["passed"] is True
    check(checks, "required_case_passed", True, ok, "wdio-summary.json")


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--context", required=True, type=Path)
    args.add_argument("--out", required=True, type=Path)
    opt = args.parse_args()
    ctx, out = load(opt.context), opt.out
    checks, obs, steps = [], {}, []
    report = {"identity": ctx["identity"], "assertions": checks, "environment": ctx["environment"]}
    try:
        if ctx["spec"]["caseId"] == "electron-plugin-restart":
            run_electron(ctx, out, checks, obs)
        else:
            workspace = Path(ctx["workspace"])
            shutil.copyfile(Path(ctx["inputs"]) / "challenge.txt", workspace / "source.txt")
            server = fixture(workspace, steps)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                env = environment(ctx, server.server_port)
                if ctx["spec"]["caseId"] == "web-task-reload":
                    run_web(ctx, out, env, steps, checks, obs)
                else:
                    run_cli(ctx, out, env, steps, checks, obs)
            finally:
                server.shutdown()
                server.server_close()
        report["status"] = "passed" if all(c["state"] == "pass" for c in checks) else "product_failed"
    except Exception as exc:
        report.update(status="inconclusive", reason=str(exc)[:1200])
    save(out / "observations.json", obs)
    save(out / "report.json", report)


if __name__ == "__main__":
    main()
