from pathlib import Path
import re
import unittest

from script.ci_suites import affected_suites


class SuiteSelectionTest(unittest.TestCase):
    def test_changed_paths_select_their_consumers(self):
        typescript = {"sdk", "agents", "web"}
        all_suites = {"contracts", "python", "subgraph"} | typescript
        cases = [
            (["README.md", "docs/demo-script.md", ".vscode/settings.json", ".gitignore"], set()),
            (["src/StrategyVault.sol"], {"contracts", "subgraph"}),
            (["src/PairClearinghouse.sol"], {"contracts", "sdk", "subgraph"}),
            (["src/demo/WorkspaceRebalancer.sol"], {"contracts", "subgraph"}),
            (["subgraph/bun.lock", "subgraph/src/common.ts"], {"subgraph"}),
            (["subgraph/schema.graphql"], {"subgraph", "web"}),
            (["subgraph/config/1301.json"], {"subgraph", "web"}),
            (["subgraph/README.md"], set()),
            (["web/lib/subgraph.ts", "web/tests/fixtures/workspace-run.json"], {"subgraph", "web"}),
            (["script/bootstrap.sh"], {"contracts", "subgraph"}),
            (["model/reference.py"], {"python"}),
            (["bun.lock"], typescript),
            (["web/app/page.tsx"], {"web"}),
            (["web/public/solver-integration.md"], {"web"}),
            (["sdk/src/intent.ts"], typescript),
            (["sdk/src/abi.ts"], typescript | {"contracts"}),
            (["sdk/tests/intent.test.ts"], {"sdk"}),
            (["agents/tests/manager.test.ts"], {"agents"}),
            (["model/fixtures.json"], {"contracts", "python"}),
            (["deployments/31337/seeded-pair.json"], typescript),
            ([".github/workflows/test.yml"], all_suites),
            (["new-build-tool.toml"], all_suites),
            (["web/app/page.tsx", "agents/tests/store.test.ts", "README.md"], {"web", "agents"}),
        ]
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(affected_suites(paths), expected)

    def test_web_imports_stay_inside_uploaded_subgraph_inputs(self):
        root = Path(__file__).resolve().parents[2]
        allowed_evidence = {
            root / "evidence/buyback-rehearsal.json",
            root / "evidence/index-rehearsal.json",
        }
        imports = re.compile(r"""(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)[\x22\x27](\.\.?/[^\x22\x27]+)[\x22\x27]""")
        for directory in ("app", "components", "lib"):
            for source in (root / "web" / directory).rglob("*.ts*"):
                for specifier in imports.findall(source.read_text()):
                    target = (source.parent / specifier).resolve()
                    self.assertFalse(target.is_relative_to(root / "subgraph"), f"{source} imports {target}")
                    if target.is_relative_to(root / "evidence"):
                        self.assertIn(target, allowed_evidence)
