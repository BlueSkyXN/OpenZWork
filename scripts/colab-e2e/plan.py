"""解析运行计划并固定产物、用例与执行材料。预检阶段不调用 Colab。"""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import subprocess
import tempfile
import tomllib
from urllib.parse import quote, urlsplit
import zipfile
from datetime import datetime, timezone

HERE = Path(__file__).resolve().parent
REPO = "BlueSkyXN/OpenZWork"
REMOTE_FILES = ("worker.py", "prepare.py", "product.py", "web.mjs", "web-fixture.mjs")
DEFAULT_CASE = "headless-cli-file-roundtrip"


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with Path(path).open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding="utf8"))


def write(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as target:
        target.write(encoded(value) + b"\n")
        target.flush()
        os.fsync(target.fileno())
    Path(target.name).replace(path)


def name(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}", value):
        raise ValueError(f"无效标识 {value!r}")
    return value


def member(value):
    if not isinstance(value, str) or not value or "\\" in value or ":" in value or "\x00" in value:
        raise ValueError(f"无效文件名 {value!r}")
    path = PurePosixPath(value)
    if path.is_absolute() or any(x in ("", ".", "..") for x in value.split("/")):
        raise ValueError(f"需要目录内的相对路径 {value!r}")
    return value


def unique_strings(values, validate):
    if not isinstance(values, list):
        raise ValueError("清单字段必须是数组")
    items = [validate(item) for item in values]
    if len(items) != len(set(items)):
        raise ValueError("清单含有重复项")
    return items


def owned_file(base, value):
    path = base / member(value)
    if not path.is_file() or path.resolve() != path:
        raise ValueError(f"用例文件不存在或经过符号链接 {value}")
    return path


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True, timeout=50).strip()


def target(raw, base):
    role = raw["role"]
    if role not in ("baseline", "candidate"):
        raise ValueError("目标角色仅支持 baseline 或 candidate")
    kind = raw["kind"]
    result = {"role": role, "kind": kind}
    files = {}
    if kind == "local-package":
        path = (base / raw["path"]).resolve(strict=True)
        if not path.is_file():
            raise ValueError("候选包需要是普通文件")
        result.update(digest=file_sha(path), size=path.stat().st_size, node=raw["node"],
                      version=raw.get("expectedVersion"))
        files[f"packages/{role}.tar.gz"] = path
        if "buildInfo" in raw:
            source = (base / raw["buildInfo"]).resolve(strict=True)
            result["buildInfoSha256"] = file_sha(source)
            files[f"packages/{role}-build.json"] = source
    elif kind in ("source", "release"):
        repo = raw.get("repo", REPO)
        if not isinstance(repo, str) or not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII):
            raise ValueError("repo 需要是 GitHub owner/repo")
        if gh("api", f"repos/{repo}", "--jq", ".visibility") != "public":
            raise ValueError("源码和 Release 入口需要公开仓库。私有产物请用 local-package")
        ref = raw["tag"] if kind == "release" else raw["commit"]
        if kind == "source" and not re.fullmatch("[a-fA-F0-9]{40}", ref):
            raise ValueError("源码目标需要完整提交 SHA")
        commit = gh("api", f"repos/{repo}/commits/{quote(ref, safe='')}", "--jq", ".sha")
        if not re.fullmatch("[0-9a-f]{40}", commit) or (kind == "source" and commit != ref.lower()):
            raise ValueError("GitHub 返回的提交与请求不符")
        mise = gh("api", f"repos/{repo}/contents/mise.toml?ref={commit}", "--jq", ".content")
        pins = tomllib.loads(base64.b64decode(mise).decode())["tools"]
        result.update(repo=repo, commit=commit, node=pins["node"], pnpm=pins["pnpm"])
        if kind == "source":
            result["digest"] = commit
        else:
            data = json.loads(gh("release", "view", "--repo", repo, "--json", "tagName,assets", "--", ref))
            version = data["tagName"].removeprefix("v")
            assets = [a for a in data["assets"] if a["name"] == f"OpenZWork-CLI-{version}-linux-amd64.tar.gz"]
            if len(assets) != 1 or not re.fullmatch(r"sha256:[a-f0-9]{64}", assets[0].get("digest") or ""):
                raise ValueError("该 Release 没有唯一、带 SHA-256 的 Linux amd64 CLI 包")
            a = assets[0]
            if urlsplit(a["url"]).scheme != "https" or urlsplit(a["url"]).hostname != "github.com":
                raise ValueError("Release 下载地址无效")
            result.update(version=version, tag=data["tagName"], url=a["url"], size=a["size"],
                          digest=a["digest"].split(":")[1])
    else:
        raise ValueError(f"未知目标类型 {kind}")
    for tool in ("node", "pnpm"):
        if tool in result and not re.fullmatch(r"\d+\.\d+\.\d+", result[tool]):
            raise ValueError(f"{tool} 需要完整版本号")
    return result, files


