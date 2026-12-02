import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from assemble_evidence import (
    FLOW, SCENARIOS, bench_groups, command_outputs, optimizer_settings, qualified_tests, read_json, source_pair,
    reference_model_gate, scenario,
)

# Written by `testBenchmarkFlowThenSettle()` with VENNOR_RUN_ID=cand-task10 on the final contracts.
FLOW_FIXTURE = Path(__file__).resolve().parent / "fixtures/flow-then-settle.json"


class RunIntegrityTests(unittest.TestCase):
    def test_only_archived_source_with_its_study_receipt_reports_the_study_gate(self):
        files = {"model/study.py": "ab" * 32}
        study = {
            "id": "study-check", "argv": ["python3", "-m", "model.study", "--check"],
            "outputs": {"study-check.txt": "cd" * 32},
        }
        self.assertEqual(reference_model_gate({}, [])["test"], "python-tests, integrity-tests")
        self.assertEqual(reference_model_gate(files, [study])["test"], "study-check, integrity-tests")
        for source, commands in (({}, [study]), (files, []), (files, [{**study, "outputs": {}}]),
                                 (files, [{**study, "argv": ["python3", "--version"]}])):
            with self.subTest(source=source, commands=commands), self.assertRaises(ValueError):
                reference_model_gate(source, commands)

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

    def test_release_run_requires_the_optimizer_at_1500_runs(self):
        optimizer_settings({"optimizer": True, "optimizer_runs": 1500})
        for config in (
            {"optimizer": True, "optimizer_runs": 200},
            {"optimizer": False, "optimizer_runs": 1500},
            {"optimizer": True, "optimizer_runs": "1500"},
            {},
        ):
            with self.assertRaisesRegex(ValueError, "1500 runs"):
                optimizer_settings(config)

    def test_flow_scenario_whose_identity_is_off_by_one_is_rejected(self):
        record = read_json(FLOW_FIXTURE)
        tests = {SCENARIOS[FLOW][3]: {}}
        accepted = scenario(FLOW, record, record["runId"], tests)
        self.assertEqual(
            int(accepted["soldA"]) + int(accepted["flowSellA"]), int(accepted["grossRequestedBase0"])
        )
        self.assertNotIn("flowLogsAbi", accepted)
        for key, delta in (("flowSellA", 1), ("flowSellA", -1), ("grossRequestedBase0", 1)):
            tampered = {**record, key: str(int(record[key]) + delta)}
            with self.assertRaisesRegex(ValueError, "gross requested"):
                scenario(FLOW, tampered, record["runId"], tests)
        with self.assertRaisesRegex(ValueError, "charged cost"):
            scenario(FLOW, {**record, "flowLossAQuote": "1"}, record["runId"], tests)
        with self.assertRaisesRegex(ValueError, "FlowIntent digest"):
            scenario(FLOW, {**record, "flowIntentDigest": "0x" + "1" * 64}, record["runId"], tests)
        with self.assertRaisesRegex(ValueError, "flow fields outside"):
            label, group, _, producer = SCENARIOS["standalone"]
            standalone = {**record, "id": "standalone", "comparisonGroup": group, "producer": producer,
                          "settlementLogCount": 2}
            scenario("standalone", standalone, record["runId"], {producer: {}})
