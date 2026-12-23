"""通过运行器入口和证据协议验证旁路。整个套件不连接 Colab。"""
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
from threading import Event
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "scripts/colab-e2e"
sys.path.insert(0, str(TOOL))

from colab import Colab, ColabError, ColabTimeout, parse_sessions
from evidence import identity, review, builtin_checks
from product import SPEC, TITLE
import worker
from lifecycle import Run, writer
from plan import freeze, read, resolve, sha, write
from product import run_electron
from prepare import prepare
from run import catalog


class EntryContract(unittest.TestCase):
    def cli(self, *args):
        return subprocess.run([sys.executable, "-B", str(TOOL / "run.py"), *map(str, args)],
                              encoding="utf8", capture_output=True, timeout=25)

    @patch("prepare.download", side_effect=AssertionError("offline"))
    @patch("platform.system", return_value="Linux")
    @patch("platform.machine", return_value="x86_64")
    def test_verified_package_launcher(self, *_):
        node = subprocess.check_output(["node", "-v"], text=True).strip().lstrip("v")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / "packages/candidate.tar.gz"
            archive.parent.mkdir()
            for names, expected in [(("zcode",), "zcode"), (("openzwork",), "openzwork"),
                                    (("zcode", "openzwork"), "openzwork"), (("other",), None)]:
                with self.subTest(names=names):
                    with tarfile.open(archive, "w:gz") as tar:
                        for name in names:
                            entry = tarfile.TarInfo("zcode/" + name)
                            entry.mode = 0o755
                            tar.addfile(entry)
                    target = {"role": "candidate", "kind": "local-package", "node": node,
                              "size": archive.stat().st_size, "digest": hashlib.sha256(archive.read_bytes()).hexdigest()}
                    if expected:
                        result = prepare(root, target, {"requires": []})
                        self.assertEqual(Path(result["launcher"]).name, expected)
                        self.assertTrue(Path(result["launcher"]).is_file())
                    else:
                        with self.assertRaisesRegex(ValueError, "zcode/openzwork"):
                            prepare(root, target, {"requires": []})

    def test_list_and_dry_run(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            archive = base / "candidate.tar.gz"
            archive.write_bytes(b"offline input")
            config = {"schemaVersion": 1, "targets": [{"role": "candidate", "kind": "local-package",
                      "path": archive.name, "expectedVersion": "1.2.3", "node": "24.14.0"}],
                      "cases": ["headless-cli-file-roundtrip"]}
            plan = base / "plan.json"
            plan.write_text(json.dumps(config))
            result = self.cli("--list-cases", "--runs-dir", base / "runs")
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ("headless-cli-file-roundtrip", "cli-session-resume", "web-task-reload", "electron-plugin-restart"):
                self.assertIn(name, result.stdout)
            result = self.cli("--plan", plan, "--dry-run", "--runs-dir", base / "runs")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(hashlib.sha256(archive.read_bytes()).hexdigest(), result.stdout)
            self.assertFalse((base / "runs").exists())
            config["cases"] *= 2
            plan.write_text(json.dumps(config))
            self.assertEqual(self.cli("--plan", plan, "--dry-run").returncode, 2)


class SimulatedColab:
    """只模拟云端回执。运行器按常规路径执行、核验和回收。"""
    def __init__(self, folder, lose_reply=False, fail_candidate=False):
        self.folder = folder
        self.lock = read(folder / "plan.lock.json")
        self.until = None
        self.assignments = {"foreign": "unrelated"}
        self.lose_reply = lose_reply
        self.fail_candidate = fail_candidate
        self.starts = []
        self.jobs = {}
        self.stops = 0
        self.allocations = 0

    def snapshot(self):
        return dict(self.assignments), {"assignments": len(self.assignments)}

    def allocate(self):
        self.allocations += 1
        self.assignments["owned"] = self.lock["session"]

    def stop(self):
        self.stops += 1
        del self.assignments["owned"]

    def bootstrap(self, *args):
        pass

    def seal(self, req):
        role, key, attempt = req["role"], req["caseId"], req["attemptId"]
        target, = [t for t in self.lock["targets"] if t["role"] == role]
        case, = [c for c in self.lock["cases"] if c["caseId"] == key]
        ids = identity(self.lock, target, case, attempt)
        original = (self.folder / "inputs/challenge.txt").read_bytes()
        failed = role == "candidate" and self.fail_candidate
        assertions = []
        for name in case["requiredAssertions"]:
            ok = not (failed and name == "copy_matches_input")
            assertions.append({"id": name, "expected": True, "actual": ok, "state": "pass" if ok else "fail",
                               "evidence": "observations.json"})
        report = {"identity": ids, "status": "product_failed" if failed else "passed", "assertions": assertions}
        observations = {"version": "1.2.3", "first": {"exit": 0, "reply": "OZ_FILE_COPY_COMPLETE"},
                        "steps": ["read", "write", "written"], "newRegularFile": True}
        data = {"source.txt": original, "copy.txt": b"wrong" if failed else original,
                "observations.json": json.dumps(observations).encode(), "report.json": json.dumps(report).encode()}
        manifest = {n: {"sha256": sha(b), "size": len(b)} for n, b in data.items()}
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name, raw in data.items():
                archive.writestr(name, raw)
            archive.writestr("manifest.json", json.dumps({"files": manifest, "identity": ids}))
        content = buffer.getvalue()
        return ({"status": "done", "identity": ids, "size": len(content), "sha256": sha(content)}, content)

    def job(self, action, req):
        key = req["attemptId"]
        if action == "start" and key not in self.jobs:
            self.starts.append(key)
            self.jobs[key] = self.seal(req)
            if self.lose_reply:
                self.lose_reply = False
                raise ColabError("模拟控制连接丢失")
        return self.jobs[key][0] if key in self.jobs else {"status": "absent"}

    def download(self, attempt, path):
        path.write_bytes(self.jobs[attempt][1])


class EvidenceAndRecovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        (base / "a.tgz").write_bytes(b"fixture")
        targets = [{"role": role, "kind": "local-package", "path": "a.tgz",
                    "expectedVersion": "1.2.3", "node": "24.14.0"} for role in ("baseline", "candidate")]
        plan = {"schemaVersion": 1, "targets": targets, "cases": ["headless-cli-file-roundtrip"]}
        self.folder, _ = freeze(base / "runs", resolve(plan, base))
        self.addCleanup(patch.stopall)
        patch("lifecycle.time.sleep", return_value=None).start()

    def test_two_versions_exact_assertion_and_no_duplicate_on_lost_reply(self):
        vm = SimulatedColab(self.folder, lose_reply=True, fail_candidate=True)
        run = Run(self.folder, vm)
        run.allocate()
        run.advance()
        resumed = Run(self.folder, vm)
        resumed.advance()
        self.assertEqual(len(vm.starts), 2)
        self.assertEqual(vm.allocations, 1)
        self.assertEqual(review(self.folder, {}), 3)
        resumed.release()
        self.assertEqual(vm.assignments, {"foreign": "unrelated"})
        self.assertEqual(review(self.folder, {}), 1)
        diff = read(self.folder / "report.json")["comparisons"]["headless-cli-file-roundtrip"]
        self.assertEqual((diff["outcome"], diff["firstDifference"]["assertion"]),
                         ("regression_candidate", "copy_matches_input"))

    def test_verified_artifact_is_bound_to_attempt_and_checksum(self):
        vm = SimulatedColab(self.folder)
        run = Run(self.folder, vm)
        run.allocate()
        run.advance()
        run.release()
        self.assertEqual(review(self.folder, {}), 0)
        receipt, = (self.folder / "targets/candidate").rglob("receipt.json")
        rec = read(receipt)
        rec["identity"]["caseId"] = "web-task-reload"
        write(receipt, rec)
        self.assertEqual(review(self.folder, {}), 2)
        rec["identity"]["caseId"] = "headless-cli-file-roundtrip"
        write(receipt, rec)
        receipt.with_name("evidence.zip").write_bytes(b"changed")
        self.assertEqual(review(self.folder, {}), 2)

    def test_catalog_only_links_reports_with_intact_locked_materials(self):
        vm = SimulatedColab(self.folder)
        run = Run(self.folder, vm)
        run.allocate()
        run.advance()
        run.release()
        self.assertEqual(review(self.folder, {}), 0)
        report = self.folder / "report.json"

        def listed():
            return next(case["lastPassingReport"] for case in catalog(self.folder.parent)
                        if case["caseId"] == "headless-cli-file-roundtrip")

        self.assertEqual(listed(), str(report))
        for name in ("runner.zip", "packages/candidate.tar.gz", "report.json"):
            with self.subTest(name=name):
                path = self.folder / name
                saved = path.read_bytes()
                path.write_bytes(b"{}")
                try:
                    self.assertIsNone(listed())
                finally:
                    path.write_bytes(saved)

    def test_staging_timeout_reuses_the_allocation_and_attempts(self):
        vm = SimulatedColab(self.folder)
        with patch.object(vm, "bootstrap", side_effect=[ColabTimeout("staging timeout"), None]) as stage:
            run = Run(self.folder, vm)
            run.allocate()
            run.advance()
            run.release()
        self.assertEqual(stage.call_count, 2)
        self.assertEqual(vm.allocations, 1)
        self.assertEqual(len(vm.starts), 2)
        self.assertEqual(review(self.folder, {}), 0)

    def test_harvest_reserves_time_for_later_attempts_without_extending_the_round(self):
        vm = SimulatedColab(self.folder)
        run = Run(self.folder, vm)
        run.allocate()
        case = "headless-cli-file-roundtrip"
        bad, slow, ready = [{"id": char * 24, "status": "running"} for char in "abc"]
        run.state["attempts"] = {"baseline/" + case: [bad, slow], "candidate/" + case: [ready]}
        vm.jobs[ready["id"]] = vm.seal({"role": "candidate", "caseId": case, "attemptId": ready["id"]})
        now = 100
        windows = []

        def poll(action, request):
            nonlocal now
            self.assertEqual(action, "poll")
            key = request["attemptId"]
            windows.append((key, now, vm.until))
            if key == bad["id"]:
                now += 1
                return {"status": "done", "size": 0}
            if key == slow["id"]:
                now = vm.until
                raise ColabTimeout("模拟补收超时")
            return vm.jobs[key][0]

        with patch("lifecycle.time.time", side_effect=lambda: now), patch.object(vm, "job", side_effect=poll):
            run.harvest()
        self.assertEqual([key for key, _, _ in windows], [bad["id"], slow["id"], ready["id"]])
        for _, start, end in windows:
            self.assertGreater(end, start)
            self.assertLessEqual(end, 125)
        self.assertEqual([item["status"] for item in (bad, slow, ready)], ["running", "running", "collected"])
        events = (self.folder / "events.jsonl").read_text(encoding="utf8")
        for attempt in (bad, slow):
            self.assertIn("补取尝试 " + attempt["id"] + " 失败", events)
        self.assertTrue((self.folder / "targets" / "candidate" / case / ready["id"] / "receipt.json").is_file())
        run.release()
        self.assertEqual(vm.stops, 1)

    def test_interrupted_attempt_summary_explains_missing_receipt(self):
        run = Run(self.folder, SimulatedColab(self.folder))
        run.allocate()
        run.state["attempts"]["baseline/headless-cli-file-roundtrip"] = [{"id": "a" * 24, "status": "running"}]
        run.state["error"] = "已收到本次运行的提前释放请求"
        run.release()
        self.assertEqual(review(self.folder, {}), 2)
        summary = (self.folder / "summary.md").read_text(encoding="utf8")
        self.assertIn("提前释放", summary)
        self.assertIn("封存回执", summary)
        self.assertNotIn(str(self.folder), summary)

    def test_unknown_endpoint_and_reused_alias_do_not_get_stopped(self):
        vm = SimulatedColab(self.folder)
        run = Run(self.folder, vm)
        run.allocate()
        vm.assignments["owned"] = "?"
        vm.assignments["different"] = run.lock["session"]
        with self.assertRaises(ColabError):
            run.release()
        self.assertEqual(vm.stops, 0)
        self.assertEqual(read(self.folder / "state.json")["cleanup"], "pending")

    def test_valid_transfer_with_missing_assertion_is_inconclusive(self):
        vm = SimulatedColab(self.folder)
        run = Run(self.folder, vm)
        run.allocate()
        run.advance()
        run.release()
        path, = (self.folder / "targets/candidate").rglob("evidence.zip")
        with zipfile.ZipFile(path) as archive:
            data = {p: archive.read(p) for p in archive.namelist()}
        report = json.loads(data["report.json"])
        report["assertions"].pop()
        data["report.json"] = json.dumps(report).encode()
        manifest = json.loads(data["manifest.json"])
        manifest["files"]["report.json"] = {"sha256": sha(data["report.json"]), "size": len(data["report.json"])}
        data["manifest.json"] = json.dumps(manifest).encode()
        with zipfile.ZipFile(path, "w") as archive:
            for name, raw in data.items():
                archive.writestr(name, raw)
        receipt = path.with_name("receipt.json")
        updated = read(receipt)
        updated.update(size=path.stat().st_size, sha256=sha(path.read_bytes()))
        write(receipt, updated)
        self.assertEqual(review(self.folder, {}), 2)
        row = read(self.folder / "report.json")["targets"]["candidate"]["headless-cli-file-roundtrip"]
        self.assertEqual(row["status"], "inconclusive")
        self.assertIn("断言", row["reason"])

    def test_empty_or_unrecognized_snapshot_never_proves_release(self):
        self.assertEqual(parse_sessions("[colab] No active sessions found on server."), {})
        with self.assertRaises(ColabError):
            parse_sessions("server unavailable")
        with self.assertRaises(ColabError):
            parse_sessions("[colab] No active sessions found on server.\n[a] ep | Hardware: CPU | Shape: STANDARD | Variant: DEFAULT")

    def test_second_terminal_requests_release_from_active_owner(self):
        vm = SimulatedColab(self.folder)
        with writer(self.folder):
            owner = Run(self.folder, vm)
            owner.allocate()
            child = subprocess.Popen([sys.executable, "-B", str(TOOL / "run.py"), "--release", str(self.folder)],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf8")
            self.addCleanup(lambda: child.kill() if child.poll() is None else None)
            for _ in range(100):
                if (self.folder / "release-request.json").is_file():
                    break
                Event().wait(.025)
            with self.assertRaisesRegex(RuntimeError, "提前释放"):
                owner.advance()
            owner.release()
        stdout, stderr = child.communicate(timeout=6)
        self.assertEqual(child.returncode, 0, stdout + stderr)
        self.assertEqual(vm.starts, [])
        self.assertEqual(vm.assignments, {"foreign": "unrelated"})


class LocalTransport(Colab):
    """在临时目录执行同一批 Jupyter 代码，仅替换分配、网络传输和用量服务。"""
    def __init__(self, root, session):
        super().__init__(session)
        self.root = str(root / session)
        self.allocated = False

    def cmd(self, *args, payload=None, timeout=60):
        op = args[0]
        if op == "sessions":
            if self.allocated:
                return f"[{self.session}] vm1 | Hardware: CPU | Shape: STANDARD | Variant: DEFAULT"
            return "[colab] No active sessions found on server."
        if op == "usage":
            return f"Current balance: 1.00 compute units\nUsage rate: 0.00/hr\nActive assignments: {int(self.allocated)}"
        if op == "new":
            self.allocated = True
        elif op == "stop":
            self.allocated = False
        elif op == "exec" and self.allocated:
            return subprocess.check_output([sys.executable, "-B", "-c", payload], timeout=timeout, text=True)
        elif op == "download" and self.allocated:
            remote = args[-2].removeprefix("content/" + self.session + "/")
            shutil.copyfile(Path(self.root) / remote, args[-1])
        else:
            raise AssertionError(args)
        return ""


class TransportContract(unittest.TestCase):
    def test_wdio_home_reset_preserves_diagnostics_and_zero_is_not_a_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            attempt = Path(tmp).resolve()
            home, out = attempt / "home", attempt / "out"
            home.mkdir()
            out.mkdir()
            ctx = {"home": str(home), "environment": {"source": str(ROOT), "buildHome": str(attempt),
                   "path": os.defpath, "chromedriver": "fixture"}}

            def reset_home_then_fail(args, *, cwd, env, stdout, stderr):
                self.assertEqual(args[:2], ["dbus-run-session", "--"])
                shutil.rmtree(home)
                home.mkdir()
                stdout.write(b"fixture: no Electron session\n")
                write(Path(env["ZCODE_E2E_ARTIFACT_DIR"]) / "summary.json", {"exitCode": 1, "tests": {"results": []}})
                return subprocess.CompletedProcess(args, 1)

            with patch("product.subprocess.run", side_effect=reset_home_then_fail):
                with self.assertRaisesRegex(RuntimeError, "WDIO"):
                    run_electron(ctx, out, [], {})
            self.assertIn("no Electron session", (out / "wdio-diagnostics.txt").read_text())
            self.assertEqual(read(out / "wdio-summary.json")["results"], [])

    def test_skipped_title_is_not_proof_even_when_passed(self):
        with tempfile.TemporaryDirectory() as tmp:
            attempt = Path(tmp).resolve()
            out = attempt / "out"
            out.mkdir()
            ctx = {"home": str(attempt / "home"), "environment": {"source": str(ROOT), "buildHome": str(attempt),
                   "path": os.defpath, "chromedriver": "fixture"}}
            for status in ("skipped", "pending"):
                row = {"file": SPEC, "title": TITLE, "status": status, "passed": True}
                def skip(args, *, cwd, env, stdout, stderr):
                    write(Path(env["ZCODE_E2E_ARTIFACT_DIR"]) / "summary.json",
                          {"exitCode": 0, "tests": {"results": [row]}})
                    return subprocess.CompletedProcess(args, 0)
                with patch("product.subprocess.run", side_effect=skip):
                    with self.assertRaisesRegex(RuntimeError, "WDIO"):
                        run_electron(ctx, out, [], {})
                data = {"observations.json": b'{"wdioExit":0}', "wdio-summary.json": (out / "wdio-summary.json").read_bytes()}
                self.assertFalse(builtin_checks("electron-plugin-restart", data, attempt, {})["selected_spec"])

    def test_poll_prefers_seal_published_during_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = {"runId": "r", "runnerDigest": "d", "targets": [{"role": "candidate", "digest": "x"}],
                    "cases": [{"caseId": "case", "digest": "y"}]}
            req = {"attemptId":"a", "role":"candidate", "caseId":"case",
                   "planSha256": sha(json.dumps(lock, sort_keys=True, separators=(",", ":")).encode())}
            attempt = root / "attempts/a"
            attempt.mkdir(parents=True)
            write(root / "plan.lock.json", lock)
            write(attempt / "pid.json", {"pid": 1, "stamp": "was-live"})
            def exited(pid):
                write(attempt / "sealed.json", {"status": "done"})
                return None
            with patch("worker.process_stamp", side_effect=exited):
                self.assertEqual(worker.dispatch(root, "poll", req)["status"], "done")

    def test_kernel_upload_can_resume_from_partial_and_checks_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            vm = LocalTransport(root, "test-run")
            vm.allocated = True
            dest = Path(vm.root) / "inputs/file"
            dest.parent.mkdir(parents=True)
            data = b"data" * 1024
            local = root / "input"
            local.write_bytes(data)
            dest.with_suffix(".part").write_bytes(data[:13])
            vm.upload(local, "inputs/file", sha(data))
            self.assertEqual(data, dest.read_bytes())
            with self.assertRaises(ColabError):
                vm.upload(local, "inputs/file", sha(b"other"))

    @unittest.skipUnless(platform.system() == "Linux" and platform.machine() == "x86_64",
                         "远端工作进程运行在 Linux x86_64")
    def test_custom_driver_and_verifier_end_to_end_without_cloud(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            entry = base / "zcode"
            entry.write_text("#!/bin/sh\ncat input.txt\n")
            entry.chmod(0o755)
            package = base / "candidate.tgz"
            with tarfile.open(package, "w:gz") as tar:
                tar.add(entry, arcname="zcode/openzwork")
            case = base / "custom"
            case.mkdir()
            write(case / "case.json", {"schemaVersion": 1, "caseId": "local-example", "caseVersion": 1,
                  "targetKinds": ["local-package"], "driver": "case.py", "verify": "verify.py",
                  "inputs": ["sample.txt"], "evidence": ["report.json", "copy.txt"], "requiredAssertions": ["echo"]})
            (case / "case.py").write_text(
                "import pathlib,sys,json,subprocess\n"
                "ctx=json.loads(pathlib.Path(sys.argv[2]).read_text());out=pathlib.Path(sys.argv[4]);"
                "src=(pathlib.Path(ctx['inputs'])/'sample.txt').read_bytes();pathlib.Path('input.txt').write_bytes(src);"
                "data=subprocess.check_output([ctx['environment']['launcher']]);(out/'copy.txt').write_bytes(data);"
                "(out/'report.json').write_text(json.dumps({'identity':ctx['identity'],'status':'passed','assertions':"
                "[{'id':'echo','state':'pass','expected':True,'actual':data==src,'evidence':'copy.txt'}]}))")
            (case / "verify.py").write_text(
                "import sys,pathlib,json\nctx=json.loads(pathlib.Path(sys.argv[2]).read_text());"
                "print(json.dumps({'checks':{'echo':(pathlib.Path(ctx['inputs'])/'sample.txt').read_bytes()=="
                "(pathlib.Path(sys.argv[4])/'copy.txt').read_bytes()}}))")
            (base / "sample.txt").write_bytes(b"independent challenge\n")
            node = subprocess.check_output(["node", "--version"], text=True).strip().removeprefix("v")
            plan = {"schemaVersion": 1, "targets": [{"role": "candidate", "kind": "local-package", "node": node,
                     "path": "candidate.tgz"}], "inputs": {"sample.txt": "sample.txt"}, "cases": [{"path": "custom"}]}
            folder, trusted = freeze(base / "runs", resolve(plan, base))
            lock = read(folder / "plan.lock.json")
            run = Run(folder, LocalTransport(base, lock["session"]))
            run.allocate()
            try:
                run.advance()
            finally:
                run.release()
            self.assertEqual(review(folder, trusted), 0, read(folder / "report.json"))
            # 历史包不能自行选择在本机执行的校验脚本。
            self.assertEqual(review(folder, {}), 2)


if __name__ == "__main__":
    unittest.main()
