"""Colab CLI 传输。所有有副作用的命令均显式指定本次会话。"""
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import time


class ColabError(RuntimeError):
    pass


class ColabTimeout(ColabError):
    """命令超时后，远端操作可能已受理。"""


def parse_sessions(output):
    found = {}
    empty = False
    for line in output.splitlines():
        match = re.match(r"^\[([^\]]+)\] ([^ |]+) \| Hardware: .+ \| Shape: .+ \| Variant: .+", line)
        if match:
            endpoint = hashlib.sha256(match[2].encode()).hexdigest()
            if endpoint in found:
                raise ColabError("服务端分配列表含重复身份")
            found[endpoint] = match[1]
        elif line.strip() == "[colab] No active sessions found on server.":
            empty = True
        elif " | Hardware:" in line:
            raise ColabError("无法识别会话列表格式")
    if empty == bool(found):
        raise ColabError("无法验证 Colab 分配列表")
    return found


class Colab:
    def __init__(self, session):
        self.session = session
        self.root = "/content/" + session
        self.until = None
        self.check_request = None

    def cmd(self, *args, payload=None, timeout=60):
        if self.check_request:
            self.check_request()
        if self.until is not None:
            timeout = min(timeout, self.until - time.time())
        if timeout <= 0:
            raise ColabError("本次运行时限已到")
        try:
            result = subprocess.run(["colab", "--auth=oauth2", *args], input=payload or "", text=True,
                                    capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            raise ColabTimeout(f"colab {args[0]} 超过本机时限") from exc
        if result.returncode:
            msg = result.stdout + "\n" + result.stderr
            # CLI 的诊断可能含带凭据的代理 URL，仅报告可识别的故障类别。
            classes = re.findall(r"\b(?:40[01349]|412|429|50[0234]|NotFound|ServiceUnavailable|Unauthorized|FileNotFoundError|TimeoutError)\b", msg)
            if "file or directory not found" in msg.lower():
                classes.append("FileNotFoundError")
            error = ColabTimeout if "TimeoutError" in classes else ColabError
            raise error(f"colab {args[0]} 退出 {result.returncode} {' '.join(dict.fromkeys(classes))}")
        return result.stdout

    def usage(self):
        data = self.cmd("usage")
        m = re.search(r"Current balance: ([\d.]+) compute units\s+Usage rate: ([\d.]+)/hr\s+Active assignments: (\d+)", data)
        if not m:
            raise ColabError("无法验证 Colab 账户用量回执")
        return {"balance": m[1], "rate": m[2], "assignments": int(m[3])}

    def snapshot(self):
        for _ in range(2):
            sessions = parse_sessions(self.cmd("sessions"))
            usage = self.usage()
            if len(sessions) == usage["assignments"]:
                return sessions, usage
        raise ColabError("会话清单与已鉴权用量计数不一致，请稍后恢复")

    def allocate(self):
        self.cmd("new", "-s", self.session, timeout=150)

    def stop(self):
        self.cmd("stop", "-s", self.session, timeout=50)

    def python(self, body, timeout=65):
        payload = ("import json, pathlib, hashlib, os, base64, subprocess, sys, zipfile, tempfile\n"
                   + "root = pathlib.Path(" + repr(self.root) + ")\n" + body
                   + "\nprint('OZ_COLAB_JSON ' + json.dumps(answer, separators=(',', ':')))\n")
        result = self.cmd("exec", "-s", self.session, "--timeout", str(max(1, int(timeout) - 5)),
                          payload=payload, timeout=timeout)
        rows = [line.removeprefix("OZ_COLAB_JSON ") for line in result.splitlines()
                if line.startswith("OZ_COLAB_JSON ")]
        if len(rows) != 1:
            raise ColabError("远端未返回本次操作的结构化回执")
        return json.loads(rows[0])

    def bootstrap(self, folder, lock, lock_sha):
        owner = {"runId": lock["runId"], "planSha256": lock_sha}
        current = self.python("root.mkdir(exist_ok=True)\np = root / 'owner.json'\n"
                              "if not p.exists():\n    with p.open('x') as f: json.dump("
                              + repr(owner) + ",f)\nanswer = json.loads(p.read_text())")
        if current != owner:
            raise ColabError("远端目录归属与本机记录不符")
        files = {"plan.lock.json": folder / "plan.lock.json", "runner.zip": folder / "runner.zip",
                 **{k: folder / k for k in lock["uploads"]}}
        from plan import file_sha
        for name, file in files.items():
            expected = lock["uploads"].get(name, lock["bundleSha256"] if name == "runner.zip" else file_sha(file))
            if file_sha(file) != expected:
                raise ColabError(f"本机固定输入已变动 {name}")
            self.upload(file, name, expected)
        self.python("dst=root/'runtime'\n"
                    "if not dst.exists():\n"
                    "    stage=pathlib.Path(tempfile.mkdtemp(dir=root))\n"
                    "    with zipfile.ZipFile(root/'runner.zip') as z: z.extractall(stage)\n"
                    "    stage.rename(dst)\nanswer=True")

    def upload(self, local, name, expected):
        prelude = ("p=root / " + repr(name) + "\np.parent.mkdir(parents=True,exist_ok=True)\n"
                   "part=p.with_name(p.name+'.part')\n")
        offset = self.python(prelude + "answer = (-1 if p.is_file() else (part.stat().st_size if part.exists() else 0))")
        if offset >= 0:
            if offset > local.stat().st_size:
                raise ColabError("暂存大小超过本地材料")
            with local.open("rb") as f:
                f.seek(offset)
                while block := f.read(2 * 1024 * 1024):
                    encoded = base64.b64encode(block).decode()
                    offset = self.python(prelude + "with part.open('ab') as f:\n"
                                         f"    if f.tell() != {offset}: raise ValueError('offset')\n"
                                         "    f.write(base64.b64decode(" + repr(encoded) + "))\nanswer=part.stat().st_size")
        actual = self.python(prelude + "src=p if p.exists() else part\n"
                             "if not src.exists(): src.touch()\n"
                             "with src.open('rb') as f: answer=hashlib.file_digest(f,'sha256').hexdigest()\n"
                             "if answer==" + repr(expected) + " and src==part: part.replace(p)")
        if actual != expected:
            raise ColabError(f"远端材料校验失败 {name}")

    def job(self, action, request):
        return self.python("argv=[sys.executable,'-B',str(root/'runtime/worker.py')," + repr(action)
                           + ",str(root)," + repr(json.dumps(request)) + "]\n"
                           "p=subprocess.run(argv,capture_output=True,text=True,check=True)\n"
                           "answer=json.loads(p.stdout)")

    def download(self, attempt, path):
        suffix = f"{self.session}/attempts/{attempt}/evidence.zip"
        try:
            self.cmd("download", "-s", self.session, "content/" + suffix, str(path), timeout=80)
        except ColabError as exc:
            if "404" not in str(exc) and "FileNotFoundError" not in str(exc):
                raise
            self.cmd("download", "-s", self.session, suffix, str(path), timeout=80)
