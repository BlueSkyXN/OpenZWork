"""独立核对固定输入、各次尝试的证据和实例回收状态。"""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

from plan import case_package, encoded, file_sha, load_run, member, read, sha, write

LIMIT = 32 * 1024 * 1024
STATUSES = ("passed", "product_failed", "blocked", "inconclusive")


def identity(lock, target, case, attempt):
    return {"runId": lock["runId"], "planSha256": sha(encoded(lock)), "role": target["role"],
            "targetDigest": target["digest"], "caseId": case["caseId"], "caseDigest": case["digest"],
            "attemptId": attempt, "runnerDigest": lock["runnerDigest"]}


def archive_members(path):
    if path.stat().st_size > LIMIT + 131072:
        raise ValueError("证据包过大")
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        names = [member(i.filename) for i in infos]
        if (len(names) > 256 or len(set(names)) != len(names)
                or sum(i.file_size for i in infos) > LIMIT + 65536):
            raise ValueError("证据包目录、大小或重复成员无效")
        return {n: archive.read(n) for n in names}


def open_sealed(path, rec, ids, case):
    if rec["identity"] != ids or path.stat().st_size != rec["size"] or file_sha(path) != rec["sha256"]:
        raise ValueError("证据包身份、大小或 SHA-256 不一致")
    data = archive_members(path)
    manifest = json.loads(data.pop("manifest.json"))
    actual = {p: {"sha256": sha(b), "size": len(b)} for p, b in data.items()}
    allowed = set(case["evidence"] + case.get("optionalEvidence", []))
    if manifest["identity"] != ids or manifest["files"] != actual or not set(actual) <= allowed:
        raise ValueError("证据成员与清单不一致")
    remote = json.loads(data["report.json"])
    if remote["identity"] != ids or remote["status"] not in STATUSES:
        raise ValueError("报告的用例、尝试或状态不匹配")
    if remote["status"] in ("passed", "product_failed") and not set(case["evidence"]) <= set(data):
        raise ValueError("缺少必需证据文件")
    return data, remote


def builtin_checks(case_id, data, folder, target):
    obs = json.loads(data["observations.json"])
    if case_id == "electron-plugin-restart":
        wd = json.loads(data["wdio-summary.json"])
        spec = "test/e2e/plugins/installation/plugin-management-persistence-source.test.ts"
        title = "重启保留 user-scope 状态，删除来源后保留安装并可重新关联"
        rows = [r for r in wd["results"] if r["file"].endswith(spec) and
                (r.get("title") == title or (r.get("fullTitle") or "").endswith(title))]
        collected = len(rows) == 1 and not (rows[0].get("skipped") or rows[0].get("pending")
                                            or any(rows[0].get(key) in ("skipped", "pending") for key in ("state", "status")))
        return {"selected_spec": collected, "required_case_passed": collected and rows[0]["passed"] is True
                and wd["exitCode"] == obs["wdioExit"] == 0 and not wd["stability"].get("infraFailureCount")
                and not wd["stability"].get("flakyCount")}
    expected = (folder / "inputs/challenge.txt").read_bytes()
    if case_id == "web-task-reload":
        answer = "OZ_WEB_RESULT " + expected.decode().strip()
        for n in ("before.png", "after.png"):
            if not data[n].startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("浏览器截图无效")
        return {"composer_ready": obs["composer"] is True, "same_task": bool(obs["beforeId"] and obs["beforeId"] == obs["afterId"]),
                "answer_before": obs["before"] == answer, "answer_after": obs["after"] == answer,
                "read_once": obs["steps"] == ["read", "web_answer"]}
    first = obs["first"]
    if case_id == "cli-session-resume":
        second = obs["second"]
        return {"same_session": bool(first["session"] and first["session"] == second.get("session")
                                     and first["exit"] == second.get("exit") == 0),
                "prior_marker": second.get("reply") == "OZ_RESUMED " + expected.decode().strip(),
                "write_once": obs["steps"] == ["read", "write", "written", "resume"],
                "copy_matches_input": data["copy.txt"] == expected}
    if case_id != "headless-cli-file-roundtrip":
        raise ValueError("未知内置用例")
    return {"release_version": obs["version"] == target["version"], "cli_exit_zero": first["exit"] == 0,
            "tool_sequence": obs["steps"] == ["read", "write", "written"],
            "agent_completed": first["reply"] == "OZ_FILE_COPY_COMPLETE",
            "original_matches_input": data["source.txt"] == expected,
            "copy_matches_input": data["copy.txt"] == expected,
            "new_file_in_workspace": obs["newRegularFile"] is True}


