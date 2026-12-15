"""本机是实例归属与尝试清单的唯一写入者。远端只负责执行、封存和查询。"""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import time
import zipfile

from colab import ColabError, ColabTimeout
from plan import file_sha, load_run, read, write
from evidence import identity, open_sealed


@contextmanager
def writer(folder, wait_seconds=0):
    with (folder / ".writer.lock").open("a+b") as stream:
        until = time.monotonic() + wait_seconds
        while True:
            try:
                if os.name == "nt":
                    import msvcrt
                    if stream.tell() == 0:
                        stream.write(b"1")
                        stream.flush()
                    stream.seek(0)
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if time.monotonic() >= until:
                    raise TimeoutError("另一个控制进程仍在推进本次运行") from exc
                time.sleep(.25)
        yield


class Run:
    def __init__(self, folder, vm):
        self.folder = Path(folder)
        self.lock, self.state = load_run(self.folder)
        self.vm = vm
        self.vm.check_request = self.check_release_request

    def check_release_request(self):
        path = self.folder / "release-request.json"
        if path.is_file() and read(path) == {"runId": self.lock["runId"], "planSha256": self.state["lockSha256"]}:
            raise RuntimeError("已收到本次运行的提前释放请求")

    def save(self, event, **fields):
        write(self.folder / "state.json", self.state)
        with (self.folder / "events.jsonl").open("a", encoding="utf8") as log:
            log.write(json.dumps({"at": datetime.now(timezone.utc).isoformat(), "event": event,
                                  "runId": self.lock["runId"], "phase": self.state["phase"],
                                  "cleanup": self.state["cleanup"], **fields},
                                 ensure_ascii=False) + "\n")
        print(event, flush=True)

    def bind(self, sessions):
        name = self.lock["session"]
        endpoint = self.state.get("endpoint")
        if endpoint:
            if endpoint not in sessions:
                return False
            if sessions[endpoint] != name:
                raise ColabError("已有分配失去具名映射，保留待确认状态")
            return True
        found = [e for e, alias in sessions.items() if alias == name and e not in self.state["before"]]
        if len(found) != 1:
            raise ColabError("申请结果不明确，无法唯一确认本次 endpoint")
        self.state["endpoint"] = found[0]
        self.save("已核对本次分配身份")
        return True

    def allocate(self):
        self.check_release_request()
        if self.state["phase"] != "planned":
            raise ValueError("该运行已有申请记录，请使用 --recover")
        before, usage = self.vm.snapshot()
        if self.lock["session"] in before.values():
            raise ValueError("同名 Colab 实例已存在")
        self.check_release_request()
        self.state.update(phase="allocating", cleanup="pending", before=list(before),
                          deadline=time.time() + self.lock["runtime"]["deadlineSeconds"])
        self.state["usage"]["before"] = usage
        self.save("已记录实例申请意图")
        self.vm.until = self.state["deadline"] - 60
        # 已受理的申请先核对 endpoint，再响应在途的释放请求。
        self.vm.check_request = None
        try:
            self.vm.allocate()
        except ColabError as exc:
            if "412" in str(exc):
                now, _ = self.vm.snapshot()
                if set(now) == set(before):
                    self.state.update(phase="refused", cleanup="not_allocated")
                    self.save("服务端拒绝分配")
            raise
        sessions, usage = self.vm.snapshot()
        self.bind(sessions)
        self.state.update(phase="allocated")
        self.state["usage"]["during"] = usage
        self.save("已分配标准 CPU")
        self.vm.check_request = self.check_release_request

    def collect(self, target, case, attempt, sealed):
        ids = identity(self.lock, target, case, attempt["id"])
        if (sealed.get("identity") != ids or type(sealed.get("size")) is not int or
                not 0 < sealed["size"] <= 32 * 1024 * 1024 + 131072):
            raise ValueError("远端封存记录与本次尝试不匹配")
        base = self.folder / "targets" / target["role"] / case["caseId"] / attempt["id"]
        base.mkdir(parents=True, exist_ok=True)
        archive = base / "evidence.zip"
        if not archive.is_file() or file_sha(archive) != sealed["sha256"]:
            part = base / "evidence.zip.part"
            for index in range(2):
                try:
                    self.vm.download(attempt["id"], part)
                    if part.stat().st_size != sealed["size"] or file_sha(part) != sealed["sha256"]:
                        raise ColabError("证据包校验失败")
                    part.replace(archive)
                    break
                except (ColabError, OSError):
                    if index:
                        raise
        write(base / "receipt.json", sealed)
        try:
            open_sealed(archive, sealed, ids, case)
        except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as exc:
            # 已核对远端包摘要。重下载不能补回远端未封存的成员，保存现场供复核。
            attempt["evidenceError"] = str(exc)
        attempt["status"] = "collected"
        self.save(f"已取回 {target['role']}/{case['caseId']}/{attempt['id']}", role=target["role"],
                  caseId=case["caseId"], attemptId=attempt["id"])

    def attempt(self, target, case, retry):
        key = target["role"] + "/" + case["caseId"]
        history = self.state["attempts"].setdefault(key, [])
        if retry and (not history or history[-1]["status"] not in ("collected", "lost")):
            raise ValueError("只有已封存或已确认进程终止的尝试可以显式重跑")
        if not history or retry:
            history.append({"id": secrets.token_hex(12), "status": "intent"})
            self.save("已固定用例尝试 " + key, role=target["role"], caseId=case["caseId"],
                      attemptId=history[-1]["id"])
        attempt = history[-1]
        if attempt["status"] in ("collected", "lost"):
            return
        request = {"role": target["role"], "caseId": case["caseId"], "attemptId": attempt["id"],
                   "planSha256": self.state["lockSha256"], "deadline": self.state["deadline"] - 60}
        errors = 0
        while time.time() < self.state["deadline"] - 60:
            self.check_release_request()
            try:
                receipt = self.vm.job("poll", request)
                if receipt["status"] == "absent":
                    if attempt["status"] == "running":
                        raise ColabError("先前已启动的尝试目录消失")
                    receipt = self.vm.job("start", request)
                if receipt["status"] == "done":
                    self.collect(target, case, attempt, receipt)
                    return
                if receipt["status"] == "lost":
                    attempt["status"] = "lost"
                    self.save("远端进程已终止且缺少封存结果 " + key, role=target["role"],
                              caseId=case["caseId"], attemptId=attempt["id"])
                    return
                if receipt["status"] != "running":
                    raise ColabError("远端尝试归属或进程状态不明")
                if attempt["status"] != "running":
                    attempt["status"] = "running"
                    self.save("正在运行 " + key, role=target["role"], caseId=case["caseId"], attemptId=attempt["id"])
                errors = 0
            except ColabError:
                errors += 1
                if errors >= 3:
                    raise
            time.sleep(min(2, max(0, self.state["deadline"] - 60 - time.time())))
        raise ColabError("用例已达取证预留时段")

    def advance(self, retry=None):
        if self.state["cleanup"] != "pending":
            return
        self.check_release_request()
        sessions, _ = self.vm.snapshot()
        if not self.bind(sessions):
            self.state.update(cleanup="released", phase="gone")
            self.save("服务端已回收原实例")
            return
        self.vm.until = self.state["deadline"] - 60
        try:
            self.vm.bootstrap(self.folder, self.lock, self.state["lockSha256"])
        except ColabTimeout:
            # 新实例可能在材料上传时超时。bootstrap 先核对归属和已传字节，可接续同一份材料。
            if time.time() >= self.vm.until:
                raise
            self.check_release_request()
            self.save("准备材料超时，正在原实例继续上传")
            self.vm.bootstrap(self.folder, self.lock, self.state["lockSha256"])
        self.state.update(phase="executing")
        self.save("远端材料校验完成")
        pairs = [(t, c) for t in self.lock["targets"] for c in self.lock["cases"]]
        if retry and retry not in [t["role"] + "/" + c["caseId"] for t, c in pairs]:
            raise ValueError("--retry 未命中已锁定的目标和用例")
        for target, case in pairs:
            self.attempt(target, case, target["role"] + "/" + case["caseId"] == retry)
        self.state.pop("error", None)

    def release(self):
        self.vm.check_request = None
        if self.state["cleanup"] != "pending":
            return
        self.vm.until = time.time() + 50
        sessions, _ = self.vm.snapshot()
        if self.bind(sessions):
            self.state["phase"] = "releasing"
            self.save("已记录具名实例回收意图")
            self.vm.stop()
        for _ in range(5):
            current, usage = self.vm.snapshot()
            if self.state["endpoint"] not in current:
                self.state.update(cleanup="released", phase="finished")
                self.state["usage"]["after"] = usage
                self.save("服务端已确认释放本次实例")
                return
            time.sleep(1)
        raise ColabError("释放后仍能查到本次分配")

    def harvest(self):
        """截止或执行中断时，在释放之前补收已封存的结果。"""
        self.vm.check_request = None
        deadline = time.time() + 25
        self.vm.until = deadline
        sessions, _ = self.vm.snapshot()
        if not self.bind(sessions):
            return
        pending = [(t, c, attempt)
                   for t in self.lock["targets"] for c in self.lock["cases"]
                   for attempt in self.state["attempts"].get(t["role"] + "/" + c["caseId"], [])
                   if attempt["status"] != "collected"]
        for index, (target, case, attempt) in enumerate(pending):
            # 每次只分配剩余时间的一份，既给后续尝试留出机会，也避免逐次重置时限拖延回收。
            now = time.time()
            if now >= deadline:
                self.save("补取证据时限已到")
                break
            self.vm.until = now + (deadline - now) / (len(pending) - index)
            req = {"role": target["role"], "caseId": case["caseId"], "attemptId": attempt["id"],
                   "planSha256": self.state["lockSha256"]}
            try:
                result = self.vm.job("poll", req)
                if result["status"] == "done":
                    self.collect(target, case, attempt, result)
            except (OSError, ValueError, RuntimeError, KeyError, TypeError, zipfile.BadZipFile) as exc:
                self.save(f"补取尝试 {attempt['id']} 失败 {exc}")
