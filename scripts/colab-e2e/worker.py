"""Colab 内的执行器。每个尝试最多启动一次，断开控制连接后仍可取证。"""
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import zipfile

from prepare import digest, prepare


def write(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf8")
    temp.replace(path)


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def process_stamp(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return None if fields[0] in ("Z", "X") else fields[19]
    except (OSError, IndexError):
        return None


def identity(lock, spec, target, request):
    return {"runId": lock["runId"], "planSha256": request["planSha256"], "role": target["role"],
            "targetDigest": target["digest"], "caseId": spec["caseId"], "caseDigest": spec["digest"],
            "attemptId": request["attemptId"], "runnerDigest": lock["runnerDigest"]}


def work(root, attempt):
    ctx = read(attempt / "context.json")
    out = attempt / "out"
    try:
        ctx["environment"] = prepare(root, ctx["target"], ctx["spec"])
    except Exception as exc:
        # 环境准备失败时带回具体的包或驱动错误，避免只留下子进程退出码。
        log = attempt / "worker.log"
        with log.open("rb") as f:
            f.seek(max(0, log.stat().st_size - 16000))
            lines = f.read().decode(errors="replace").splitlines()
        errors = [line for line in lines if re.search(r"error|fatal|failed|not found|cannot|ERR_", line, re.I)]
        detail = re.sub(r"https?://\S+", "[URL]", "\n".join(errors[-5:]))[-1400:]
        write(out / "report.json", {"identity": ctx["identity"], "status": "blocked",
                                    "reason": str(exc) + ("\n" + detail if detail else ""), "assertions": []})
        return
    write(attempt / "context.json", ctx)
    driver = (Path(__file__).with_name("product.py") if ctx["spec"]["builtin"] else
              Path(__file__).parent / "cases" / ctx["spec"]["caseId"] / ctx["spec"]["driver"])
    env = {"HOME": ctx["home"], "PATH": ctx["environment"]["path"], "LANG": "C.UTF-8",
           "PYTHONUNBUFFERED": "1"}
    subprocess.run([sys.executable, "-B", str(driver), "--context", str(attempt / "context.json"),
                    "--out", str(out)], cwd=ctx["workspace"], env=env, check=True)


def supervise(root, attempt):
    # 外层临时目录本身可能是链接，按真实根校验其下每个证据文件。
    attempt = attempt.resolve()
    ctx = read(attempt / "context.json")
    out = attempt / "out"
    child = subprocess.Popen([sys.executable, "-B", __file__, "work", str(root), str(attempt)],
                             start_new_session=True)
    try:
        code = child.wait(timeout=max(0, ctx["deadline"] - time.time()))
        reason = f"用例执行器退出码 {code}"
    except subprocess.TimeoutExpired:
        code, reason = 124, "远端执行超时"
    finally:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
    if code or not (out / "report.json").is_file():
        write(out / "report.json", {"identity": ctx["identity"], "status": "inconclusive",
                                    "reason": reason, "assertions": []})
    entries = {}
    total = 0
    tmp = attempt / "evidence.part"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as bundle:
        for name in ctx["spec"]["evidence"] + ctx["spec"]["optionalEvidence"]:
            path = out / name
            if path.resolve() != path or not path.is_file():
                continue
            size = path.stat().st_size
            total += size
            if total > 32 * 1024 * 1024:
                raise ValueError("证据超过 32 MiB，请缩小选定材料")
            entries[name] = {"size": size, "sha256": digest(path)}
            bundle.write(path, name)
        bundle.writestr("manifest.json", json.dumps({"identity": ctx["identity"], "files": entries}))
    archive = attempt / "evidence.zip"
    tmp.replace(archive)
    write(attempt / "sealed.json", {"status": "done", "identity": ctx["identity"],
                                    "size": archive.stat().st_size, "sha256": digest(archive)})


def dispatch(root, action, req):
    lock = read(root / "plan.lock.json")
    calculated = hashlib.sha256(json.dumps(lock, sort_keys=True, ensure_ascii=False,
                                           separators=(",", ":")).encode()).hexdigest()
    if calculated != req["planSha256"]:
        raise ValueError("远端运行计划不匹配")
    attempt = root / "attempts" / req["attemptId"]
    if not req["attemptId"].isalnum():
        raise ValueError("尝试标识无效")
    target, = [t for t in lock["targets"] if t["role"] == req["role"]]
    spec, = [s for s in lock["cases"] if s["caseId"] == req["caseId"]]
    ids = identity(lock, spec, target, req)
    if action == "start":
        (root / "attempts").mkdir(exist_ok=True)
        try:
            attempt.mkdir()
        except FileExistsError:
            pass
        else:
            for sub in ("home", "workspace", "out"):
                (attempt / sub).mkdir()
            ctx = {"identity": ids, "spec": spec, "target": target, "deadline": req["deadline"],
                   "workspace": str(attempt / "workspace"), "home": str(attempt / "home"),
                   "inputs": str(root / "inputs")}
            write(attempt / "context.json", ctx)
            with (attempt / "worker.log").open("wb") as log:
                proc = subprocess.Popen([sys.executable, "-B", __file__, "supervise", str(root), str(attempt)],
                                        stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                        start_new_session=True)
            write(attempt / "pid.json", {"pid": proc.pid, "stamp": process_stamp(proc.pid)})
    if not attempt.exists():
        return {"status": "absent"}
    if (attempt / "sealed.json").is_file():
        return read(attempt / "sealed.json")
    if (attempt / "pid.json").exists():
        token = read(attempt / "pid.json")
        if token["stamp"]:
            if process_stamp(token["pid"]) == token["stamp"]:
                return {"status": "running"}
            # 进程在两次检查之间可能已完成封存，退出后以最终回执为准。
            return read(attempt / "sealed.json") if (attempt / "sealed.json").is_file() else {"status": "lost"}
    return {"status": "unknown"}


if __name__ == "__main__":
    operation, directory, value = sys.argv[1:]
    if operation == "work":
        work(Path(directory), Path(value))
    elif operation == "supervise":
        supervise(Path(directory), Path(value))
    else:
        print(json.dumps(dispatch(Path(directory), operation, json.loads(value))))
