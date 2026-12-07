"""在按需分配的 Colab CPU 上验证 OpenZWork，并在本机复核证据。"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import zipfile

from colab import Colab
from evidence import attempt_result, legacy, load_verified_run, review
from lifecycle import Run, writer
from plan import HERE, DEFAULT_CASE, builtin_cases, case_package, freeze, load_run, read, resolve, write

DEFAULT_RUNS = HERE.parents[1] / "local/colab-e2e/runs"
ERRORS = (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError, zipfile.BadZipFile)


def catalog(runs):
    records = {}
    registered = {key: case_package(HERE / "cases" / key, True)[0] for key in builtin_cases()}
    if runs.is_dir():
        for p in sorted(runs.glob("*/report.json"), reverse=True):
            if len(records) == len(registered):
                break
            try:
                if not (p.parent / "plan.lock.json").is_file():
                    if DEFAULT_CASE not in records and legacy(p.parent) == 0:
                        records[DEFAULT_CASE] = str(p)
                    continue
                lock, state = load_verified_run(p.parent)
                report = read(p)
                if report["runId"] != lock["runId"]:
                    continue
                for case in lock["cases"]:
                    key = case["caseId"]
                    if key in records or key not in registered or case["digest"] != registered[key]["digest"]:
                        continue
                    for target in lock["targets"]:
                        role = target["role"]
                        history = state["attempts"].get(role + "/" + key, [])
                        recorded = report["targets"][role][key]
                        if not history or recorded["status"] != "passed" or recorded["attemptId"] != history[-1]["id"]:
                            continue
                        if attempt_result(p.parent, lock, target, case, recorded["attemptId"], {})["status"] == "passed":
                            records[key] = str(p)
                            break
            except ERRORS:
                continue
    catalog = []
    for key, spec in registered.items():
        entry = {k: spec[k] for k in ("caseId", "caseVersion", "action", "targetKinds", "requires")}
        entry["lastPassingReport"] = records.get(key)
        catalog.append(entry)
    return catalog


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    actions = p.add_mutually_exclusive_group()
    actions.add_argument("tag", nargs="?", help="Linux CLI Release 标签")
    actions.add_argument("--plan", type=Path)
    actions.add_argument("--verify", type=Path)
    actions.add_argument("--recover", type=Path)
    actions.add_argument("--release", type=Path)
    actions.add_argument("--list-cases", action="store_true")
    p.add_argument("--dry-run", action="store_true", help="仅执行本机预检")
    p.add_argument("--retry", metavar="ROLE/CASE")
    p.add_argument("--case-dir", type=Path, action="append", default=[], help="供离线复核的可信本地临时用例")
    p.add_argument("--runs-dir", type=Path, default=DEFAULT_RUNS)
    args = p.parse_args(argv)
    if args.retry and not args.recover:
        p.error("--retry 需要 --recover")
    if args.dry_run and any((args.verify, args.recover, args.release, args.list_cases)):
        p.error("--dry-run 用于标签或计划")
    runs = args.runs_dir.resolve()
    if args.list_cases:
        print(json.dumps(catalog(runs), indent=2, ensure_ascii=False))
        return 0
    trusted = {}
    for directory in args.case_dir:
        spec, _ = case_package(directory, False)
        trusted[spec["caseId"]] = str(directory.resolve())
    existing = args.verify or args.recover or args.release
    if existing:
        folder = existing.resolve(strict=True)
    else:
        if args.plan:
            input_plan, base = read(args.plan), args.plan.resolve().parent
        else:
            if not args.tag:
                p.error("请给出 Release 标签、--plan 或 --list-cases")
            input_plan = {"schemaVersion": 1, "targets": [{"role": "candidate", "kind": "release", "tag": args.tag}],
                          "cases": [DEFAULT_CASE]}
            base = Path.cwd()
        fixed = resolve(input_plan, base)
        if args.dry_run:
            print(json.dumps({"plan": fixed[0], "uploadFiles": {k: str(v) for k, v in fixed[2].items()},
                              "runnerMembers": sorted(fixed[1]), "caseSources": fixed[3]}, indent=2, ensure_ascii=False))
            return 0
        folder, trusted = freeze(runs, fixed)
        write(folder / "input.json", input_plan)
    print(f"运行目录 {folder}", flush=True)
    if args.verify and not (folder / "plan.lock.json").is_file():
        code = legacy(folder)
        print("原型 CLI 用例复核" + ("通过" if code == 0 else "未通过"))
        return code
    if args.release:
        lock, previous = load_run(folder)
        write(folder / "release-request.json", {"runId": lock["runId"], "planSha256": previous["lockSha256"]})
        print("已登记提前释放请求，正在核对资源回收", flush=True)
    with writer(folder, wait_seconds=180 if args.release else 0):
        if args.verify:
            return review(folder, trusted)
        state = Run(folder, Colab(read(folder / "plan.lock.json")["session"]))
        if args.release and state.state["cleanup"] != "pending":
            print(f"资源状态 {state.state['cleanup']}")
            return 0
        if args.retry:
            history = state.state["attempts"].get(args.retry, [])
            if state.state["cleanup"] != "pending" or not history or history[-1]["status"] not in ("collected", "lost"):
                raise ValueError("该尝试没有已确认终止且仍持有实例的重试条件")
        try:
            if not existing:
                state.allocate()
            if args.release and state.state["cleanup"] == "pending" and state.state["attempts"]:
                state.harvest()
            elif not args.release:
                state.advance(args.retry)
        except (*ERRORS, KeyboardInterrupt) as exc:
            state.state["error"] = str(exc) or "运行被中断"
            state.save("运行中断 " + state.state["error"])
            if state.state["phase"] == "executing":
                try:
                    state.harvest()
                except ERRORS as err:
                    state.save("补取证据失败 " + str(err))
        finally:
            try:
                state.release()
            except ERRORS as exc:
                state.state["cleanup"] = "pending"
                state.state["error"] = str(exc)
                state.save("回收待确认 " + str(exc))
        code = review(folder, trusted)
        print(f"报告 {folder / 'summary.md'}")
        if args.release:
            return 3 if state.state["cleanup"] == "pending" else 0
        return code


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if not stream.isatty():
            stream.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except TimeoutError as error:
        print(str(error), file=sys.stderr)
        sys.exit(3 if "--release" in sys.argv else 2)
    except ERRORS as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
