import os
import subprocess
import tempfile
import unittest
from pathlib import Path

RESOLVER = Path(__file__).resolve().parents[2] / "scripts" / "resolve-forge.sh"


class ForgeResolutionTest(unittest.TestCase):
    def test_explicit_override_wins_without_forge_on_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            override = root / "my forge"
            override.touch(mode=0o755)
            local = root / "tooling" / "forge"
            local.parent.mkdir()
            local.touch(mode=0o755)
            env = {"PATH": "", "VENNOR_FORGE": "./my forge", "MANDATE_FORGE": str(local)}
            actual = subprocess.check_output(
                ["/bin/bash", RESOLVER], cwd=root, env=env, text=True
            ).strip()
            self.assertTrue(os.path.isabs(actual))
            self.assertTrue(os.path.samefile(actual, override))
            env["VENNOR_FORGE"] = "./missing"
            failed = subprocess.run(["/bin/bash", RESOLVER], cwd=root, env=env, capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
