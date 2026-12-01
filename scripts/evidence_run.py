"""Capture a run of the local evidence pipeline in an exclusively allocated directory."""

import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

if __package__:
    from .assemble_evidence import REQUIRED, command_outputs, file_at, read_json
else:
    from assemble_evidence import REQUIRED, command_outputs, file_at, read_json

ROOT = Path(__file__).resolve().parents[1]
SUITES = {
    "contracts": ("forge-version", "forge-config", "forge-build", "sdk-abi", "forge-test", "deployment-sizes"),
    "python": ("python-tests", "integrity-tests", "study-check"),
    "sdk": ("sdk-types", "sdk-check"),
    "agents": ("agents-types", "agents-check"),
    "web": ("web-types", "web-check", "web-build"),
}
FROZEN_EVIDENCE = {
    "evidence/sdk-parity-solar.json", "evidence/sdk-parity.json", "evidence/run.json",
    "evidence/index-rehearsal.json", "evidence/buyback-rehearsal.json",
    "research/results/controls.json", "research/results/summary.json",
}
FORGE_INPUTS = {
    "foundry.toml",
    "foundry.lock",
    "remappings.txt",
    "model/fixtures.json",
    "model/native_history.json",
    "evidence/sdk-parity.json",
    "scripts/deployment_sizes.py",
    "scripts/export_sdk_abi.py",
    "sdk/src/abi.ts",
    "evidence/sdk-parity-solar.json",
}
SCENARIOS = (
    "crossed",
    "crossing-disabled",
    "same-direction-enabled",
    "same-direction-disabled",
    "standalone",
    "flow-then-settle",
)


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def capture(args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def digest(file):
    with file.open("rb") as stream:
        h = sha256()
        while block := stream.read(1024 * 1024):
            h.update(block)
        return h.hexdigest()


def write(file, data):
    tmp = file.with_suffix(".partial")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")
    tmp.replace(file)


def allocate(runs, run_id):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", run_id):
        raise ValueError("Run ID must be a single 1–80 character identifier")
    directory = runs / run_id
    directory.mkdir(parents=True, exist_ok=False)
    return directory


def source_input(name):
    path = Path(name)
    if name in FROZEN_EVIDENCE:
        return True
    if name.startswith(("evidence/", "reports/", "research/results/", "reproductions/")):
        return False
    if name == "web/public/evidence.json":
        return False
    return path.parts[0] in {
        "src",
        "test",
        "model",
        "script",
        "scripts",
        "sdk",
        "agents",
        "web",
        "research",
        "deployments",
    } or name in {
        ".gitmodules",
        ".github/workflows/test.yml",
        ".vscode/settings.json",
        "LICENSE.v4-template",
        "foundry.lock",
        "foundry.toml",
        "remappings.txt",
        "package.json",
        "bun.lock",
        "DEPENDENCIES.md",
        "SOURCE_REVISION",
    }


def solar_path():
    binary = shutil.which("solar")
    if not binary:
        raise ValueError("Install Solar 0.3.1 from the pinned Foundry release on PATH")
    path = Path(binary).resolve(strict=True)
    if "Commit SHA: a849fe3d14dd46c133efeba197b4838f07c107b5" not in capture([path, "--version"]).splitlines():
        raise ValueError("Expected Solar 0.3.1 from the pinned Foundry release on PATH")
    return path


def snapshot(forge, solc, bun):
    files = {}
    paths = subprocess.check_output(["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=ROOT)
    for name in sorted({os.fsdecode(p) for p in paths.split(b"\0") if p}):
        if source_input(name):
            path = ROOT / name
            if not path.is_file() or path.is_symlink():
                raise ValueError(f"Missing or indirect source input: {name}")
            files[name] = digest(path)
    dirty = subprocess.check_output(
        ["git", "status", "--porcelain=v1", "--no-renames", "-uall", "-z"], cwd=ROOT
    )
    if __package__:
        from .scaffold_dependencies import CORE, scaffold_dependencies
    else:
        from scaffold_dependencies import CORE, scaffold_dependencies
    modules = scaffold_dependencies()
    dependencies = {
        "coreCommit": modules[CORE],
        "scaffoldDependencies": modules,
        "forgeSha256": digest(forge),
        "solcSha256": digest(solc),
        "solcVersion": capture([solc, "--version"]),
        "bunSha256": digest(bun),
        "bunVersion": capture([bun, "--version"]),
        "pythonVersion": sys.version,
    }
    hashed = {"files": files, "dependencies": dependencies}
    return {
        **hashed,
        "sourceTreeDigest": sha256(
            json.dumps(hashed, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest(),
        "sourceDirty": any(source_input(os.fsdecode(p[3:])) for p in dirty.split(b"\0") if p),
        "sourceRevision": capture(["git", "rev-parse", "HEAD"]),
    }


def isolate_forge(root, work, hashes):
    (work / "evidence").mkdir(parents=True)
    for name, expected in hashes.items():
        if name in FORGE_INPUTS or name.startswith(("src/", "test/", "script/")):
            src, dest = root / name, work / name
            if not src.is_file() or digest(src) != expected:
                raise ValueError(f"Source changed before compilation: {name}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
            if digest(dest) != expected:
                raise ValueError(f"Scratch input differs: {name}")
    (work / "lib").symlink_to(root / "lib", target_is_directory=True)


def record_source(run, before, forge):
    write(run / "source-before.json", before)
    write(
        run / "metadata.json",
        {
            "runId": run.name,
            "generatedAt": stamp(),
            "sourceRevision": before["sourceRevision"],
            "sourceDirty": before["sourceDirty"],
            "forgeExecutable": str(forge),
            "forgeSha256": digest(forge),
            "environment": "local Foundry EVM, canonical v4 core, synthetic residual quotes, no fork or network transaction",
        },
    )


def verification_env(run, profile):
    # Clear inherited Foundry overrides so the committed compiler, seed, profile and test filters govern the run.
    env = {
        k: os.environ[k]
        for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "SYSTEMROOT")
        if k in os.environ
    }
    env.update(
        FOUNDRY_PROFILE=profile,
        VENNOR_RUN_ID=run.name,
        VENNOR_INVARIANT_EVIDENCE="true",
        NEXT_TELEMETRY_DISABLED="1",
        NO_COLOR="1",
    )
    return env


def run_verification(run, forge, solc, bun, profile="default", suite=None):
    before = snapshot(forge, solc, bun)
    if suite in (None, "contracts"):
        record_source(run, before, forge)
    env = verification_env(run, profile)
    commands = []

    def execute(key, args, cwd, output, produced=(), combined=False, result_on_stderr=False):
        args = list(map(str, args))
        sidecar = key + ("-stdout.txt" if result_on_stderr else "-stderr.txt")
        targets = [output]
        started = stamp()
        print(f"[{run.name}] {key}", flush=True)
        with (run / output).open("xb") as main_log, (run / sidecar).open("xb") as extra_log:
            out, errors = (extra_log, main_log) if result_on_stderr else (main_log, extra_log)
            code = subprocess.run(
                args, cwd=cwd, env=env, stdout=out, stderr=subprocess.STDOUT if combined else errors
            ).returncode
        targets.append(sidecar)
        missing = []
        for name in produced:
            path = cwd / "evidence" / name
            if path.is_file() and not path.is_symlink():
                shutil.copyfile(path, run / name)
                targets.append(name)
            else:
                missing.append(name)
        commands.append(
            {
                "id": key,
                "runId": run.name,
                "inputDigest": before["sourceTreeDigest"],
                "argv": args,
                "exitCode": code,
                "workingDirectory": str(cwd),
                "startedAt": started,
                "finishedAt": stamp(),
                "outputs": {p: digest(run / p) for p in targets},
            }
        )
        write(run / "commands.json", commands)
        if code or missing:
            raise ValueError(
                f"{key} exited {code}, missing {missing}. Inspect {run / output} and {run / sidecar}"
            )

    if suite in (None, "contracts"):
        with TemporaryDirectory(prefix="vennor-forge-") as temp:
            work = Path(temp)
            isolate_forge(ROOT, work, before["files"])
            (run / "inputs").mkdir()
            shutil.copyfile(work / "model/fixtures.json", run / "inputs/fixtures.json")
            execute("forge-version", [forge, "--version"], work, "forge-version.txt")
            execute("forge-config", [forge, "config", "--json"], work, "forge-config.json")
            execute("forge-build", [forge, "build", "--offline", "--sizes"], work, "contract-sizes.txt")
            execute("sdk-abi", [sys.executable, "scripts/export_sdk_abi.py", "--check"], work, "sdk-abi.txt")
            execute(
                "forge-test",
                [forge, "test", "--offline", "--json"],
                work,
                "forge-tests.json",
                ["invariant-histories.jsonl", *(name + ".json" for name in SCENARIOS)],
            )
            execute(
                "deployment-sizes", [sys.executable, "scripts/deployment_sizes.py"], work, "deployment-sizes.json"
            )
    if suite in (None, "python"):
        for key, folder in [("python-tests", "model/tests"), ("integrity-tests", "scripts/tests")]:
            execute(
                key,
                [sys.executable, "-m", "unittest", "discover", "-s", folder, "-v"],
                ROOT,
                key + ".txt",
                result_on_stderr=True,
            )
        execute("study-check", [sys.executable, "-m", "model.study", "--check"], ROOT, "study-check.txt")
    for workspace in ("sdk", "agents", "web"):
        if suite and workspace != suite:
            continue
        for suffix, script in [("types", "typecheck"), ("check", "test")]:
            key = f"{workspace}-{suffix}"
            execute(key, [bun, "run", script], ROOT / workspace, key + ".txt", combined=True)
    if suite in (None, "web"):
        execute("web-build", [bun, "run", "build"], ROOT / "web", "web-build.txt", combined=True)
    after = snapshot(forge, solc, bun)
    if suite in (None, "contracts"):
        write(run / "source-after.json", after)
    if after != before:
        raise ValueError("Source changed during verification; run is unsuitable for publication")
    if suite:
        write(run / "suite.json", {
            "suite": suite, "runId": run.name, "profile": profile, "sourceRevision": after["sourceRevision"],
            "sourceTreeDigest": after["sourceTreeDigest"], "sourceDirty": after["sourceDirty"],
        })
    else:
        publish(run, forge, solc, bun, before, env)


def publish(run, forge, solc, bun, before, env):
    subprocess.run([sys.executable, "scripts/assemble_evidence.py", run], cwd=ROOT, check=True)
    manifest = run / "run.json"
    with (run / "app-check.json").open("xb") as out:
        subprocess.run(
            [bun, "scripts/verify_app_evidence.ts", manifest], cwd=ROOT, env=env, stdout=out, check=True
        )
    subprocess.run(
        [
            sys.executable,
            "scripts/export_release_note.py",
            "--manifest",
            manifest,
            "--output",
            run / "release.md",
        ],
        cwd=ROOT,
        check=True,
    )
    subprocess.run(
        [
            sys.executable,
            "scripts/export_review.py",
            "--manifest",
            manifest,
            "--output",
            run / "review.html",
            "--app-output",
            run / "application.pending",
        ],
        cwd=ROOT,
        check=True,
    )
    published = {p: digest(run / p) for p in ("run.json", "release.md", "review.html", "app-check.json")}
    if digest(run / "application.pending") != published["run.json"]:
        raise ValueError("Published application manifest differs from the verified run")
    if snapshot(forge, solc, bun) != before:
        raise ValueError("Source changed during report export")
    (run / "application.pending").replace(ROOT / "web/public/evidence.json")
    write(
        run / "publication.json",
        {
            "runId": run.name,
            "sha256": published,
            "appManifestPath": "web/public/evidence.json",
            "appManifestSha256": published["run.json"],
        },
    )


def collect_suite(run, part, suite, before, profile):
    failure = part / "failure.json"
    if failure.is_file():
        raise ValueError(read_json(failure)["error"])
    result = read_json(file_at(part, "suite.json"))
    expected = {key: before[key] for key in ("sourceRevision", "sourceTreeDigest", "sourceDirty")}
    if result != {**expected, "runId": run.name, "profile": profile, "suite": suite}:
        raise ValueError("run, profile, suite, or source fingerprint differs")

    rows = read_json(file_at(part, "commands.json"))
    required = {key: REQUIRED[key] for key in SUITES[suite] if key in REQUIRED}
    if suite == "contracts":
        required["sdk-abi"] = {"sdk-abi.txt"}
    outputs = command_outputs(part, rows, required)
    if {row["id"] for row in rows} != set(required):
        raise ValueError("unexpected command in suite evidence")
    files = list(outputs)
    if suite == "contracts":
        files.extend(("metadata.json", "source-before.json", "source-after.json", "inputs/fixtures.json"))
    for name in files:
        source = file_at(part, name)
        target = run / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as src, target.open("xb") as dest:
            shutil.copyfileobj(src, dest)
    return rows


def collect(run, parts, before, profile):
    commands = []
    problems = []
    summary = ["# Vennor verification", "", "| Check | Result |", "| --- | --- |"]
    for suite in SUITES:
        try:
            commands.extend(collect_suite(run, parts / f"suite-{suite}", suite, before, profile))
            summary.append(f"| {suite} | Passed |")
        except (OSError, ValueError, KeyError, TypeError) as exc:
            problems.append(f"{suite}: {exc}")
            summary.append(f"| {suite} | Failed or incomplete |")
    if problems:
        (run / "release.md").write_text("\n".join([*summary, "", *("- " + msg for msg in problems), ""]))
        raise ValueError("; ".join(problems))
    if read_json(run / "source-before.json") != before:
        raise ValueError("Contract evidence differs from the report checkout")
    write(run / "commands.json", commands)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--profile", choices=("default", "ci"), default="default")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--suite", choices=SUITES, help="Run only this PR check and record its outputs")
    mode.add_argument("--collect", type=Path, metavar="DIRECTORY", help="Assemble evidence from the five suite directories")
    args = parser.parse_args()
    forge = Path(capture(["bash", "scripts/resolve-forge.sh"])).resolve(strict=True)
    solc = solar_path()
    bun = Path(shutil.which("bun") or "bun").resolve(strict=True)
    run_id = (
        args.run_id
        if args.run_id is not None
        else datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:10]
    )
    run = allocate(ROOT / "evidence/runs", run_id)
    try:
        if args.collect:
            before = snapshot(forge, solc, bun)
            collect(run, args.collect, before, args.profile)
            if os.environ.get("VENNOR_CI_SUITES_RESULT", "success") != "success":
                raise ValueError("GitHub reported an unsuccessful suite job")
            publish(run, forge, solc, bun, before, verification_env(run, args.profile))
        else:
            run_verification(run, forge, solc, bun, args.profile, args.suite)
    except Exception as exc:
        write(run / "failure.json", {"runId": run.name, "at": stamp(), "error": str(exc)})
        report = run / "release.md"
        if args.collect and (not report.exists() or (run / "run.json").exists()):
            report.write_text(f"# Evidence report failed\n\n{exc}\n")
        raise
    if args.suite:
        print(f"Passed {args.suite}; evidence in {run}")
    else:
        print(f"Verified {run / 'run.json'}")


if __name__ == "__main__":
    main()
