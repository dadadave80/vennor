import unittest

from script.ci_suites import affected_suites


class SuiteSelectionTest(unittest.TestCase):
    def test_changed_paths_select_their_consumers(self):
        typescript = {"sdk", "agents", "web"}
        all_suites = {"contracts", "python"} | typescript
        cases = [
            (["README.md", "docs/demo-script.md", ".vscode/settings.json", ".gitignore"], set()),
            (["src/StrategyVault.sol"], {"contracts"}),
            (["src/PairClearinghouse.sol"], {"contracts", "sdk"}),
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
