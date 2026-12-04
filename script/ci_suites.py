"""Select the checks that consume a changed file in the PR's test merge."""

from fnmatch import fnmatchcase
import os
import subprocess

BUN = {"sdk", "agents", "web"}
ALL = BUN | {"contracts", "python", "subgraph"}

# First match wins. Shared inputs come before their owning directory.
RULES = (
    (("web/public/*",), {"web"}),  # Includes the published Markdown solver guide.
    (("docs/*", "*.md", ".vscode/*", ".gitignore", "LICENSE", "LICENSE.*", ".env.example"), set()),
    (("script/ci_suites.py", "script/tests/test_ci_suites.py"), ALL),
    (("subgraph/schema.graphql", "subgraph/config/*", "web/lib/subgraph.ts", "web/tests/fixtures/workspace-run.json"),
     {"subgraph", "web"}),
    (("subgraph/*",), {"subgraph"}),
    (("sdk/src/abi.ts",), BUN | {"contracts"}),
    (("sdk/src/*", "sdk/package.json", "bun.lock", "package.json"), BUN),
    (("sdk/*",), {"sdk"}),
    (("agents/src/*", "agents/scripts/local-context.ts", "agents/package.json"), {"agents", "web"}),
    (("agents/*",), {"agents"}),
    (("web/*", ".vercelignore"), {"web"}),
    (("src/PairClearinghouse.sol",), {"contracts", "sdk", "subgraph"}),
    (("evidence/sdk-parity-solar.json",), {"contracts", "sdk"}),
    (("model/fixtures.json", "model/native_history.json"), {"contracts", "python"}),
    (("script/resolve-forge.sh",), {"contracts", "python", "subgraph"}),
    (("src/*", "lib/*", "foundry.toml", "foundry.lock", ".gitmodules", "remappings.txt", "script/bootstrap.sh"),
     {"contracts", "subgraph"}),
    (("test/*", "script/*.sol",
      "script/export_sdk_abi.py", "script/deployment_sizes.py"), {"contracts"}),
    (("model/*", "script/*.py"), {"python"}),
    (("deployments/31337/seeded-pair.json",), BUN),
    (("deployments/1301/flow-pair.json", "deployments/1301/flow-workspace.json"), {"sdk", "web"}),
    (("deployments/1301/fork-input.json", "deployments/31337/solar/*", "evidence/sdk-parity.json"), {"sdk"}),
    (("evidence/buyback-rehearsal.json", "evidence/index-rehearsal.json"), {"web"}),
    (("deployments/1301/flow-fork-e11e7a5.json", "deployments/1301/solar/fork-result.json",
      "evidence/unichain-sepolia.json"), set()),  # Archived receipts, linked only from documentation.
)


def affected_suites(paths):
    selected = set()
    for path in paths:
        for patterns, suites in RULES:
            if any(fnmatchcase(path, pattern) for pattern in patterns):
                selected.update(suites)
                break
        else:
            return ALL  # Includes workflow edits and new, unclassified inputs.
    return selected


if __name__ == "__main__":
    selected = ALL
    if os.environ["GITHUB_EVENT_NAME"] == "pull_request":
        # The checkout is GitHub's test merge. Its first parent is the base actually tested.
        # Disabling rename detection includes both the deleted path and the added path.
        diff = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"])
        selected = affected_suites(os.fsdecode(path) for path in diff.split(b"\0") if path)
    for suite in sorted(ALL):
        print(f"{suite}={'true' if suite in selected else 'false'}")
