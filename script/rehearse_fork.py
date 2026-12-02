"""Replay the Unichain Sepolia lifecycle against a fixed public block (read-only RPC)."""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INPUT = Path("deployments/1301/fork-input.json")
SUITE = "script/fork/UnichainLifecycle.t.sol:UnichainLifecycleTest"
TEST = "test_fixedBlockSeedActivatePairSingleExit()"
FLOW_SUITE = "script/fork/UnichainFlowLifecycle.t.sol:UnichainFlowLifecycleTest"
FLOW_TEST = "test_hookReferencedFlowLifecycleThroughUniversalRouter()"
ROUTER_TEST = "test_gasAcceptanceUniversalRouterFullFill()"
CONTRACTS = "^(UnichainLifecycleTest|UnichainFlowLifecycleTest)$"


def run(*args, env=None):
    return subprocess.check_output(args, cwd=ROOT, text=True, env=env).strip()


def check_anchor(config):
    body = {"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber",
            "params": [hex(config["blockNumber"]), False]}
    request = urllib.request.Request(config["rpc"], json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        header = json.load(response).get("result")
    if not header or (header["hash"], header["timestamp"], int(header["number"], 16)) != (
        config["blockHash"], config["timestamp"], config["blockNumber"]
    ):
        raise ValueError("upstream block differs from deployment input")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    output = parser.parse_args().output
    revision = run("git", "rev-parse", "HEAD")
    source_paths = ["src", ":(glob)script/**/*.sol", "test/helpers", str(INPUT), "script/rehearse_fork.py",
                    "script/scaffold_dependencies.py", ".gitmodules", "foundry.lock",
                    "script/resolve-forge.sh", "DEPENDENCIES.md", "remappings.txt", "foundry.toml"]
    if run("git", "status", "--porcelain", "--", *source_paths):
        raise ValueError("commit fork run inputs before capturing evidence")
    from scaffold_dependencies import CORE, scaffold_dependencies
    dependencies = scaffold_dependencies()
    core = dependencies[CORE]
    config = json.loads((ROOT / INPUT).read_bytes())
    check_anchor(config)
    forge = run("bash", "script/resolve-forge.sh")
    args = ["test", "--offline", "--fork-url", config["rpc"], "--fork-block-number",
            str(config["blockNumber"]), "--match-contract", CONTRACTS, "-vv", "--json"]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("FOUNDRY_", "DAPP_"))}
    forge_version = run(forge, "--version")
    if "7c15a1dd0ca75f2b4d6d7961ac55aacbe5cf6378" not in forge_version:
        raise ValueError("use the Foundry release in DEPENDENCIES.md")
    proc = subprocess.run([forge, *args], cwd=ROOT, text=True, stdout=subprocess.PIPE,
                          env={**env, "FOUNDRY_TEST": "script/fork"})
    if not proc.stdout.strip():
        raise ValueError(f"Forge returned no test result (exit {proc.returncode})")
    raw = json.loads(proc.stdout)
    result = raw[SUITE]["test_results"][TEST]
    if proc.returncode or result["status"] != "Success" or result["fork_block_number"] != config["blockNumber"]:
        raise ValueError(f"fork lifecycle failed: {result.get('reason')}")
    labels = {line.partition(":")[0] for line in result["decoded_logs"]}
    required = {"fork deployment ID", "fork pool ID", "fork paired settlement", "fork standalone settlement",
                "fork exit A USDC atoms", "fork exit A WETH atoms", "fork exit B USDC atoms", "fork exit B WETH atoms"}
    if not required <= labels:
        raise ValueError(f"missing lifecycle logs: {sorted(required - labels)}")
    flow = {}
    for test in (FLOW_TEST, ROUTER_TEST):
        outcome = raw[FLOW_SUITE]["test_results"][test]
        if outcome["status"] != "Success" or outcome["fork_block_number"] != config["blockNumber"]:
            raise ValueError(f"fork flow lifecycle failed: {test} {outcome.get('reason')}")
        flow[test] = {"status": outcome["status"], "logs": outcome["decoded_logs"]}
    labels = {line.partition(":")[0] for line in flow[FLOW_TEST]["logs"]}
    required = {"fork flow hook", "fork flow vault A", "fork flow vault B", "fork flow pool ID", "fork flow id",
                "fork fill gas 1000000 sold atoms", "fork fill gas forge sold atoms", "fork flow sell filled atoms",
                "fork flow buy filled atoms", "fork flow exit both vaults closed"}
    if not required <= labels:
        raise ValueError(f"missing flow lifecycle logs: {sorted(required - labels)}")
    if not any(line.startswith("ROW | Universal Router") for line in flow[ROUTER_TEST]["logs"]):
        raise ValueError("missing Universal Router gas row")
    if run("git", "rev-parse", "HEAD") != revision or run("git", "status", "--porcelain", "--", *source_paths):
        raise ValueError("source changed during fork rehearsal")
    check_anchor(config)
    if scaffold_dependencies() != dependencies:
        raise ValueError("dependencies changed during fork replay")
    record = {"environment": "local Forge simulation of Unichain Sepolia historical state",
              "sourceRevision": revision, "v4CoreRevision": core, "scaffoldDependencies": dependencies, "input": config,
              "inputSha256": hashlib.sha256((ROOT / INPUT).read_bytes()).hexdigest(),
              "forge": forge_version, "command": ["forge", *args], "suite": SUITE,
              "test": TEST, "status": result["status"], "logs": result["decoded_logs"],
              "flowSuite": FLOW_SUITE, "flowTests": flow}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=output.parent, delete=False) as f:
        json.dump(record, f, indent=2)
        f.write("\n")
    os.replace(f.name, output)
    print(f"Verified fork lifecycle at {config['blockHash']}; evidence in {output}")


if __name__ == "__main__":
    main()