def case_package(directory, builtin):
    directory = directory.resolve(strict=True)
    spec = read(owned_file(directory, "case.json"))
    key = name(spec["caseId"])
    if spec.get("schemaVersion") != 1 or type(spec.get("caseVersion")) is not int or spec["caseVersion"] < 1:
        raise ValueError(f"{key} 用例版本无效")
    for field in ("requiredAssertions", "targetKinds", "requires"):
        spec[field] = unique_strings(spec.get(field, []), name)
    if set(spec["requires"]) - {"linux-x86_64", "target-node", "chromium", "electron", "chromedriver", "xvfb"}:
        raise ValueError(f"{key} 声明了运行器无法准备的能力")
    spec["inputs"] = unique_strings(spec.get("inputs", []), member)
    spec["evidence"] = unique_strings(spec["evidence"], member)
    spec["optionalEvidence"] = unique_strings(spec.get("optionalEvidence", []), member)
    evidence = spec["evidence"] + spec["optionalEvidence"]
    if "manifest.json" in evidence or len(evidence) != len(set(evidence)):
        raise ValueError("证据文件名重复或与封存清单冲突")
    if "report.json" not in spec["evidence"] or not set(spec["targetKinds"]) <= {"release", "source", "local-package"}:
        raise ValueError(f"{key} 需要声明 report.json 和受支持目标")
    paths = ["case.json", *unique_strings(spec.get("files", []), member)]
    if not builtin:
        if (HERE / "cases" / key).exists():
            raise ValueError("临时用例的 ID 与内置用例冲突")
        paths += [member(spec["driver"]), member(spec["verify"])]
    else:
        if key != directory.name or spec["driver"] != "@builtin" or spec["verify"] != "@builtin":
            raise ValueError("内置用例注册无效")
    contents = {p: owned_file(directory, p).read_bytes() for p in paths}
    files = {p: sha(data) for p, data in contents.items()}
    spec.update(builtin=builtin, fileHashes=files, digest=sha(encoded(files)))
    return spec, contents


def builtin_cases():
    return sorted(p.parent.name for p in (HERE / "cases").glob("*/case.json"))


