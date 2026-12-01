"""List every test the evidence assembler names (gates and benchmark producers) and whether forge finds it.

A test counts as found only when `forge test --list` names it in that file and contract and the
contract's compiled artifact has the exact signature. Exit status 1 when any is missing.
"""

import json
from pathlib import Path, PurePosixPath
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]

if __package__:
    from .assemble_evidence import GATES, SCENARIOS
else:
    from assemble_evidence import GATES, SCENARIOS


def named_tests():
    names = [(key, test) for key, _, tests in GATES for test in tests]
    return names + [("producer:" + key, row[3]) for key, row in SCENARIOS.items()]


def forge_tests(forge, root=ROOT):
    # `forge test --list` writes no artifacts: build first, so a clean checkout is read from fresh ones, not stale or none.
    subprocess.run([str(forge), "build", "--offline"], cwd=root, text=True, capture_output=True, check=True)
    listed = subprocess.run(
        [str(forge), "test", "--offline", "--list", "--json"], cwd=root, text=True, capture_output=True, check=True
    ).stdout
    listing = json.loads(next(line for line in reversed(listed.splitlines()) if line.startswith("{")))
    found = set()
    for path, contracts in listing.items():
        for contract, names in contracts.items():
            artifact = root / "out" / PurePosixPath(path).name / f"{contract}.json"
            # `forge test` does not build the fork suites the listing names; their tests stay unfound.
            if not artifact.is_file():
                continue
            signatures = json.loads(artifact.read_text()).get("methodIdentifiers", {})
            for signature in signatures:
                if signature.split("(", 1)[0] in names:
                    found.add(f"{path}:{contract}::{signature}")
    return found


def check(forge, root=ROOT):
    found = forge_tests(forge, root)
    return [(key, test, test in found) for key, test in named_tests()]


def main():
    forge = subprocess.check_output(["bash", "scripts/resolve-forge.sh"], cwd=ROOT, text=True).strip()
    rows = check(forge)
    for key, test, ok in rows:
        print(f"{key}\t{'found' if ok else 'MISSING'}\t{test}")
    missing = sum(not ok for _, _, ok in rows)
    print(f"{len(rows) - missing} of {len(rows)} named tests found")
    sys.exit(1 if missing else 0)


if __name__ == "__main__":
    main()
