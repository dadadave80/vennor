import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.assemble_evidence import REQUIRED
from scripts.evidence_run import SUITES, collect, digest, write


class CiEvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.parts = Path(temp.name) / "parts"
        self.run = Path(temp.name) / "ci-42"
        self.run.mkdir()
        self.source = {"sourceRevision": "a" * 40, "sourceTreeDigest": "b" * 64, "sourceDirty": False}
        for suite, keys in SUITES.items():
            part = self.parts / f"suite-{suite}"
            part.mkdir(parents=True)
            write(part / "suite.json", {**self.source, "suite": suite, "runId": self.run.name, "profile": "ci"})
            rows = []
            for key in keys:
                outputs = {}
                for name in REQUIRED.get(key, {"sdk-abi.txt"}):
                    path = part / name
                    path.write_text(key)
                    outputs[name] = digest(path)
                rows.append({
                    "id": key, "exitCode": 0, "argv": [key], "workingDirectory": suite, "outputs": outputs,
                    "startedAt": "2026-12-01T00:00:00Z", "finishedAt": "2026-12-01T00:00:01Z",
                })
            write(part / "commands.json", rows)
        contracts = self.parts / "suite-contracts"
        for name in ("source-before.json", "source-after.json", "metadata.json"):
            write(contracts / name, self.source)
        (contracts / "inputs").mkdir()
        write(contracts / "inputs/fixtures.json", {})

    def test_collects_each_command_and_its_original_outputs(self):
        collect(self.run, self.parts, self.source, "ci")
        rows = json.loads((self.run / "commands.json").read_text())
        self.assertEqual([r["id"] for r in rows], [key for keys in SUITES.values() for key in keys])
        for row in rows:
            for name, expected in row["outputs"].items():
                self.assertEqual(digest(self.run / name), expected)

    def test_reports_failed_missing_stale_and_tampered_suites_together(self):
        write(self.parts / "suite-python/failure.json", {"error": "test failed"})
        (self.parts / "suite-sdk/suite.json").unlink()
        marker = self.parts / "suite-agents/suite.json"
        write(marker, {**json.loads(marker.read_text()), "sourceRevision": "c" * 40})
        (self.parts / "suite-web/web-check.txt").write_text("changed")
        with self.assertRaises(ValueError):
            collect(self.run, self.parts, self.source, "ci")
        text = (self.run / "release.md").read_text()
        self.assertIn("| contracts | Passed |", text)
        for suite in ("python", "sdk", "agents", "web"):
            self.assertIn(f"| {suite} | Failed or incomplete |", text)
        self.assertFalse((self.run / "commands.json").exists())
