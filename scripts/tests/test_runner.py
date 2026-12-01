import tempfile
import unittest
from pathlib import Path

from scripts.evidence_run import allocate, source_input, isolate_forge


class RunnerTests(unittest.TestCase):
    def test_run_is_new_and_path_cannot_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            runs = Path(tmp)
            for invalid in ["", ".", "..", "../stale", "/tmp/run", "a/b", "a b"]:
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    allocate(runs, invalid)
            allocated = allocate(runs, "bounded-test.1")
            self.assertEqual(allocated.parent, runs)
            with self.assertRaises(FileExistsError):
                allocate(runs, "bounded-test.1")

    def test_generated_publications_are_outside_source_fingerprint(self):
        for name in [
            "evidence/runs/old/run.json",
            "web/public/evidence.json",
            "reports/Vennor_Review.html",
            "research/results/study.json",
        ]:
            self.assertFalse(source_input(name), name)
        for name in [
            "test/Benchmark.t.sol",
            "sdk/src/receipt.ts",
            "scripts/verify.sh",
            "research/data/decisions.json",
            "bun.lock",
            "foundry.lock",
            ".gitmodules",
            "model/fixtures.json",
            "research/study-config.json",
            "evidence/sdk-parity.json",
            "research/results/controls.json",
            "research/results/summary.json",
        ]:
            self.assertTrue(source_input(name), name)

    def test_scratch_imports_only_verified_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "evidence").mkdir()
            (root / "evidence/stale.json").write_text("historic")
            work = root / "work"
            work.mkdir()
            isolate_forge(root, work, {})
            self.assertFalse((work / "evidence/stale.json").exists())
            with self.assertRaises(ValueError):
                isolate_forge(root, root / "bad", {"src/missing.sol": "0" * 64})
