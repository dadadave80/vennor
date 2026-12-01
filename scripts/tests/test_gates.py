from pathlib import Path
import subprocess
import unittest

from scripts.gate_tests import check

ROOT = Path(__file__).resolve().parents[2]


class GateTests(unittest.TestCase):
    def test_every_named_gate_and_producer_test_is_found_by_forge(self):
        forge = subprocess.check_output(["bash", "scripts/resolve-forge.sh"], cwd=ROOT, text=True).strip()
        rows = check(forge)
        self.assertGreater(len(rows), 0)
        self.assertEqual([test for _, test, ok in rows if not ok], [])
