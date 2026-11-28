"""Check the Task 3 deployment artifacts, including ABI-encoded constructor arguments."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = (
    "VennorFactory", "ClearinghouseDeployer", "HookDeployer", "VaultDeployer",
    "PairClearinghouse", "VennorHook", "StrategyVault",
)


def argument_bytes(param):
    kind = param["type"]
    if kind == "tuple":
        return sum(argument_bytes(field) for field in param["components"])
    if re.fullmatch(r"address|bool|u?int[0-9]+|bytes[0-9]+", kind):
        return 32
    raise ValueError(f"Actual deployment arguments required to size ABI type {kind}")


def measure(name):
    artifact = json.loads((ROOT / "out" / f"{name}.sol" / f"{name}.json").read_text())
    constructor = next(entry for entry in artifact["abi"] if entry["type"] == "constructor")
    args = sum(argument_bytes(param) for param in constructor["inputs"])
    runtime = len(bytes.fromhex(artifact["deployedBytecode"]["object"].removeprefix("0x")))
    creation = len(bytes.fromhex(artifact["bytecode"]["object"].removeprefix("0x")))
    if runtime > 24576 or creation + args > 49152:
        raise ValueError(f"{name} exceeds the deployment size limits")
    return {"runtimeBytes": runtime, "constructorArgsBytes": args, "initcodeBytes": creation + args}


if __name__ == "__main__":
    print(json.dumps({name: measure(name) for name in CONTRACTS}, indent=2))
