#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p evidence
forge_bin="${MANDATE_FORGE:-forge}"
if [ -x tooling/forge ]; then forge_bin="./tooling/forge"; fi
python -m model.fixtures >model/fixtures.json
python -m model.benchmarks >model/benchmarks.json
python -m unittest discover -s model/tests -v >evidence/python-tests.txt 2>&1
"$forge_bin" test --json >evidence/forge-tests.json
"$forge_bin" build --sizes >evidence/contract-sizes.txt 2>evidence/build-warnings.txt
python scripts/assemble_evidence.py
python scripts/export_review.py
python scripts/export_release_note.py
printf '%s\n' 'Verification completed; evidence/run.json is the generated manifest.'
