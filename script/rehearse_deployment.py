"""Create an isolated local Anvil chain and verify a fresh, seeded Vennor deployment."""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
POLICY = "(int24,int24,int24,int24,int24,int24,uint32,uint32,uint64,uint64,uint16,uint16,uint16,uint16,uint256,uint256)"
CONFIG = f"(address,address,address,address,uint24,int24,uint160,address[2],{POLICY}[2],bytes32)"
SEEDS = "(address,uint256,uint256)[2]"
DEPLOYMENT = "(bytes32,address,address,address[2],bytes32,bytes32[2])"
HELPERS = ["ClearinghouseDeployer", "HookDeployer", "VaultDeployer"]


def run(args, **kwargs):
    return subprocess.check_output(args, text=True, cwd=ROOT, **kwargs).strip()


def solar_path():
    binary = shutil.which("solar")
    if not binary:
        raise ValueError("Install Solar 0.3.1 from the pinned Foundry release on PATH")
    path = Path(binary).resolve(strict=True)
    if "Commit SHA: a849fe3d14dd46c133efeba197b4838f07c107b5" not in run([path, "--version"]).splitlines():
        raise ValueError("Expected Solar 0.3.1 from the pinned Foundry release on PATH")
    return path


def check(condition, message):
    if not condition:
        raise ValueError(message)


def arg(value):
    if isinstance(value, tuple):
        return "(" + ",".join(map(arg, value)) + ")"
    if isinstance(value, list):
        return "[" + ",".join(map(arg, value)) + "]"
    return str(value)


def word(value):
    return f"0x{value:064x}"


def artifact(name):
    path = next((ROOT / "out").glob(f"*/{name}.json"))
    return json.loads(path.read_text())


def source_files(lifecycle=False):
    files = {
        *ROOT.glob("src/**/*.sol"), ROOT / "foundry.toml", ROOT / "script/DeployVennor.s.sol",
        ROOT / "script/base/BaseScript.sol", ROOT / "test/utils/Deployers.sol",
        ROOT / "test/helpers/NativeFixture.sol", ROOT / "foundry.lock", ROOT / ".gitmodules",
        ROOT / "remappings.txt", ROOT / "script/scaffold_dependencies.py", Path(__file__).resolve(),
    }
    if lifecycle:
        files.update(ROOT.glob("agents/src/**/*.ts"))
        files.update(ROOT.glob("sdk/src/**/*.ts"))
        files.update(ROOT / name for name in (
            "agents/scripts/capture-lifecycle.ts", "agents/scripts/local-context.ts",
            "agents/scripts/rehearse-rfq.ts", "agents/scripts/rehearse-flow.ts", "agents/scripts/export-preflight.py",
            "agents/fixtures/local-rfq.ts", "sdk/scripts/verify-lifecycle.ts", "sdk/scripts/verify-local.ts",
            "script/resolve-forge.sh", "script/export_sdk_abi.py",
            "script/AgentPreflight.sol", "package.json", "agents/package.json", "sdk/package.json",
            "bun.lock", "DEPENDENCIES.md", "remappings.txt",
        ))
    return {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(files)}


def lifecycle_provenance(binaries):
    pins = (ROOT / "DEPENDENCIES.md").read_text()
    if __package__:
        from .scaffold_dependencies import CORE, scaffold_dependencies
    else:
        from scaffold_dependencies import CORE, scaffold_dependencies
    modules = scaffold_dependencies()
    tools = {}
    for name,binary in binaries.items():
        version = run([binary, "--version"])
        if name in {"anvil", "cast", "forge"}:
            release = re.search(r"Version: ([^\s]+)", version)
            commit = re.search(r"Commit SHA: ([0-9a-f]{40})", version)
            check(release and commit and f"| Foundry | `v{release[1]}`, commit `{commit[1]}` |" in pins,
                  f"{name} does not match the Foundry release pin")
        if name == "bun":
            check(f"| Bun | `{version}` |" in pins, "Bun does not match dependency pin")
        if name == "solar":
            check("Commit SHA: a849fe3d14dd46c133efeba197b4838f07c107b5" in version.splitlines(), "unexpected Solar compiler")
        with Path(binary).resolve().open("rb") as f:
            checksum = hashlib.sha256()
            for chunk in iter(lambda: f.read(1 << 20), b""):
                checksum.update(chunk)
        tools[name] = {"version": version, "sha256": checksum.hexdigest()}
    return {"coreCommit": modules[CORE], "scaffoldDependencies": modules, "tools": tools,
            "pythonVersion": sys.version}