def resolve(plan, basedir):
    if plan.get("schemaVersion") != 1:
        raise ValueError("需要 schemaVersion 1")
    runtime = {"shape": "standard-cpu", "maxInstances": 1, "deadlineSeconds": 900}
    runtime.update(plan.get("runtime", {}))
    if (set(runtime) != {"shape", "maxInstances", "deadlineSeconds"} or
            runtime["shape"] != "standard-cpu" or type(runtime["maxInstances"]) is not int or
            runtime["maxInstances"] != 1 or type(runtime["deadlineSeconds"]) is not int or runtime["deadlineSeconds"] <= 60):
        raise ValueError("使用一台标准 CPU，时限需大于 60 秒清理预留")
    targets, uploads = [], {}
    for raw in plan["targets"]:
        resolved, files = target(raw, basedir)
        targets.append(resolved)
        uploads.update(files)
    roles = sorted(t["role"] for t in targets)
    if roles not in (["candidate"], ["baseline", "candidate"]):
        raise ValueError("计划需要唯一 candidate 和可选的唯一 baseline")
    cases, bundle, trusted = [], {}, {}
    for f in REMOTE_FILES:
        bundle[f] = (HERE / f).read_bytes()
    for raw in plan["cases"]:
        builtin = isinstance(raw, str)
        path = HERE / "cases" / name(raw) if builtin else (basedir / raw["path"]).resolve()
        spec, items = case_package(path, builtin)
        key = spec["caseId"]
        if key in {c["caseId"] for c in cases}:
            raise ValueError(f"用例重复 {key}")
        if any(t["kind"] not in spec["targetKinds"] for t in targets):
            raise ValueError(f"目标类型未被 {key} 支持")
        if "release_version" in spec["requiredAssertions"] and any(not t.get("version") for t in targets):
            raise ValueError(f"{key} 需要 expectedVersion")
        if not builtin:
            trusted[key] = str(path)
        cases.append(spec)
        bundle.update({f"cases/{key}/{p}": data for p, data in items.items()})
    if not cases:
        raise ValueError("计划没有选择用例")
    rpc = {}
    if any(c["caseId"] == "web-task-reload" for c in cases):
        rpc_dir = HERE.parents[1] / "packages/rpc/src"
        rpc = {"rpc-src/" + p.name: p.read_bytes() for p in sorted(rpc_dir.glob("*.ts"))}
        if "rpc-src/index.ts" not in rpc:
            raise ValueError("Web 用例需要仓库的 packages/rpc/src")
        bundle.update(rpc)
    inputs = plan.get("inputs", {})
    requested = {p for c in cases for p in c["inputs"]}
    if set(inputs) - requested or requested - set(inputs) - {"challenge.txt"}:
        raise ValueError("计划输入与用例声明不匹配")
    for key, value in inputs.items():
        uploads["inputs/" + member(key)] = (basedir / value).resolve(strict=True)
    if "inputs/challenge.txt" in uploads and any(c["builtin"] and "challenge.txt" in c["inputs"] for c in cases):
        if not re.fullmatch(rb"OZCOLAB-[a-f0-9]{32}\n", uploads["inputs/challenge.txt"].read_bytes()):
            raise ValueError("内置文件用例的 challenge.txt 需要 OZCOLAB-、32 位小写十六进制标记和换行符")
    controller_files = ("run.py", "plan.py", "colab.py", "lifecycle.py", "evidence.py")
    return ({"schemaVersion": 1, "targets": sorted(targets, key=lambda t: t["role"]), "cases": cases,
             "runtime": runtime, "runnerDigest": sha(encoded({f: sha(bundle[f]) for f in (*REMOTE_FILES, *rpc)})),
             "controllerDigest": sha(encoded({f: file_sha(HERE / f) for f in controller_files})),
             "verifierSchema": 1, "verifierDigest": file_sha(HERE / "evidence.py"),
             "uploads": {k: file_sha(v) for k, v in uploads.items()}}, bundle, uploads, trusted)


def freeze(runs, resolved):
    lock, bundle, uploads, trusted = resolved
    run = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(5)
    folder = runs / run
    folder.mkdir(mode=0o700, parents=True, exist_ok=False)
    lock.update(runId=run, session="oz-e2e-" + run.lower())
    for dest, src in uploads.items():
        path = folder / dest
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, path)
        if file_sha(path) != lock["uploads"][dest]:
            raise ValueError(f"预检后输入发生变化 {src}")
    if any("challenge.txt" in c["inputs"] for c in lock["cases"]) and "inputs/challenge.txt" not in uploads:
        path = folder / "inputs/challenge.txt"
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(("OZCOLAB-" + secrets.token_hex(16) + "\n").encode())
        lock["uploads"]["inputs/challenge.txt"] = file_sha(path)
    with zipfile.ZipFile(folder / "runner.zip", "w", zipfile.ZIP_DEFLATED) as z:
        for key, data in bundle.items():
            z.writestr(key, data)
    lock["bundleSha256"] = file_sha(folder / "runner.zip")
    write(folder / "plan.lock.json", lock)
    write(folder / "state.json", {"lockSha256": sha(encoded(lock)), "cleanup": "not_allocated",
                                 "phase": "planned", "attempts": {}, "usage": {}})
    return folder, trusted


def load_run(folder):
    lock, state = read(folder / "plan.lock.json"), read(folder / "state.json")
    if (lock.get("schemaVersion") != 1 or lock.get("verifierSchema", 1) != 1 or
            not re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{10}", lock["runId"]) or
            lock["session"] != "oz-e2e-" + lock["runId"].lower() or state["lockSha256"] != sha(encoded(lock))):
        raise ValueError("运行计划的身份或摘要无效")
    roles = [t["role"] for t in lock["targets"]]
    ids = unique_strings([c["caseId"] for c in lock["cases"]], name)
    if sorted(roles) not in (["candidate"], ["baseline", "candidate"]) or not ids:
        raise ValueError("运行计划中的目标和用例无效")
    slots = {role + "/" + cid for role in roles for cid in ids}
    seen = set()
    for slot, attempts in state["attempts"].items():
        if slot not in slots:
            raise ValueError("尝试未绑定到计划中的用例")
        for attempt in attempts:
            aid = attempt["id"]
            if not re.fullmatch(r"[a-f0-9]{24}", aid) or aid in seen:
                raise ValueError("尝试 ID 不合法或重复")
            seen.add(aid)
    return lock, state
