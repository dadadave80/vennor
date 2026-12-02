import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from scripts.export_review import ARCHIVED_EVIDENCE_REVISION, Report, load_manifest
from scripts.export_release_note import release_note

ROOT = Path(__file__).resolve().parents[2]


class ExportTests(unittest.TestCase):
    def test_historical_schema_is_named_on_all_portable_outputs(self):
        path = ROOT / "evidence/run.json"
        raw, data = load_manifest(path)
        self.assertIn("Historical schema 1", Report(data, raw, path.with_suffix(".html"), path).render())
        self.assertIn("Historical schema 1", release_note(data, raw, path, path.with_suffix(".md")))

    def test_legacy_report_links_to_archived_records_when_the_local_copy_is_absent(self):
        manifest = ROOT / "evidence/run.json"
        raw, data = load_manifest(manifest)
        with TemporaryDirectory() as temp, patch("scripts.export_review.ROOT", Path(temp)):
            record = data["artifacts"]["foundry"]
            out = Path(temp) / "report.html"
            report = Report(data, raw, out, manifest)
            archive_url = f"https://github.com/dadadave80/vennor/blob/{ARCHIVED_EVIDENCE_REVISION}/{record}"
            self.assertIn(f'href="{archive_url}"', report.render())
            self.assertNotIn(archive_url, Report(data, raw + "\n", out, manifest).render())
            local = Path(temp) / record
            local.parent.mkdir(parents=True)
            local.touch()
            self.assertIn(f'href="{record}"', report.render())
            self.assertNotIn(archive_url, report.render())

    def test_v2_public_projection_and_portable_download_preserve_verified_bytes(self):
        from scripts.export_review import main as publish
        import re
        import sys

        d = json.loads((ROOT / "evidence/run.json").read_text())
        d.update(schemaVersion=2, runId="export-unit", artifacts={})
        sole = {
            **d["scenarios"][1],
            "id": "standalone",
            "label": "Independent execution",
            "vaults": d["scenarios"][1]["vaults"][:1],
        }
        flow = {**sole, "id": "flow-then-settle", "label": "Flow, then settlement", "comparisonGroup": "single"}
        d["scenarios"] += [sole, flow]
        for row in d["scenarios"]:
            row.update(
                runId=d["runId"],
                executionMode="single" if row in (sole, flow) else "paired",
                openingStateDigest="0x" + "ab" * 32,
                objectiveDigests=["0x" + "12" * 32, "0x" + "34" * 32][: len(row["vaults"])],
            )
            for suffix in "AB"[: len(row["vaults"])]:
                row["sellToken0" + suffix] = suffix == "A"
                for key in ("sold", "matchedSell", "matchedBuy", "residualSell", "residualBuy"):
                    row[key + suffix] = "0"
                row["explicitFee" + suffix + "Quote"] = "0"
        flow.update(flowSellA="250", flowBuyA="500", flowLossAQuote="0")
        with TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = root / "run.json"
            app = root / "public/evidence.json"
            html = root / "review.html"
            raw = json.dumps(d, indent=2) + "\n"
            manifest.write_text(raw)
            with (
                patch("scripts.assemble_evidence.assemble", return_value=d),
                patch.object(
                    sys,
                    "argv",
                    [
                        "export_review.py",
                        "--manifest",
                        str(manifest),
                        "--output",
                        str(html),
                        "--app-output",
                        str(app),
                    ],
                ),
            ):
                publish()
            self.assertEqual(app.read_bytes(), manifest.read_bytes())
            rendered = html.read_text()
            self.assertEqual(
                json.loads(
                    re.search(
                        r'<script id="embedded-manifest" type="application/json">(.*?)</script>',
                        rendered,
                        re.S,
                    )[1]
                ),
                raw,
            )
            self.assertEqual(rendered.count('class="panel scenario"'), len(d["scenarios"]))
            self.assertIn("Independent execution", rendered)
            self.assertIn("<h3>Flow, then settlement</h3>", rendered)
            release = release_note(d, raw, manifest, root / "release.md")
            self.assertIn("Verified run export-unit", release)
            self.assertIn("| Independent execution | Vault A", release)
            self.assertNotIn("| Independent execution | Vault B", release)
            self.assertIn("| Flow, then settlement | Vault A", release)
            with patch("scripts.assemble_evidence.assemble", return_value={**d, "runId": "different-run"}):
                with self.assertRaisesRegex(ValueError, "recomputed"):
                    load_manifest(manifest)

    def test_published_run_without_the_flow_scenario_is_recomputed_by_its_own_recorded_scripts(self):
        fixture = "evidence/runs/vennor-solar-release"
        archive = subprocess.check_output(["git", "archive", ARCHIVED_EVIDENCE_REVISION, fixture], cwd=ROOT)
        with TemporaryDirectory() as temp:
            subprocess.run(["tar", "-x", "-C", temp], input=archive, check=True)
            run = Path(temp) / fixture
            manifest = run / "run.json"
            raw, data = load_manifest(manifest)
            self.assertNotIn("flow-then-settle", {s["id"] for s in data["scenarios"]})
            self.assertIn("Independent execution", Report(data, raw, run / "review.html", manifest).render())
            source = run / "source-before.json"
            original = source.read_text()
            for edit, error in (
                (lambda f: f.update({"scripts/assemble_evidence.py": "00" * 32}), "differs from the run's recorded source"),
                (lambda f: f.update({"test/FlowBenchmark.t.sol": "00" * 32}), "must include the flow scenario"),
            ):
                before = json.loads(original)
                edit(before["files"])
                source.write_text(json.dumps(before))
                with self.assertRaisesRegex(ValueError, error):
                    load_manifest(manifest)
