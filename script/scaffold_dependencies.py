"""Identify and verify the Git checkouts used by the scaffold's Foundry remappings."""
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
CORE = "lib/uniswap-hooks/lib/v4-core"


def git(directory, *args):
    return subprocess.check_output(["git", *args], cwd=directory, text=True).strip()


def scaffold_dependencies():
    lock = json.loads((ROOT / "foundry.lock").read_text())
    paths = {ROOT / name for name in lock}
    for line in (ROOT / "remappings.txt").read_text().splitlines():
        if not line.strip():
            continue
        directory = ROOT / line.split("=", 1)[1].strip()
        if not directory.is_dir():
            raise ValueError(f"Missing remapped dependency: {directory}")
        module = Path(git(directory, "rev-parse", "--show-toplevel")).resolve()
        if ROOT / "lib" not in module.parents:
            raise ValueError(f"Remapping resolves outside installed submodules: {directory}")
        paths.add(module)
    for line in git(ROOT / CORE, "submodule", "status", "--recursive").splitlines():
        sha, path, *_ = line.split()
        if len(sha) != 40 or not all(c in "0123456789abcdef" for c in sha):
            raise ValueError(f"Missing or mismatched core dependency: {path}")
        paths.add(ROOT / CORE / path)
    revisions = {}
    for module in sorted(paths):
        if Path(git(module, "rev-parse", "--show-toplevel")).resolve() != module:
            raise ValueError(f"Uninitialized submodule: {module}")
        parent = Path(git(module.parent, "rev-parse", "--show-toplevel")).resolve()
        relative = module.relative_to(parent).as_posix()
        record = git(parent, "ls-tree", "HEAD", "--", relative).split()
        sha = git(module, "rev-parse", "HEAD")
        name = module.relative_to(ROOT).as_posix()
        if record != ["160000", "commit", sha, relative] or (name in lock and lock[name]["rev"] != sha):
            raise ValueError(f"Checkout differs from its Git pin: {name}")
        if git(module, "status", "--porcelain", "--ignore-submodules=all", "-uall"):
            raise ValueError(f"Dependency contains local changes: {name}")
        revisions[name] = sha
    return revisions


if __name__ == "__main__":
    print(json.dumps(scaffold_dependencies(), sort_keys=True))
