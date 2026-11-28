#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p evidence
forge_bin=$(bash scripts/resolve-forge.sh)
python3 -m model.fixtures >model/fixtures.json
python3 -m model.benchmarks >model/benchmarks.json
python3 -m unittest discover -s model/tests -v >evidence/python-tests.txt 2>&1
: >evidence/invariant-histories.jsonl
VENNOR_INVARIANT_EVIDENCE=true "$forge_bin" test --json >evidence/forge-tests.json
"$forge_bin" build --sizes >evidence/contract-sizes.txt 2>evidence/build-warnings.txt
python3 scripts/deployment_sizes.py >evidence/deployment-sizes.json
python3 scripts/assemble_evidence.py "$forge_bin"
python3 scripts/export_review.py
python3 scripts/export_release_note.py
printf '%s\n' 'Verification completed; evidence/run.json is the generated manifest.'
