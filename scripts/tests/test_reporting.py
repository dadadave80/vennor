import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.export_review import Report, validate, load_manifest
from scripts.export_release_note import release_note

ROOT = Path(__file__).resolve().parents[2]


class ExportTests(unittest.TestCase):
    def test_historical_schema_is_named_on_all_portable_outputs(self):
        path = ROOT / "evidence/run.json"
        raw, data = load_manifest(path)
        self.assertIn("Historical schema 1", Report(data, raw, path.with_suffix(".html"), path).render())
        self.assertIn("Historical schema 1", release_note(data, raw, path, path.with_suffix(".md")))

    def test_v2_public_projection_and_portable_download_preserve_verified_bytes(self):
        from unittest.mock import patch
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
        d["scenarios"].append(sole)
        for row in d["scenarios"]:
            row.update(
                runId=d["runId"],
                executionMode="single" if row is sole else "paired",
                openingStateDigest="0x" + "ab" * 32,
                objectiveDigests=["0x" + "12" * 32, "0x" + "34" * 32][: len(row["vaults"])],
            )
            for suffix in "AB"[: len(row["vaults"])]:
                row["sellToken0" + suffix] = suffix == "A"
                for key in ("sold", "matchedSell", "matchedBuy", "residualSell", "residualBuy"):
                    row[key + suffix] = "0"
                row["explicitFee" + suffix + "Quote"] = "0"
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
            self.assertEqual(rendered.count('class="panel scenario"'), 5)
            self.assertIn("Independent execution", rendered)
            release = release_note(d, raw, manifest, root / "release.md")
            self.assertIn("Verified run export-unit", release)
            self.assertIn("| Independent execution | Vault A", release)
            self.assertNotIn("| Independent execution | Vault B", release)
            with patch("scripts.assemble_evidence.assemble", return_value={**d, "runId": "different-run"}):
                with self.assertRaisesRegex(ValueError, "recomputed"):
                    load_manifest(manifest)