def rehearse(url, forge, cast, output, broadcast_dir, *, lifecycle=None, compiler=None, reference="external"):
    hook_reference = reference == "hook"

    def rpc(method, *params):
        payload = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode()
        req = Request(url, data=payload, headers={"Content-Type": "application/json"})
        with urlopen(req, timeout=10) as response:
            result = json.load(response)
        if "error" in result:
            raise ValueError(f"{method}: {result['error']}")
        return result["result"]

    def abi(types, *values):
        return run([cast, "abi-encode", "f(" + types + ")", *map(arg, values)])

    def keccak(data):
        return run([cast, "keccak"], input=data)

    def calldata(sig, *values):
        return run([cast, "calldata", sig, *map(arg, values)])

    def read(address, signature, *args):
        data = rpc("eth_call", {"to": address, "data": calldata(signature, *args)}, "latest")
        result = json.loads(run([cast, "decode-abi", "--json", signature, data]))["data"]
        return result[0] if len(result) == 1 else result

    def code(address):
        return rpc("eth_getCode", address, "latest")

    def init(name, encoded="0x"):
        return artifact(name)["bytecode"]["object"] + encoded[2:]

    def template_hash(name, value):
        runtime = artifact(name)["deployedBytecode"]
        data = bytearray.fromhex(runtime["object"][2:])
        # Each fixture/helper has at most one immutable (manager self or factory).
        refs = runtime.get("immutableReferences", {})
        check(len(refs) <= 1, f"unexpected immutables in {name}")
        for locations in refs.values():
            for loc in locations:
                start, length = loc["start"], loc["length"]
                data[start : start + length] = int(value, 16).to_bytes(length, "big")
        return keccak("0x" + data.hex())

    accounts = rpc("eth_accounts")
    payer = accounts[0]
    chain = int(rpc("eth_chainId"), 16)
    check(chain == 31337, "local rehearsal chain")
    rpc("anvil_setBlockTimestampInterval", 1)

    def send(data, to=None):
        tx = dict(data=data, gas=hex(25_000_000), **{"from": payer})
        if to:
            tx["to"] = to
        tx_hash = rpc("eth_sendTransaction", tx)
        for _ in range(100):
            receipt = rpc("eth_getTransactionReceipt", tx_hash)
            if receipt:
                break
            time.sleep(0.05)
        check(
            receipt and receipt["status"] == "0x1",
            f"fixture transaction failed: {receipt}",
        )
        return receipt

    def forge_script(sig, *args, broadcast=False):
        command = [
            forge,
            "script",
            "script/DeployVennor.s.sol:DeployVennor",
            "--offline",
            "--rpc-url",
            url,
            "--sender",
            payer,
            "--sig",
            sig,
            *map(arg, args),
        ]
        if compiler:
            command += ["--use", str(compiler)]
        if broadcast:
            command += ["--broadcast", "--unlocked", "--slow", "--non-interactive"]
        else:
            command += ["--disable-block-gas-limit"]
        return run(command, env={**os.environ, "FOUNDRY_BROADCAST": str(broadcast_dir)})

    manager = send(init("PoolManager", abi("address", payer)))["contractAddress"]
    t0, t1 = sorted(send(init("NativeTestToken"))["contractAddress"] for _ in range(2))
    oracle = send(init("NativeTestOracle"))["contractAddress"]
    addresses = [manager, t0, t1, oracle]
    fixtures = ["PoolManager", "NativeTestToken", "NativeTestToken", "NativeTestOracle"]
    expected = [template_hash(name, address) for name, address in zip(fixtures, addresses)]
    check(
        expected == [keccak(code(address)) for address in addresses],
        "local environment artifact mismatch",
    )
    for token, decimals, amount in [(t0, 18, 40 * 10**18), (t1, 6, 80_000 * 10**6)]:
        send(calldata("setDecimals(uint8)", decimals), token)
        send(calldata("mint(address,uint256)", payer, amount), token)
    now = int(rpc("eth_getBlockByNumber", "latest", False)["timestamp"], 16)
    quote = 2 * 10**9
    sqrt_price = math.isqrt((quote << 192) // 10**18)
    tick = -200312  # floor(log_1.0001(2e-9)), checked against PoolManager after initialization
    send(calldata("set(uint256,int24,uint64)", quote, tick, now), oracle)
    nonce = int(rpc("eth_getTransactionCount", payer, "latest"), 16)
    predicted_factory = json.loads(
        run([cast, "compute-address", payer, "--nonce", str(nonce + 3), "--json"])
    )["data"]
    helper_hashes = [template_hash(name, predicted_factory) for name in HELPERS]
    artifacts = {
        name: keccak(init(name))
        for name in [
            *HELPERS,
            "VennorFactory",
            "VennorHook",
            "StrategyVault",
            "PairClearinghouse",
        ]
    }
    build = keccak("0x" + "".join(value[2:] for value in artifacts.values()))
    env_type = "(uint256,address,uint64,address[4],bytes32[4],bytes32[3],bytes32)"
    environment = (chain, payer, nonce, addresses, expected, helper_hashes, build)
    env = abi(env_type, environment)
    forge_script("stage(bytes)", env, broadcast=True)
    factory = predicted_factory
    helper_addresses = [read(factory, name[0].lower() + name[1:] + "()(address)") for name in HELPERS]
    for helper, wanted in zip(helper_addresses, helper_hashes):
        check(
            read(helper, "factory()(address)").lower() == factory.lower()
            and keccak(code(helper)) == wanted,
            "helper readback",
        )
    for name, address in zip(["manager", "currency0", "currency1", "oracle"], addresses):
        check(read(factory, f"{name}()(address)").lower() == address, f"factory {name}")
    check(read(factory, "buildId()(bytes32)") == build, "build identity")
    center = (tick // 60) * 60
    policies = [
        (
            center - 1200,
            center + 1200,
            120,
            3600,
            1200,
            # A pair referenced by its hook allows at most fee / 100 - 1 ticks of spot deviation (29 at 0.30%).
            29 if hook_reference else 600,
            60,
            3600,
            now + 600,
            now + 604800,
            2000,
            1500,
            8500,
            100,
            1000_000000,
            10,
        )
    ] * 2
    seeds = [(accounts[i], 20 * 10**18, 40_000 * 10**6) for i in (3, 4)]
    # A zero pair oracle selects the hook as reference; the factory keeps its constructor oracle.
    pair_oracle = "0x" + "0" * 40 if hook_reference else oracle
    config = (manager, t0, t1, pair_oracle, 3000, 60, sqrt_price, accounts[1:3], policies)

    factory_before = [read(token, "balanceOf(address)(uint256)", factory) for token in (t0, t1)]
    runtime = artifact("VennorFactory")["deployedBytecode"]
    actual_runtime = bytearray.fromhex(code(factory)[2:])
    staged_hash = keccak(code(factory))
    # Every factory immutable was independently read back above. Verify all remaining bytes.
    for locations in runtime["immutableReferences"].values():
        for loc in locations:
            start, length = loc["start"], loc["length"]
            actual_runtime[start : start + length] = bytes(length)
    check("0x" + actual_runtime.hex() == runtime["object"], "factory artifact")
    deployment = forge_script(
        f"run({env_type},bytes32,{CONFIG},{SEEDS})", environment, staged_hash, (*config, word(0)), seeds, broadcast=True
    )
    match = re.search(r"salt: uint256\s+(\d+)", deployment)
    check(match, f"missing deployed salt: {deployment}")
    salt = int(match[1])
    prediction = read(
        factory,
        f"predictPair({CONFIG},{SEEDS},address)({DEPLOYMENT})",
        (*config, word(salt)),
        seeds,
        payer,
    )
    deployment_id, clearing, hook, vaults, pool, policy_hashes = prediction
    last = int(rpc("eth_blockNumber"), 16)
    receipts = [
        rpc("eth_getTransactionReceipt", tx)
        for number in range(1, last + 1)
        for tx in rpc("eth_getBlockByNumber", hex(number), False)["transactions"]
    ]
    check(all(r["status"] == "0x1" for r in receipts), "mined transaction failed")
    pair_topic = keccak("PairCreated(bytes32,address,address,address,address,address,bytes32)")
    creation = [
        log
        for log in receipts[-1]["logs"]
        if log["topics"][0] == pair_topic and log["address"].lower() == factory.lower()
    ]
    check(
        len(creation) == 1 and creation[0]["topics"][1] == deployment_id,
        "missing atomic creation",
    )
    expected_event = abi("address,address,address,address,bytes32", clearing, hook, *vaults, pool)
    check(
        creation[0]["data"].lower() == expected_event.lower(),
        "deployed and predicted addresses differ",
    )
    getter = next(item for item in artifact("VennorHook")["abi"] if item.get("name") == "getHookPermissions")
    fields = getter["outputs"][0]["components"]
    enabled = {"beforeInitialize", "beforeAddLiquidity", "beforeRemoveLiquidity", "beforeSwap", "afterSwap", "beforeSwapReturnDelta"}
    expected = [field["name"] in enabled for field in fields]
    signature = "getHookPermissions()((" + ",".join(field["type"] for field in fields) + "))"
    check(read(hook, signature) == expected, "reported hook permissions")
    mask = int("".join("1" if flag else "0" for flag in expected), 2)
    check(
        int(hook, 16) & ((1 << len(fields)) - 1) == mask and read(hook, "isSealed()(bool)"),
        "hook permissions or seal",
    )
    key = keccak(abi("bytes32,uint256", pool, 6))
    slot = int(read(manager, "extsload(bytes32)(bytes32)", key), 16)
    stored_tick = (slot >> 160) & 0xFFFFFF
    check(
        slot % (1 << 160) == sqrt_price and stored_tick == tick % (1 << 24),
        "initial price or tick",
    )
    domain = read(
        clearing,
        "eip712Domain()(bytes1,string,string,uint256,address,bytes32,uint256[])",
    )
    check(
        domain[1:4] == ["VennorClearinghouse", "1", str(chain)]
        and domain[4].lower() == clearing.lower(),
        "signing domain",
    )
    seed_topic = keccak("VaultSeeded(address,address,uint256,uint256,uint256,uint256)")
    seed_logs = {
        int(log["topics"][1], 16): log
        for log in receipts[-1]["logs"]
        if log["topics"][0] == seed_topic and log["address"].lower() == factory.lower()
    }
    check(len(seed_logs) == 2, "both seed events required")
    seed_records = []
    for i, (vault, seed) in enumerate(zip(vaults, seeds)):
        receiver, a0, a1 = seed
        seed_event = seed_logs[int(vault, 16)]
        check(int(seed_event["topics"][2], 16) == int(receiver, 16), "seed receiver")
        amounts = json.loads(
            run(
                [
                    cast,
                    "decode-abi",
                    "--json",
                    "f()(uint256,uint256,uint256,uint256)",
                    seed_event["data"],
                ]
            )
        )["data"]
        check(list(map(int, amounts[:2])) == [a0, a1], "caller-funded amounts")
        donations = list(map(int, amounts[2:]))
        pool_key = read(vault, "poolKey()((address,address,uint24,int24,address))")
        check(
            [str(value).lower() for value in pool_key] == [t0, t1, "3000", "60", hook.lower()],
            "configured pool",
        )
        policy = read(vault, f"mandate()({POLICY})")
        check([int(v) for v in policy] == list(policies[i]), "policy configuration")
        for sig, wanted in [
            ("curator()(address)", accounts[i + 1]),
            ("bootstrapper()(address)", factory),
            ("clearinghouse()(address)", clearing),
            ("poolId()(bytes32)", pool),
            ("policyHash()(bytes32)", policy_hashes[i]),
        ]:
            check(read(vault, sig).lower() == wanted.lower(), sig)
        check(read(hook, "registeredVault(address)(bool)", vault), "vault registration")
        check(
            read(clearing, ("vaultA" if i == 0 else "vaultB") + "()(address)").lower() == vault.lower(),
            "clearinghouse pair",
        )
        shares = read(vault, "balanceOf(address)(uint256)", receiver)
        assets = read(vault, "totalAssets()(uint256,uint256)")
        check(
            int(shares) == 10**18 and list(map(int, assets)) == [a0 + donations[0], a1 + donations[1]],
            "first seed balances",
        )
        for token in (t0, t1):
            check(
                int(read(token, "allowance(address,address)(uint256)", factory, vault)) == 0,
                "residual factory allowance",
            )
        fields = next(
            item["outputs"][0]["components"]
            for item in artifact("StrategyVault")["abi"]
            if item.get("name") == "mandate"
        )
        seed_records.append(
            dict(
                vault=vault,
                curator=accounts[i + 1],
                policyHash=policy_hashes[i],
                policy={field["name"]: value for field, value in zip(fields, policy)},
                receiver=receiver,
                amount0=str(a0),
                amount1=str(a1),
                shares=shares,
                assets=assets,
                donatedBeforeCreation=amounts[2:],
            )
        )
    decimals = [int(read(token, "decimals()(uint8)")) for token in (t0, t1)]
    factory_after = [read(token, "balanceOf(address)(uint256)", factory) for token in (t0, t1)]
    check(decimals == [18, 6] and factory_after == factory_before, "factory balances or decimals")
    component_salts = {
        tag: keccak(
            abi(
                "bytes32,bytes32",
                deployment_id,
                "0x" + tag.encode().hex().ljust(64, "0"),
            )
        )
        for tag in ("clearinghouse", "hook", "vaultA", "vaultB")
    }
    sources = source_files(lifecycle is not None)
    if lifecycle is not None:
        check(sources == lifecycle["sources"], "source inputs changed during deployment")
    reference_oracle = hook if hook_reference else oracle
    for vault in vaults:
        check(read(vault, "oracle()(address)").lower() == reference_oracle.lower(), "vault reference oracle")
    manifest = dict(
        environment=(
            "ephemeral local Anvil, canonical PoolManager, controlled tokens, pair referenced by its hook"
            if hook_reference else "ephemeral local Anvil, canonical PoolManager, controlled tokens and oracle"
        ),
        trust=(
            "Direct contracts. Fixture token decimals and minting are unrestricted test controls. The pair's reference "
            "is its own hook; the factory's constructor oracle is a deployed test control the pair does not read."
            if hook_reference else
            "Direct contracts. Fixture token decimals, minting and oracle observations are unrestricted test controls."
        ),
        chainId=chain,
        payer=payer,
        factory=factory,
        factoryDeploymentNonce=nonce + 3,
        deploymentId=deployment_id,
        manager=manager,
        currencies=[t0, t1],
        decimals=decimals,
        factoryBalancesBefore=factory_before,
        factoryBalancesAfter=factory_after,
        oracle=reference_oracle,
        factoryOracle=oracle,
        oracleObservation=read(reference_oracle, "read()(uint256,int24,uint64)"),
        buildId=build,
        helpers=dict(zip(HELPERS, helper_addresses)),
        buildCreationCodeHashes=artifacts,
        runtimeCodeHashes={
            addr: keccak(code(addr))
            for addr in [
                *addresses,
                *helper_addresses,
                factory,
                clearing,
                hook,
                *vaults,
            ]
        },
        configSalt=word(salt),
        componentSalts=component_salts,
        hookInitCodeHash=keccak(init("VennorHook", abi("address,address", manager, factory))),
        hook=hook,
        hookMask=hex(mask),
        clearinghouse=clearing,
        eip712Domain=domain,
        poolId=pool,
        fee=3000,
        tickSpacing=60,
        initialSqrtPriceX96=str(sqrt_price),
        initialTick=tick,
        vaults=seed_records,
        blockHash=rpc("eth_getBlockByNumber", "latest", False)["hash"],
        sourceRevision=run(["git", "rev-parse", "HEAD"]),
        sourceFileSha256=sources,
        sourceTreeSha256=hashlib.sha256(json.dumps(sources, sort_keys=True).encode()).hexdigest(),
        sourceDirty=bool(run(["git", "status", "--porcelain", "--", *sources])),
        foundry=run([forge, "--version"]),
        receiptCount=len(receipts),
        receipts=receipts,
    )
    if lifecycle is not None:
        manifest["lifecycleProvenance"] = lifecycle["provenance"]
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Verified {len(receipts)} mined transactions. Atomic pair {deployment_id}. Manifest {output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "deployments/31337/seeded-pair.json")
    parser.add_argument("--sdk-check", action="store_true", help="Verify the generated manifest with the Bun SDK before stopping Anvil")
    parser.add_argument("--agents-check", action="store_true", help="Run the bounded manager and curator signing rehearsal on this local Anvil")
    parser.add_argument("--buyback-check", action="store_true", help="Compare a funded treasury offer with a local fallback desk and settle the revised buyback")
    parser.add_argument("--rfq-check", action="store_true", help="Exercise RFQ selection and timeout fallback on the local chain")
    parser.add_argument("--reference", choices=("external", "hook"), default="external", help="Price reference of the seeded pair: the test oracle, or the pair's own hook")
    parser.add_argument("--flow-check", action="store_true", help="Rest, fill, resume and close flows with the agents on a hook-referenced pair")
    parser.add_argument("--flow-output", type=Path, help="Where --flow-check writes its record (default: <output stem>.flow.json beside the seed manifest)")
    parser.add_argument("--index-check", action="store_true", help="Verify indexed receipts and a same-block exit on local Anvil")
    parser.add_argument("--workspace-check", action="store_true", help="Exercise connected LP and curator workflows on fresh local snapshots")
    parser.add_argument("--lifecycle-check", action="store_true", help="Record seed, activation, settlement and both full exits on an isolated local chain")
    parser.add_argument("--keep-alive", action="store_true", help="Keep this isolated Anvil running for interactive wallet testing until interrupted")
    args = parser.parse_args()
    if args.lifecycle_check:
        if any((args.agents_check, args.rfq_check, args.index_check)):
            parser.error("--lifecycle-check requires the fresh seeded state; run other agent rehearsals separately")
        if args.output.resolve() == (ROOT / "deployments/31337/seeded-pair.json").resolve():
            parser.error("Choose a separate --output directory for the lifecycle evidence")
    if args.reference == "hook" and args.output.resolve() == (ROOT / "deployments/31337/seeded-pair.json").resolve():
        parser.error("--reference hook needs its own --output; the default manifest is the external-oracle pair")
    if args.flow_check and args.reference != "hook":
        parser.error("--flow-check runs on a hook-referenced pair; add --reference hook")
    if args.flow_check and args.lifecycle_check:
        parser.error("--lifecycle-check requires the fresh seeded state; run the flow rehearsal separately")
    check_rfq = args.rfq_check or args.index_check
    forge = run(["bash", "script/resolve-forge.sh"])
    cast = os.environ.get("VENNOR_CAST") or shutil.which("cast")
    anvil = os.environ.get("VENNOR_ANVIL") or shutil.which("anvil")
    check(cast and anvil, "install the pinned Foundry tools")
    lifecycle = None
    compiler = None
    compiler_args = []
    if args.lifecycle_check:
        compiler = solar_path()
        compiler_args = ["--use", str(compiler)]
        binaries = dict(forge=forge, cast=cast, anvil=anvil, solar=compiler, bun=shutil.which("bun"))
        check(binaries["bun"], "Bun is required for the lifecycle")
        lifecycle = {"sources": source_files(True), "provenance": lifecycle_provenance(binaries)}
    run([forge, "build", "--offline", *compiler_args, "script/DeployVennor.s.sol", "test/helpers/NativeFixture.sol"])
    with tempfile.TemporaryDirectory(prefix="vennor-anvil-") as tmp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        process = subprocess.Popen(
            [
                anvil,
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--timestamp",
                "1800000000",
                "--chain-id",
                "31337",
                "--hardfork",
                "cancun",
                "--silent",
            ],
            cwd=tmp,
            stdout=subprocess.DEVNULL,
        )
        try:
            for _ in range(100):
                if process.poll() is not None:
                    raise RuntimeError("local Anvil failed to start")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                        break
                except OSError:
                    time.sleep(0.05)
            rehearse(
                f"http://127.0.0.1:{port}",
                forge,
                cast,
                args.output,
                Path(tmp) / "broadcast",
                lifecycle=lifecycle, compiler=compiler, reference=args.reference,
            )
            if args.sdk_check:
                print(run(["bun", "sdk/scripts/verify-local.ts", f"http://127.0.0.1:{port}", str(args.output.resolve())]))
            rpc_url = f"http://127.0.0.1:{port}"
            if args.buyback_check:
                isolate = args.workspace_check or args.agents_check or check_rfq or args.lifecycle_check
                if isolate:
                    checkpoint = json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_snapshot"]))
                print(run(["bun", "agents/scripts/rehearse-buyback.ts", rpc_url, str(args.output.resolve())]))
                if isolate:
                    check(json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_revert", checkpoint])), "restore seeded state after buyback rehearsal")
            if args.flow_check:
                isolate = args.workspace_check or args.agents_check or check_rfq
                if isolate:
                    checkpoint = json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_snapshot"]))
                flow_output = args.flow_output or args.output.with_suffix(".flow.json")
                flow_output.parent.mkdir(parents=True, exist_ok=True)
                print(run(["bun", "agents/scripts/rehearse-flow.ts", rpc_url, str(args.output.resolve()), str(flow_output.resolve())]))
                record = json.loads(flow_output.read_text())
                settled = record["first"]["settlement"]
                check(record["referenceSource"] == "hook", "flow rehearsal did not run on the hook reference")
                check(int(settled["flowSell"]) > 0 and int(settled["residualSell"]) > 0, "flow rehearsal settled no fill or no remainder")
                check(int(settled["sold"]) + int(settled["flowSell"]) == int(record["first"]["sellAmount"]), "flow rehearsal leg identity")
                check(record["second"]["closeTransaction"], "flow rehearsal second flow not closed")
                if isolate:
                    check(json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_revert", checkpoint])), "restore seeded state after flow rehearsal")
            if args.workspace_check:
                manifest = json.loads(args.output.read_text())
                result = {key: manifest[key] for key in ("chainId", "blockHash", "sourceRevision", "sourceDirty", "environment")}
                for journey in ("lp", "curator"):
                    checkpoint = json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_snapshot"]))
                    result[journey] = json.loads(run(["bun", f"web/scripts/rehearse-{journey}.ts", rpc_url, str(args.output.resolve())]))
                    check(json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_revert", checkpoint])), "restore fresh setup after journey")
                args.output.with_suffix(".workspace.json").write_text(json.dumps(result, indent=2) + "\n")
                print("Confirmed connected LP and curator journeys on local Anvil.")
            if args.agents_check:
                if check_rfq:
                    checkpoint = json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_snapshot"]))
                print(run(["bun", "agents/scripts/rehearse.ts", rpc_url, str(args.output.resolve())]))
                if check_rfq:
                    check(json.loads(run([cast, "rpc", "--rpc-url", rpc_url, "evm_revert", checkpoint])), "reset local scenario")
            if check_rfq:
                print(run(["bun", "agents/scripts/rehearse-rfq.ts", rpc_url, str(args.output.resolve()), *(["--with-exit"] if args.index_check else [])]))
            if args.lifecycle_check:
                print(run([binaries["bun"], "agents/scripts/rehearse-rfq.ts", rpc_url, str(args.output.resolve()), "--lifecycle"]))
                check(source_files(True) == lifecycle["sources"], "source inputs changed during lifecycle")
                check(lifecycle_provenance(binaries) == lifecycle["provenance"], "toolchain changed during lifecycle")
            if args.index_check:
                print(run(["bun", "agents/scripts/rehearse-index.ts", rpc_url, str(args.output.resolve())]))
            if args.keep_alive:
                print(f"Workspace RPC {rpc_url} (chain 31337), manifest {args.output.resolve()}. Stop with Ctrl-C.", flush=True)
                try:
                    process.wait()
                except KeyboardInterrupt:
                    pass
        finally:
            process.terminate()
            process.wait(timeout=10)


if __name__ == "__main__":
    main()
