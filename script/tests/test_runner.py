from hashlib import sha256
import tempfile
import unittest
from pathlib import Path

from script.evidence_run import allocate, source_input, isolate_forge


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
            "out/reports/Vennor_Review.html",
        ]:
            self.assertFalse(source_input(name), name)
        for name in [
            "test/Benchmark.t.sol",
            "sdk/src/receipt.ts",
            "script/verify.sh",
            "bun.lock",
            "foundry.lock",
            ".gitmodules",
            "model/fixtures.json",
            "evidence/sdk-parity.json",
            "model/benchmarks.json",
            "model/native_history.json",
        ]:
            self.assertTrue(source_input(name), name)

    def test_scratch_imports_only_verified_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "evidence").mkdir()
            (root / "evidence/stale.json").write_text("historic")
            work = root / "work"
            work.mkdir()
            files = ("script/Deploy.sol", "script/export_sdk_abi.py", "script/tests/test_runner.py")
            hashes = {}
            for name in files:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
                hashes[name] = sha256(path.read_bytes()).hexdigest()
            isolate_forge(root, work, hashes)
            self.assertTrue((work / "script/Deploy.sol").is_file())
            self.assertTrue((work / "script/export_sdk_abi.py").is_file())
            self.assertFalse((work / "script/tests").exists())
            self.assertFalse((work / "evidence/stale.json").exists())
            with self.assertRaises(ValueError):
                isolate_forge(root, root / "bad", {"src/missing.sol": "0" * 64})
