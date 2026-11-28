import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from assemble_evidence import bench_groups, command_outputs, qualified_tests, read_json, source_pair, scenario


class RunIntegrityTests(unittest.TestCase):
    def test_duplicate_qualified_identity_is_rejected_but_different_suites_can_share_names(self):
        with tempfile.TemporaryDirectory() as folder:
            f = Path(folder) / "forge.json"
            f.write_text(
                '{"A":{"test_results":{"testSame()":{"status":"Success"},"testSame()":{"status":"Failure"}}}}'
            )
            with self.assertRaisesRegex(ValueError, "duplicate"):
                read_json(f)
        result = {"status": "Success", "kind": {"Unit": {}}}
        found, _ = qualified_tests(
            {s: {"test_results": {"testSame()": result}} for s in ("test/A.t.sol:A", "test/B.t.sol:B")}
        )
        self.assertEqual(set(found), {"test/A.t.sol:A::testSame()", "test/B.t.sol:B::testSame()"})

    def test_source_hashes_bind_pre_and_post_and_recompute_contents(self):
        files = {"src/A.sol": "01" * 32}
        deps = {"coreCommit": "a" * 40}
        key = hashlib.sha256(
            json.dumps({"files": files, "dependencies": deps}, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        pre = {
            "sourceRevision": "a" * 40,
            "sourceDirty": False,
            "sourceTreeDigest": key,
            "files": files,
            "dependencies": deps,
        }
        post = copy.deepcopy(pre)
        post["files"]["src/A.sol"] = "02" * 32
        with self.assertRaises(ValueError):
            source_pair(pre, post, pre)
        with self.assertRaises(ValueError):
            source_pair(post, post, pre)

    def test_missing_failed_and_tampered_commands_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            d = Path(folder)
            file = d / "sample.txt"
            file.write_text("complete")
            row = {
                "id": "sample",
                "argv": ["sample"],
                "exitCode": 0,
                "workingDirectory": "fixture",
                "startedAt": "2026-11-28T00:00:00Z",
                "finishedAt": "2026-11-28T00:01:00Z",
                "outputs": {"sample.txt": hashlib.sha256(file.read_bytes()).hexdigest()},
            }
            cmd = {"sample": {"sample.txt"}}
            self.assertTrue(command_outputs(d, [row], cmd))
            for bad in ([], [{**row, "exitCode": 4}], [{**row, "outputs": {}}], [row, row]):
                with self.assertRaises(ValueError):
                    command_outputs(d, bad, cmd)
            file.write_text("changed")
            with self.assertRaises(ValueError):
                command_outputs(d, [row], cmd)

    def test_cross_run_or_legacy_artifact_cannot_be_a_current_measurement(self):
        for record in ({"id": "crossed"}, {"id": "crossed", "runId": "older-run"}):
            with self.assertRaisesRegex(ValueError, "run identity"):
                scenario("crossed", record, "current", {})

    def test_group_name_is_insufficient_to_identify_comparable_runs(self):
        fields = {
            "openingStateDigest": "0x" + "1" * 64,
            "objectiveDigests": ["0x" + "2" * 64, "0x" + "3" * 64],
            "priceWad": "100",
            "comparisonGroup": "weth-usdc-1-vs-0.8-v1",
        }
        enabled = {**fields, "id": "crossed"}
        baseline = {
            **fields,
            "id": "crossing-disabled",
            "objectiveDigests": ["0x" + "4" * 64, "0x" + "3" * 64],
        }
        with self.assertRaisesRegex(ValueError, "controlled"):
            bench_groups([enabled, baseline], pairs=[("crossed", "crossing-disabled")])