def local_checks(case, data, folder, target, ids, trusted):
    if case["builtin"]:
        return builtin_checks(case["caseId"], data, folder, target)
    src = trusted.get(case["caseId"])
    if not src:
        raise ValueError("复核临时用例需要 --case-dir 指定可信的本机用例目录")
    spec, _ = case_package(Path(src), False)
    if spec["digest"] != case["digest"]:
        raise ValueError("本机用例与固定校验代码摘要不匹配")
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        entries = base / "evidence"
        for path, content in data.items():
            dest = entries / member(path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
        write(base / "context.json", {"identity": ids, "target": target, "inputs": str(folder / "inputs")})
        proc = subprocess.run([sys.executable, "-I", "-B", str(Path(src) / spec["verify"]), "--context",
                               str(base / "context.json"), "--evidence", str(entries)],
                              text=True, capture_output=True, cwd=base, timeout=30)
        if proc.returncode:
            raise ValueError("本机校验器执行失败")
        return json.loads(proc.stdout)["checks"]


def attempt_result(folder, lock, target, case, attempt, trusted):
    ids = identity(lock, target, case, attempt)
    base = folder / "targets" / target["role"] / case["caseId"] / attempt
    path = base / "evidence.zip"
    row = {"attemptId": attempt, "status": "inconclusive", "assertions": {}}
    try:
        receipt = base / "receipt.json"
        if not receipt.is_file():
            raise ValueError("缺少本次尝试的封存回执")
        if not path.is_file():
            raise ValueError("已有封存回执，尚缺本次尝试的证据包")
        rec = read(receipt)
        data, remote = open_sealed(path, rec, ids, case)
        row["evidence"] = str(path.relative_to(folder))
        environment = remote.get("environment", {})
        row["environment"] = {key: environment[key] for key in ("os", "nodeVersion", "chromedriver")
                              if key in environment}
        if case["caseId"] == "web-task-reload" and "observations.json" in data:
            chromium = json.loads(data["observations.json"]).get("chromiumVersion")
            if chromium:
                row["environment"]["chromiumVersion"] = chromium
        if remote["status"] in ("blocked", "inconclusive"):
            row.update(status=remote["status"], reason=remote.get("reason", "未执行完整断言"))
            return row
        items = remote["assertions"]
        checks = {a["id"]: a for a in items}
        required = set(case["requiredAssertions"])
        if not required or len(checks) != len(items) or set(checks) != required:
            raise ValueError("必需断言缺失、重复或含计划外断言")
        local = local_checks(case, data, folder, target, ids, trusted)
        if set(local) != required or any(type(v) is not bool for v in local.values()):
            raise ValueError("本机校验器没有返回每个断言的布尔结果")
        for key, a in checks.items():
            if ("expected" not in a or "actual" not in a or a.get("evidence") not in data
                    or a["state"] not in ("pass", "fail") or (a["state"] == "pass") != local[key]):
                raise ValueError(f"断言 {key} 的观察值、证据或两端核对结果不一致")
        status = "passed" if all(local.values()) else "product_failed"
        if status != remote["status"]:
            raise ValueError("远端结论与断言不一致")
        row.update(status=status, assertions={key: checks[key] for key in case["requiredAssertions"]})
        if case["caseId"] == "electron-plugin-restart":
            row["testSources"] = json.loads(data["observations.json"])["testSources"]
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        row.update(status="inconclusive", assertions={}, reason=str(exc))
    return row


def compare(a, b):
    if {a["status"], b["status"]} - {"passed", "product_failed"} or a.get("testSources") != b.get("testSources"):
        return {"outcome": "incomparable"}
    labels = {("passed", "passed"): "both_passed", ("passed", "product_failed"): "regression_candidate",
              ("product_failed", "passed"): "candidate_fixed", ("product_failed", "product_failed"): "both_failed"}
    diff = None
    for key, left in a["assertions"].items():
        right = b["assertions"][key]
        if left["state"] != right["state"] or (left["state"] == "fail" and left["actual"] != right["actual"]):
            diff = {"assertion": key, "baseline": left["actual"], "candidate": right["actual"]}
            break
    return {"outcome": labels[a["status"], b["status"]], "firstDifference": diff}


def render(folder, report):
    write(folder / "report.json", report)
    counts = report["counts"]
    targets = []
    for target in report["versions"]:
        label = target.get("tag") or target.get("version") or target["kind"]
        targets.append(f"- {target['role']} · {label} · `{target['digest']}`")
    lines = ["# Colab 远程 E2E", "", f"运行 `{report['runId']}`，资源状态 `{report['cleanup']}`，退出码 {report['exitCode']}。",
             "", *targets,
             "", f"计划 {counts['planned']} 项，可判定 {counts['passed'] + counts['product_failed']} 项。"
             f"通过 {counts['passed']}，产品失败 {counts['product_failed']}，环境受阻 {counts['blocked']}，"
             f"证据不足 {counts['inconclusive']}。"]
    if report["error"]:
        lines.extend(["", report["error"]])
    lines.extend(["", "| 目标 | 用例 | 结果 | 完成的断言 | 证据 |", "| --- | --- | --- | ---: | --- |"])
    for role, cases in report["targets"].items():
        for case_id, result in cases.items():
            path = result.get("evidence")
            link = f"[证据]({path})" if path else "尚无完整证据"
            lines.append(f"| {role} | {case_id} | {result['status']} | {len(result['assertions'])} | {link} |")
            if result.get("reason"):
                lines.append(f"| | | {str(result['reason']).replace('|', '/').replace(chr(10), ' ')[:200]} | | |")
    for case_id, diff in report["comparisons"].items():
        lines += ["", f"- {case_id} · {diff['outcome']}"]
        if diff.get("firstDifference"):
            lines.append("  " + json.dumps(diff["firstDifference"], ensure_ascii=False))
    if report["usage"]:
        lines += ["", "| 账户用量快照 | 活动分配 | 计算单元/小时 | 余额 |", "| --- | ---: | ---: | ---: |"]
        for key, label in (("before", "申请前"), ("during", "分配后"), ("after", "释放后")):
            usage = report["usage"].get(key)
            if usage:
                lines.append(f"| {label} | {usage['assignments']} | {usage.get('rate', '—')} | {usage.get('balance', '—')} |")
    lines += ["", "[完整报告](report.json) · [运行记录](events.jsonl)"]
    (folder / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf8")


def load_verified_run(folder):
    lock, state = load_run(folder)
    if file_sha(folder / "runner.zip") != lock["bundleSha256"]:
        raise ValueError("运行计划或固定运行器已变更")
    for path, expected in lock["uploads"].items():
        if file_sha(folder / member(path)) != expected:
            raise ValueError(f"本机输入不匹配 {path}")
    return lock, state


def review(folder, trusted):
    lock, state = load_verified_run(folder)
    targets = {}
    for target in lock["targets"]:
        role = target["role"]
        targets[role] = {}
        for case in lock["cases"]:
            key = case["caseId"]
            attempts = state["attempts"].get(f"{role}/{key}", [])
            history = [attempt_result(folder, lock, target, case, a["id"], trusted) for a in attempts]
            if not history:
                current = {"status": "blocked", "assertions": {}, "reason": state.get("error", "用例未进入执行")}
            else:
                current = dict(history[-1])
            current["attempts"] = history
            targets[role][key] = current
    comparisons = {}
    if "baseline" in targets:
        comparisons = {k: compare(targets["baseline"][k], v) for k, v in targets["candidate"].items()}
    statuses = {v["status"] for v in targets["candidate"].values()}
    if state["cleanup"] == "pending":
        code = 3
    elif "product_failed" in statuses:
        code = 1
    elif statuses != {"passed"} or any(v["outcome"] == "incomparable" for v in comparisons.values()):
        code = 2
    else:
        code = 0 if state["cleanup"] == "released" else 2
    rows = [row for cases in targets.values() for row in cases.values()]
    counts = {status: sum(row["status"] == status for row in rows) for status in STATUSES}
    counts["planned"] = len(rows)
    result = {"schemaVersion": 1, "runId": lock["runId"], "targets": targets, "counts": counts, "comparisons": comparisons,
              "cleanup": state["cleanup"], "usage": state.get("usage", {}), "exitCode": code,
              "versions": lock["targets"], "error": state.get("error")}
    render(folder, result)
    return code


def legacy(folder):
    """兼容原型的未编号格式，只承认其实际实现的文件往返场景。"""
    inp = read(folder / "input.json")
    lines = (folder / "events.jsonl").read_text(encoding="utf8").splitlines()
    events = {e["stage"]: e for e in map(json.loads, lines)}
    after = events.get("sessions-after", {})
    released = (events.get("release", {}).get("exit") == after.get("exit") == 0
                and "Session terminated." in events["release"]["output"] and inp["session"] not in after["output"]
                and ("No active sessions found on server." in after["output"] or " | Hardware:" in after["output"]))
    if not released:
        return 3
    path = folder / "evidence.zip"
    if f"REMOTE_SHA256 {file_sha(path)}" not in events.get("verify-transfer", {}).get("output", ""):
        return 2
    data = archive_members(path)
    remote = json.loads(data["report.json"])
    required = {"release_version", "cli_exit_zero", "tool_sequence", "agent_completed", "original_matches_input",
                "copy_matches_input", "new_file_in_workspace"}
    ok = (remote["case"] == "headless-cli-file-roundtrip" and inp["case"] == "Agent reads a random file and writes a verified copy"
          and remote["status"] == "passed" and all(remote["checks"].get(k) is True for k in required)
          and (remote["run"], remote["tag"], remote["commit"]) == (inp["run"], inp["tag"], inp["commit"])
          and remote["environment"]["asset_sha256"] == inp["asset"]["digest"].removeprefix("sha256:")
          and (folder / "challenge.txt").read_bytes() == inp["challenge"].encode() == data["source.txt"] == data["copy.txt"])
    return 0 if ok else 2
