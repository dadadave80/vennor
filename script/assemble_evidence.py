"""Build a v2 manifest solely from a bounded verification run's receipts and measurements."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from datetime import datetime
from pathlib import Path, PurePosixPath

if __package__:
    from .invariant_evidence import summarize
else:
    from invariant_evidence import summarize


BENCHMARK = "test/Benchmark.t.sol:BenchmarkTest::"
SCENARIOS = {
    "crossed": ("Internal crossing", "weth-usdc-1-vs-0.8-v1", True, BENCHMARK + "testBenchmarkCrossed()"),
    "crossing-disabled": (
        "Crossing disabled, same batch",
        "weth-usdc-1-vs-0.8-v1",
        False,
        BENCHMARK + "testBenchmarkCrossingDisabled()",
    ),
    "same-direction-enabled": (
        "Same direction, matcher enabled",
        "same-direction-1-plus-0.5-v1",
        True,
        BENCHMARK + "testBenchmarkSameDirectionEnabled()",
    ),
    "same-direction-disabled": (
        "Same direction, matcher disabled",
        "same-direction-1-plus-0.5-v1",
        False,
        BENCHMARK + "testBenchmarkSameDirectionDisabled()",
    ),
    "standalone": (
        "Independent execution",
        "standalone-weth-usdc-v1",
        False,
        "test/StandaloneBenchmark.t.sol:StandaloneBenchmarkTest::testBenchmarkStandalone()",
    ),
    "flow-then-settle": (
        "Flow, then settlement",
        "single",
        False,
        "test/FlowBenchmark.t.sol:FlowBenchmarkTest::testBenchmarkFlowThenSettle()",
    ),
}
FLOW = "flow-then-settle"
SINGLE = {"standalone", FLOW}
OPTIMIZER_RUNS = 1500
REQUIRED = {
    "forge-version": {"forge-version.txt"},
    "forge-config": {"forge-config.json"},
    "forge-test": {"forge-tests.json", "invariant-histories.jsonl", *(k + ".json" for k in SCENARIOS)},
    "forge-build": {"contract-sizes.txt"},
    "deployment-sizes": {"deployment-sizes.json"},
    "python-tests": {"python-tests.txt"},
    "integrity-tests": {"integrity-tests.txt"},
    **{
        k: {k + ".txt"}
        for k in (
            "sdk-check",
            "agents-check",
            "web-check",
            "sdk-types",
            "agents-types",
            "web-types",
            "web-build",
        )
    },
}
HEX = re.compile(r"[0-9a-f]{64}")
WORD = re.compile(r"0x[0-9a-fA-F]{64}")
ADDR = re.compile(r"0x[0-9a-fA-F]{40}")
RUN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}")
MAX = 2**256 - 1


def require(value, reason):
    if not value:
        raise ValueError(reason)


def unique(pairs):
    result = {}
    for k, v in pairs:
        require(k not in result, f"duplicate JSON key: {k}")
        result[k] = v
    return result


def read_json(path):
    return json.loads(Path(path).read_text(), object_pairs_hook=unique)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def file_at(root, name):
    p = PurePosixPath(name)
    require(
        p.parts and not p.is_absolute() and ".." not in p.parts and str(p) == name,
        "invalid relative artifact path",
    )
    file = root.joinpath(*p.parts)
    require(
        file.resolve().is_relative_to(root.resolve()) and file.is_file() and not file.is_symlink(),
        f"missing or escaping run artifact: {name}",
    )
    return file


def stamp(s):
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    require(dt.utcoffset() is not None and dt.utcoffset().total_seconds() == 0, "expected UTC timestamp")
    return dt


def source_pair(before, after, meta):
    require(before == after, "source or dependencies changed during verification")
    files = before["files"]
    require(
        isinstance(files, dict)
        and files
        and all(isinstance(h, str) and HEX.fullmatch(h) for h in files.values()),
        "invalid source hash list",
    )
    computed = hashlib.sha256(
        json.dumps(
            {"files": files, "dependencies": before["dependencies"]}, sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()
    require(
        computed == before["sourceTreeDigest"], "source digest does not match source files and dependencies"
    )
    require(
        before["sourceRevision"] == meta["sourceRevision"]
        and before["sourceDirty"] is meta["sourceDirty"]
        and type(before["sourceDirty"]) is bool,
        "source metadata disagrees",
    )
    return computed


def command_outputs(root, commands, expected=REQUIRED):
    rows, artifacts = {}, {}
    require(isinstance(commands, list), "missing commands")
    for row in commands:
        name = row["id"]
        require(isinstance(name, str) and name and name not in rows, "duplicate or unnamed command")
        require(type(row["exitCode"]) is int and row["exitCode"] == 0, f"command failed: {name}")
        require(
            isinstance(row["argv"], list)
            and row["argv"]
            and all(isinstance(s, str) and s for s in row["argv"])
            and isinstance(row["workingDirectory"], str)
            and row["workingDirectory"],
            f"missing command invocation: {name}",
        )
        require(stamp(row["startedAt"]) <= stamp(row["finishedAt"]), f"invalid command times: {name}")
        outputs = row["outputs"]
        require(
            isinstance(outputs, dict) and set(outputs) >= expected.get(name, set()),
            f"missing command outputs: {name}",
        )
        for path, claimed in outputs.items():
            require(
                path not in artifacts
                and path
                not in (
                    "run.json",
                    "metadata.json",
                    "commands.json",
                    "source-before.json",
                    "source-after.json",
                ),
                f"ambiguous command output: {path}",
            )
            require(sha(file_at(root, path)) == claimed, f"output digest mismatch: {path}")
            artifacts[path] = claimed
        rows[name] = row
    require(set(rows) >= set(expected), f"missing required commands: {sorted(set(expected) - set(rows))}")
    return artifacts


def check_invocations(commands, meta, tree, tool_dir):
    jobs = {row["id"]: row for row in commands}
    forge = meta["forgeExecutable"]
    forge_steps = {
        "forge-version": ["--version"],
        "forge-config": ["config", "--json"],
        "forge-test": ["test", "--offline", "--json"],
        "forge-build": ["build", "--offline", "--sizes"],
    }
    for row in commands:
        require(
            row.get("runId") == meta["runId"] and row.get("inputDigest") == tree,
            "command belongs to another run or source",
        )
    for name, args in forge_steps.items():
        require(jobs[name]["argv"] == [forge, *args], f"unexpected Foundry invocation: {name}")
    work = jobs["forge-config"]["workingDirectory"]
    require(
        all(jobs[k]["workingDirectory"] == work for k in (*forge_steps, "deployment-sizes")),
        "inconsistent Forge workspace",
    )
    for name, path in (("python-tests", "model/tests"), ("integrity-tests", f"{tool_dir}/tests")):
        require(
            jobs[name]["argv"][1:] == ["-m", "unittest", "discover", "-s", path, "-v"],
            f"unexpected suite: {name}",
        )
    require(jobs["deployment-sizes"]["argv"][1:] == [f"{tool_dir}/deployment_sizes.py"], "unexpected size check")
    for pkg in ("sdk", "agents", "web"):
        for suffix, cmd in (("types", "typecheck"), ("check", "test")):
            row = jobs[pkg + "-" + suffix]
            require(
                row["argv"][1:] == ["run", cmd] and Path(row["workingDirectory"]).name == pkg,
                "unexpected package check",
            )
    require(
        jobs["web-build"]["argv"][1:] == ["run", "build"]
        and Path(jobs["web-build"]["workingDirectory"]).name == "web",
        "unexpected web build",
    )


def reference_model_gate(source_files, commands):
    study = next((row for row in commands if row["id"] == "study-check"), None)
    if "model/study.py" in source_files:
        # Published study runs must still reproduce their original gate from a verified receipt.
        require(
            study and study["argv"][1:] == ["-m", "model.study", "--check"] and "study-check.txt" in study["outputs"],
            "missing or unexpected archived study check",
        )
        return {
            "label": "Study reproduction and run integrity",
            "test": "study-check, integrity-tests",
            "detail": "Frozen study reproduction and evidence-integrity regressions completed.",
        }
    require(study is None, "study command has no corresponding source")
    return {
        "label": "Reference model and run integrity",
        "test": "python-tests, integrity-tests",
        "detail": "Python reference-model and evidence-integrity tests passed.",
    }


def qualified_tests(forge):
    tests, fuzz = {}, {}
    for suite, output in forge.items():
        require(
            isinstance(suite, str) and re.fullmatch(r"[^:]+\.sol:[A-Za-z_$][\w$]*", suite),
            "invalid test suite",
        )
        require(isinstance(output.get("test_results"), dict), "missing suite results")
        for name, outcome in output["test_results"].items():
            key = suite + "::" + name
            require(
                key not in tests and "::" not in name and "(" in name, "duplicate or invalid qualified test"
            )
            require(outcome["status"] == "Success", f"failing or skipped test: {key}")
            tests[key] = {"suite": suite, "test": name, "status": "Success", "reason": outcome.get("reason")}
            if "Fuzz" in outcome["kind"]:
                count = outcome["kind"]["Fuzz"]["runs"]
                require(type(count) is int and count > 0, "invalid fuzz run count")
                fuzz[key] = count
    require(tests, "empty Foundry test run")
    return tests, fuzz


def u(r, key):
    v = r[key]
    require(
        isinstance(v, str) and len(v) <= 78 and re.fullmatch(r"(0|[1-9][0-9]*)", v) and int(v) <= MAX,
        f"invalid atom count: {key}",
    )
    return int(v)


def scenario(name, r, run_id, tests):
    label, group, enabled, producer = SCENARIOS[name]
    require(r.get("runId") == run_id and r.get("id") == name, f"scenario run identity mismatch: {name}")
    single = name in SINGLE
    flow = name == FLOW
    mode = "single" if single else "paired"
    legs = "A" if single else "AB"
    require(
        r.get("producer") == producer and producer in tests and r.get("executionMode") == mode,
        "missing or wrong benchmark producer",
    )
    require(
        r.get("comparisonGroup") == group
        and r.get("crossingEnabled") is enabled
        and r.get("success") is True,
        f"controlled group or mode mismatch: {name}",
    )
    for k in ("batchId", "openingStateDigest", "poolId"):
        require(WORD.fullmatch(r[k]) and int(r[k], 16) > 0, f"invalid {k}")
    objectives = r["objectiveDigests"]
    require(
        isinstance(objectives, list)
        and len(objectives) == len(legs)
        and len(set(objectives)) == len(legs)
        and all(WORD.fullmatch(v) and int(v, 16) > 0 for v in objectives),
        "missing signed objective digest",
    )
    for k in ("token0", "token1", "vaultA", "vaultB", "poolManager", "hook", "clearinghouse", "solver"):
        require(ADDR.fullmatch(r[k]) and int(r[k], 16) > 0, f"invalid fixture address: {k}")
    require(
        r["vaultA"].lower() != r["vaultB"].lower() and int(r["token0"], 16) < int(r["token1"], 16),
        "invalid deployment ordering",
    )
    require(
        r.get("transfersReconciled") is True
        and r.get("ledgerReconciled") is True
        and type(r.get("settlementLogCount")) is int
        and r["settlementLogCount"] == len(legs) + 1 + (2 if flow else 0),
        "missing settlement reconciliation",
    )
    flow_keys = ("flowSellA", "flowBuyA", "flowLossAQuote", "flowId", "flowIntentDigest", "flowLogsAbi", "flowLogDigest")
    if flow:
        for k in ("flowId", "flowIntentDigest", "flowLogDigest"):
            require(isinstance(r.get(k), str) and WORD.fullmatch(r[k]) and int(r[k], 16) > 0, f"invalid {k}")
        require(r["flowId"] == r["flowIntentDigest"], "flow id is not the signed FlowIntent digest")
        require(isinstance(r.get("flowLogsAbi"), str) and r["flowLogsAbi"].startswith("0x"), "missing flow fill logs")
        flow_sell, flow_buy = u(r, "flowSellA"), u(r, "flowBuyA")
        require(flow_sell > 0 and flow_buy > 0, "flow scenario without a fill")
    else:
        require(not any(k in r for k in flow_keys), f"flow fields outside the flow scenario: {name}")
        flow_sell = flow_buy = 0
    require(
        r["gasScope"] == "clearinghouse-call-execution-only"
        and type(r["gasUsed"]) is int
        and r["gasUsed"] > 0,
        "invalid call gas",
    )
    require(
        u(r, "chainId") > 0 and u(r, "blockTimestamp") > 0 and WORD.fullmatch(r["logDigest"]),
        "missing local chain or log identity",
    )
    price = u(r, "priceWad")
    require(price > 0, "zero reference price")
    matched = [u(r, "matched0"), u(r, "matched1")]
    external = [0, 0]
    bought = [0, 0]
    fees = 0
    vaults = []
    gross = [0, 0]
    for leg in legs:
        direction = r["sellToken0" + leg]
        require(type(direction) is bool, "missing sale direction")
        sell = 0 if direction else 1
        sold = u(r, "sold" + leg)
        ms = u(r, "matchedSell" + leg)
        mb = u(r, "matchedBuy" + leg)
        rs = u(r, "residualSell" + leg)
        rb = u(r, "residualBuy" + leg)
        require(sold == ms + rs and (rs == 0) == (rb == 0), "residual leg does not reconcile")
        require(
            ms == matched[sell] and mb == matched[1 - sell] and (enabled or ms == mb == 0),
            "matched leg does not reconcile",
        )
        fee = u(r, "explicitFee" + leg + "Quote")
        fees += fee
        external[sell] += rs
        bought[1 - sell] += rb
        # The requested size is what the settlement sold plus what the resting order sold before it.
        gross[sell] += sold + flow_sell
        before = [u(r, "before" + leg + str(i)) for i in (0, 1)]
        after = [u(r, "after" + leg + str(i)) for i in (0, 1)]
        available = before.copy()
        available[sell] -= sold
        available[1 - sell] += mb + rb
        available[1] -= fee
        require(
            all(0 <= v - a <= 1 for v, a in zip(available, after)),
            "vault entitlement differs from measured transfers",
        )
        charged = u(r, "chargedCost" + leg + "Quote")

        def stage_cost(sold, bought):
            sold_value = (sold * price + 10**18 - 1) // 10**18 if direction else sold
            bought_value = bought if direction else bought * price // 10**18
            return max(0, sold_value - bought_value)

        before_value = before[0] * price // 10**18 + before[1]
        after_value = after[0] * price // 10**18 + after[1]
        # Flow fills are marked at the flow's own opening price by the vault; their loss is added after the max.
        flow_loss = u(r, "flowLossAQuote") if flow else 0
        require(
            charged == max(before_value - after_value, stage_cost(ms, mb) + stage_cost(rs, rb) + fee) + flow_loss,
            "per-vault charged cost does not reconcile",
        )
        require(
            u(r, "beforeBudget" + leg + "Quote") - u(r, "remainingBudget" + leg + "Quote") == charged
            and u(r, "liquidity" + leg) > 0,
            "per-vault budget or native liquidity mismatch",
        )
        u(r, "remainingBudget" + leg + "Quote")
        for k in ("initialLower", "initialUpper", "lower" + leg, "upper" + leg):
            require(type(r[k]) is int and -887272 <= r[k] <= 887272, "invalid native tick")
        require(
            r["initialLower"] < r["initialUpper"] and r["lower" + leg] < r["upper" + leg],
            "invalid native position",
        )
        epoch = r["positionEpoch" + leg]
        require(
            type(epoch) is int and epoch > 0 or isinstance(epoch, str) and u(r, "positionEpoch" + leg) > 0,
            "invalid position epoch",
        )
        vaults.append(
            {
                "name": "Vault " + leg,
                "address": r["vault" + leg],
                "before0": str(before[0]),
                "before1": str(before[1]),
                "after0": str(after[0]),
                "after1": str(after[1]),
                "chargedCostQuote": str(charged),
                "remainingBudgetQuote": r["remainingBudget" + leg + "Quote"],
                "beforeLower": r["initialLower"],
                "beforeUpper": r["initialUpper"],
                "lower": r["lower" + leg],
                "upper": r["upper" + leg],
                "liquidity": r["liquidity" + leg],
                "positionEpoch": epoch,
            }
        )
    require(
        external == [u(r, "externalSold0"), u(r, "externalSold1")], "external inventory disagrees with legs"
    )
    for i in (0, 1):
        change = external[i] - bought[i] + (fees if i == 1 else 0)
        require(
            u(r, "solverAfter" + str(i)) - u(r, "solverBefore" + str(i)) == change,
            "solver inventory does not reconcile",
        )
    require(
        gross[0] + gross[1] * 10**18 // price == u(r, "grossRequestedBase0"),
        "gross requested amount mismatch",
    )
    return {
        **{k: v for k, v in r.items() if k not in ("recordedLogsAbi", "flowLogsAbi")},
        "rawArtifact": name + ".json",
        "label": label,
        "vaults": vaults,
        "externalBaseEquivalent0": str(external[0] + external[1] * 10**18 // price),
        "test": producer,
        "transactionHash": None,
        "blockHash": None,
    }


def bench_groups(
    scenarios, pairs=(("crossed", "crossing-disabled"), ("same-direction-enabled", "same-direction-disabled"))
):
    table = {r["id"]: r for r in scenarios}
    keys = (
        "comparisonGroup",
        "openingStateDigest",
        "objectiveDigests",
        "priceWad",
        "poolId",
        "token0",
        "token1",
        "vaultA",
        "vaultB",
        "solver",
        "clearinghouse",
        "hook",
        "poolManager",
        "grossRequestedBase0",
        "initialLower",
        "initialUpper",
        *(k + leg for leg in "AB" for k in ("sellToken0", "sold", "lower", "upper")),
        *("before" + leg + str(i) for leg in "AB" for i in (0, 1)),
    )
    for a, b in pairs:
        require(
            a in table
            and b in table
            and all(k in table[a] and k in table[b] and table[a][k] == table[b][k] for k in keys),
            f"incompatible controlled comparison: {a} / {b}",
        )


def flow_matches_standalone(scenarios):
    """The flow scenario starts from the standalone opening state with the same signed Intent."""
    table = {r["id"]: r for r in scenarios}
    if FLOW not in table:
        return
    keys = (
        "openingStateDigest", "objectiveDigests", "priceWad", "grossRequestedBase0", "poolId", "token0", "token1",
        "vaultA", "solver", "clearinghouse", "hook", "poolManager", "initialLower", "initialUpper",
        "sellToken0A", "lowerA", "upperA", "executionMode",
    )
    a, b = table[FLOW], table.get("standalone")
    require(
        b is not None and all(k in a and k in b and a[k] == b[k] for k in keys),
        "flow scenario does not share the standalone opening state and Intent",
    )


GATES = [
    (
        "I1",
        "Stateful vault accounting, authorization and exits",
        (
            "test/invariant/VennorInvariant.t.sol:VennorInvariantTest::invariant_separateEntitlementsBudgetNoncesPositionsAndSessions()",
            "test/invariant/VennorInvariant.t.sol:VennorInvariantTest::test_feesManagementAndExitsWithIndependentPeer()",
            "test/invariant/VennorInvariant.t.sol:VennorInvariantTest::test_repeatedSmallCostsResistRefillThenScaleWithShares()",
            "test/invariant/VennorReferenceSequence.t.sol:VennorReferenceSequenceTest::test_nativeHistoryMatchesIndependentRationalModel()",
        ),
    ),
    (
        "F1",
        "Factory predictions, registration and seed ownership",
        (
            "test/Factory.t.sol:FactoryTest::test_predictionMatchesComponentsRegistryPoolAndReceivers()",
            "test/Factory.t.sol:FactoryTest::test_firstDepositRequiresBoundFactory()",
        ),
    ),
    (
        "F2",
        "Seed rollback and donation accounting",
        (
            "test/Factory.t.sol:FactoryTest::test_secondSeedFailureRollsBackFirstSeedAndPreservesDonations()",
            "test/Factory.t.sol:FactoryTest::test_preexistingFactoryDonationCannotBlockOrSubsidizeCreation()",
            "test/Factory.t.sol:FactoryTest::test_predictedVaultDonationBelongsToSeedReceiver()",
        ),
    ),
    (
        "F3",
        "Factory environment, helper binding and EVM size limits",
        (
            "test/Factory.t.sol:FactoryTest::test_environmentIsImmutable()",
            "test/Factory.t.sol:FactoryTest::test_rejectsWrongHelperBindingAndDirectHelperDeployment()",
            "test/Factory.t.sol:FactoryTest::test_deployedCodeAndFullInitcodeFitOrdinaryEVM()",
        ),
    ),
    (
        "S1",
        "Standalone settlement with an unavailable peer",
        (
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_singleAfterPeerClosedDoesNotTouchPeer()",
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_singleBWhileAPaused()",
        ),
    ),
    (
        "S2",
        "Shared nonce and authenticated callback mode",
        (
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_singleThenPairReplayFails()",
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_pairThenSingleReplayFails()",
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_modeSubstitutionRejectedInBothDirections()",
        ),
    ),
    (
        "S3",
        "Standalone rollback and exit invalidation",
        (
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_lateLiquidityFailureRollsBackSingle()",
            "test/SingleSettlement.t.sol:SingleSettlementTest::test_partialExitInvalidatesSignedSingle()",
        ),
    ),
    (
        "N1",
        "Actual native v4 ranges change",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testCrossedTransitionChangesActualNativePositions()",
        ),
    ),
    (
        "N2",
        "Exactly two vaults and one sealed pool",
        (
            "test/VennorHook.t.sol:VennorHookTest::test_registrySealsExactlyTwoVaults()",
            "test/VennorHook.t.sol:VennorHookTest::test_initializerCannotAddThirdVaultAfterSeal()",
            "test/VennorHook.t.sol:VennorHookTest::test_onlyRegisteredPoolCanUseVaultContext()",
        ),
    ),
    (
        "N3",
        "Hook authenticates native callers and exact armed liquidity context",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testActualPoolManagerRejectsHookBypassWithCopiedData()",
            "test/VennorHook.t.sol:VennorHookTest::test_baseHookGuardsDisabledCallbacksAndRejectsManagerDispatch()",
            "test/VennorHook.t.sol:VennorHookTest::test_armedContextChecksBothTicksIndividually()",
            "test/VennorHook.t.sol:VennorHookTest::test_armedContextChecksSaltAndExactLiquidityDelta()",
            "test/VennorHook.t.sol:VennorHookTest::test_armedFlagSessionAndModeAreEachRequired()",
            "test/VennorHook.t.sol:VennorHookTest::test_exitCannotAddAndActivationCannotRemoveOrPoke()",
            "test/VennorHook.t.sol:VennorHookTest::test_callbackDirectionMatchesArmedDeltaIncludingZero()",
        ),
    ),
    (
        "N4",
        "Clearinghouse callback caller authenticated",
        ("test/PairClearinghouse.t.sol:PairClearinghouseTest::testUnlockCallbackAuthenticatesPoolManager()",),
    ),
    (
        "A1",
        "Signed authority, nonce, expiry, chain and contract wallets",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testReplayRejected()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testExpiredIntentRejected()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testWrongSignerRejected()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testSignedFieldCannotBeChanged()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testCrossChainReplayRejected()",
            "test/ContractCurator.t.sol:ContractCuratorTest::testContractCuratorAuthorizesNativeTransition()",
            "test/ContractCurator.t.sol:ContractCuratorTest::testInvalidContractCuratorSignatureIsRejected()",
        ),
    ),
    (
        "A2",
        "Exit invalidates stale intent",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testPartialExitInvalidatesSignedStateAndScalesBudget()",
        ),
    ),
    (
        "A3",
        "Range, reference and cooldown constraints",
        (
            "test/StrategyVault.t.sol:StrategyVaultTest::test_invalidRangeCannotReplacePosition()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_managementSessionRejectsUnauthorizedStaleAndRapidExecution()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_incoherentReferencePriceAndTickRejectManagement()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_referenceBelowAtomicPricePrecisionIsRejected()",
        ),
    ),
    (
        "C1",
        "Opposing, same-direction and zero trades",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testFullCrossRequiresNoSolverInventory()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testSameDirectionNeedsNoMatch()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testZeroTradeRangeChangeExecutesWithoutInventoryFill()",
        ),
    ),
    (
        "C2",
        "Independent decimal and uint256 fixtures",
        (
            "test/CrossingMath.t.sol:CrossingMathTest::testIndependentPythonFixtures()",
            "test/CrossingMath.t.sol:CrossingMathTest::testSaturatesAffordableAmountWithoutOverflow()",
        ),
    ),
    (
        "C3",
        "Solver inventory required only for residual",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testInsufficientSolverAllowanceRevertsEntireBatch()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testFullCrossRequiresNoSolverInventory()",
        ),
    ),
    (
        "V1",
        "Separate token-by-token reconciliation",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testEachVaultReconcilesBothTokensIndependently()",
        ),
    ),
    (
        "V2",
        "Each vault's output, idle inventory and loss caps",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testAggregateProfitCannotSubsidizeOneVaultsExcessLoss()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testMinOutputEnforcedIndependently()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testIdleLimitRejectsOtherwiseAuthorizedRange()",
        ),
    ),
    (
        "V3",
        "Costs charged without budget replenishment",
        (
            "test/StrategyVault.t.sol:StrategyVaultTest::test_rebalanceChargesActualLossIncludingNativeRounding()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_unexplainedLossAboveRoundingAllowanceReverts()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_budgetDoesNotRefillWhenAssetsAreDonated()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_profitableActionStillChargesExplicitCostWithoutRefillingBudget()",
        ),
    ),
    (
        "V4",
        "Exit reduces remaining cost allowance",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testPartialExitInvalidatesSignedStateAndScalesBudget()",
        ),
    ),
    (
        "R1",
        "Late failure rolls back both vaults",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testLateFailureRollsBackBothPositionsAndTransfers()",
            "test/NativeSettlement.t.sol:NativeSettlementTest::testLateCostFailureRollsBackFinishedPeerAndBothAllowances()",
        ),
    ),
    (
        "R2",
        "Restricted entry, token behavior and callback reentry",
        (
            "test/StrategyVault.t.sol:StrategyVaultTest::test_feeOnTransferAssetCannotMintShares()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_managementSessionRejectsUnauthorizedStaleAndRapidExecution()",
            "test/Reentrancy.t.sol:ReentrancyTest::testExitRejectsTokenCallbackReentry()",
            "test/Reentrancy.t.sol:ReentrancyTest::testBatchRejectsTokenCallbackReentry()",
            "test/UnichainFixtures.t.sol:UnichainFixturesTest::test_onlyTheMinterMintsAndMintsTheExactAmount()",
        ),
    ),
    (
        "E1",
        "Exit during pause, stale reference and expiry",
        (
            "test/NativeSettlement.t.sol:NativeSettlementTest::testInKindExitWorksWithPausedManagementAndStaleOracle()",
        ),
    ),
    (
        "E2",
        "Proportional shares and fee-inclusive exits",
        (
            "test/StrategyVault.t.sol:StrategyVaultTest::test_secondSubscriptionIsProportionalAndDoesNotTakeExcess()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_setupExitClosesForeverWithoutOracle()",
            "test/StrategyVault.t.sol:StrategyVaultTest::test_swapFeesAreIncludedInFullInKindExit()",
            "test/StrategyVault.t.sol:StrategyVaultTest::testFuzz_partialExitConservesBothAssetsWithAccruedFees(uint256)",
        ),
    ),
    (
        "B1",
        "Same-batch and same-direction counterfactuals",
        (
            "test/Benchmark.t.sol:BenchmarkTest::testBenchmarkCrossed()",
            "test/Benchmark.t.sol:BenchmarkTest::testBenchmarkCrossingDisabled()",
            "test/Benchmark.t.sol:BenchmarkTest::testBenchmarkSameDirectionEnabled()",
            "test/Benchmark.t.sol:BenchmarkTest::testBenchmarkSameDirectionDisabled()",
        ),
    ),
    (
        "L1",
        "Resting order fills, then one settlement of the remainder",
        (
            "test/Flow.t.sol:FlowTest::test_openEscrowsClaimsKeepsRangeAndEpochSpendsNonce()",
            "test/Flow.t.sol:FlowTest::test_exactInFillThenSolverResidualSettlesOnce()",
            "test/Flow.t.sol:FlowTest::test_exactOutFillBothDirections()",
            "test/Flow.t.sol:FlowTest::test_fillNeverWorseThanUntouchedSwap()",
            "test/Flow.t.sol:FlowTest::test_exitDuringOrderPaysProRataOnClaimsAndClosesFlow()",
            "test/FlowLifecycle.t.sol:FlowLifecycleTest::test_resumeNeedsTheIntentSignatureOverTheStoredDigest()",
            "test/FlowLifecycle.t.sol:FlowLifecycleTest::test_flowRemainderCrossedScalesTheQuoteOverTheUnmatchedLeg()",
            "test/FlowLifecycle.t.sol:FlowLifecycleTest::test_proRataMinimumRefusesAQuoteBelowTheSignedRate()",
            "test/FlowLifecycle.t.sol:FlowLifecycleTest::test_closeByCuratorAtOnce()",
            "test/FlowLifecycle.t.sol:FlowLifecycleSelfReferenceTest::test_firstFillCostsAsMuchAsALaterFill()",
        ),
    ),
    (
        "H1",
        "Hook trading gate, liquidity guard and fill ordering",
        (
            "test/FlowHook.t.sol:FlowGateTest::test_flagsMatchPermissionsAndAddress()",
            "test/FlowHook.t.sol:FlowGateTest::test_swapRevertsPoolNotOpenWithOneVaultActive()",
            "test/FlowHook.t.sol:FlowGateTest::test_tradingOpensLazilyWhenBothActive()",
            "test/FlowHook.t.sol:FlowGateTest::test_activateNeedsTheCuratorsLiveConsent()",
            "test/FlowHook.t.sol:FlowHookTest::test_swapEndingWithoutInRangeLiquidityReverts()",
            "test/FlowHook.t.sol:FlowHookTest::test_earlierPostedOrderFillsFirst()",
            "test/FlowHook.t.sol:FlowHookTest::test_failedFillLeavesTheSwapToThePool()",
            "test/FlowHook.t.sol:FlowHookTest::test_swapPathCallsOnlyThePoolManager()",
        ),
    ),
    (
        "T1",
        "Official scaffold hook and position manager fixtures",
        (
            "test/Counter.t.sol:CounterTest::testCounterHooks()",
            "test/Counter.t.sol:CounterTest::testLiquidityHooks()",
            *("test/utils/libraries/EasyPosm.t.sol:EasyPosmTest::test_" + operation + "()"
              for operation in ("mintLiquidity", "mintLiquidityNative", "increaseLiquidity",
                                "increaseLiquidityNative", "decreaseLiquidity", "burn")),
        ),
    ),
    (
        "D1",
        "Vennor typed signing domain",
        ("test/VennorDomain.t.sol:VennorDomainTest::test_newDomainRejectsLegacyMandateSignature()",),
    ),
]


def optimizer_settings(config):
    require(
        config.get("optimizer") is True
        and type(config.get("optimizer_runs")) is int
        and config["optimizer_runs"] == OPTIMIZER_RUNS,
        f"release evidence requires the optimizer at {OPTIMIZER_RUNS} runs",
    )


def python_count(path):
    text = path.read_text()
    final = re.search(r"^Ran ([1-9][0-9]*) tests? in [^\n]+\n\s*OK\s*\Z", text, re.M)
    require(final, f"incomplete Python suite: {path.name}")
    return int(final.group(1))


def bun_count(path):
    text = path.read_text()
    match = re.search(r"^\s*([1-9][0-9]*) pass\s*$", text, re.M)
    require(match and re.search(r"^\s*0 fail\s*$", text, re.M), f"incomplete Bun suite: {path.name}")
    return int(match.group(1))


def assemble(run_dir: Path):
    root = Path(run_dir).resolve()

    def load(name):
        return read_json(file_at(root, name))

    meta = load("metadata.json")
    run_id = meta["runId"]
    require(
        isinstance(run_id, str) and RUN.fullmatch(run_id) and run_id == root.name,
        "run directory must match run identity",
    )
    stamp(meta["generatedAt"])
    before, after = load("source-before.json"), load("source-after.json")
    tree = source_pair(before, after, meta)
    dependencies = before["dependencies"]
    require(
        dependencies["forgeSha256"] == meta["forgeSha256"] and HEX.fullmatch(meta["forgeSha256"]),
        "Foundry identity mismatch",
    )
    require(
        re.fullmatch(r"[0-9a-f]{40}", meta["sourceRevision"])
        and re.fullmatch(r"[0-9a-f]{40}", dependencies["coreCommit"]),
        "missing revision or v4 core identity",
    )
    commands = load("commands.json")
    artifacts = command_outputs(root, commands)
    # A published run must name the tools from its fingerprinted source layout.
    roots = [name for name in ("script", "scripts") if f"{name}/verify.sh" in before["files"]]
    require(len(roots) == 1, "missing or ambiguous verification entry point")
    tool_dir = roots[0]
    check_invocations(commands, meta, tree, tool_dir)
    for name in (
        "commands.json",
        "metadata.json",
        "source-before.json",
        "source-after.json",
        "inputs/fixtures.json",
    ):
        artifacts[name] = sha(file_at(root, name))
    require(
        before["files"].get("model/fixtures.json") == artifacts["inputs/fixtures.json"],
        "frozen model fixture mismatch",
    )
    forge, config = load("forge-tests.json"), load("forge-config.json")
    tests, fuzz = qualified_tests(forge)
    campaigns = [
        (s + "::" + n, v["kind"]["Invariant"])
        for s, output in forge.items()
        for n, v in output["test_results"].items()
        if "Invariant" in v["kind"]
    ]
    require(
        len(campaigns) == 1 and campaigns[0][0] == GATES[0][2][0], "missing or unexpected invariant campaign"
    )
    prop, campaign = campaigns[0]
    histories = [
        json.loads(line, object_pairs_hook=unique)
        for line in file_at(root, "invariant-histories.jsonl").read_text().splitlines()
    ]
    invariants = summarize(histories, campaign, config)
    suite, name = prop.split("::")
    invariants.update(suite=suite, property=name)
    require(
        fuzz and all(n == config["fuzz"]["runs"] for n in fuzz.values()),
        "missing or incomplete fuzz campaigns",
    )
    sizes = load("deployment-sizes.json")
    require(
        set(sizes)
        == {
            "VennorFactory",
            "ClearinghouseDeployer",
            "HookDeployer",
            "VaultDeployer",
            "PairClearinghouse",
            "VennorHook",
            "StrategyVault",
        },
        "incomplete deployment size inventory",
    )
    for name, item in sizes.items():
        require(
            type(item["runtimeBytes"]) is int
            and 0 < item["runtimeBytes"] <= 24576
            and type(item["initcodeBytes"]) is int
            and 0 < item["initcodeBytes"] <= 49152,
            f"contract size limit exceeded: {name}",
        )
    raw_scenarios = [load(k + ".json") for k in SCENARIOS]
    scenarios = [scenario(k, r, run_id, tests) for k, r in zip(SCENARIOS, raw_scenarios)]
    verifier = Path(__file__).resolve().parents[1] / "sdk/scripts/verify-benchmark-logs.ts"
    proc = subprocess.run(
        ["bun", str(verifier)], input=json.dumps(raw_scenarios), text=True, capture_output=True
    )
    require(proc.returncode == 0, "raw benchmark logs failed independent decoding: " + proc.stderr[:1000])
    bench_groups(scenarios)
    flow_matches_standalone(scenarios)
    gates = []
    for key, title, required in GATES:
        require(all(r in tests for r in required), f"missing exact gate test for {key}")
        gates.append(
            {
                "id": key,
                "label": title,
                "status": "pass",
                "test": ", ".join(required),
                "tests": list(required),
                "detail": "Passing suite-qualified local contract tests in this run.",
            }
        )
    gates.extend(
        [
            {
                "id": "B2",
                "label": "Evidence interface unit checks and production build",
                "status": "pass",
                "test": "web-check, web-types, web-build",
                "detail": "The web commands completed against the captured source tree.",
            },
            {
                "id": "B3",
                "label": "Standalone measurement and solver inventory reconciliation",
                "status": "pass",
                "test": SCENARIOS["standalone"][3],
                "detail": "Measured independent execution in the local canonical-core fixture.",
            },
            {
                "id": "B4",
                "status": "pass",
                **reference_model_gate(before["files"], commands),
            },
            {
                "id": "B5",
                "label": "Flow fill, then settlement of the remainder",
                "status": "pass",
                "test": SCENARIOS[FLOW][3],
                "detail": "Measured settlement after a public fill; flow amounts equal the summed OrderFilled logs.",
            },
        ]
    )
    version = file_at(root, "forge-version.txt").read_text().strip()
    compiler = dependencies["solcVersion"]
    if config["solc"] == "solar":
        abi = next((row for row in commands if row["id"] == "sdk-abi"), {})
        require(abi.get("argv", [])[1:] == [f"{tool_dir}/export_sdk_abi.py", "--check"] and
                "sdk-abi.txt" in abi.get("outputs", {}), "missing SDK ABI check")
        require("solar 0.3.1+commit.a849fe3d" in compiler and
                "Commit SHA: a849fe3d14dd46c133efeba197b4838f07c107b5" in compiler, "unexpected Solar build")
        solidity = "Solar 0.3.1 (Solidity 0.8.39)"
    else:
        require("0.8.26" in compiler, "unexpected solc build")
        solidity = "0.8.26"
    require(
        version and config["evm_version"] == "cancun",
        "unknown compiler or EVM environment",
    )
    optimizer_settings(config)
    summary = {
        "solidityTestsPassed": len(tests),
        "pythonTestsPassed": python_count(file_at(root, "python-tests.txt")),
        "runIntegrityTestsPassed": python_count(file_at(root, "integrity-tests.txt")),
        "fuzzRuns": min(fuzz.values()),
        "solidityFuzzProperties": len(fuzz),
        "totalSolidityFuzzCases": sum(fuzz.values()),
        "fuzzRunsByProperty": fuzz,
        "crossFixtures": len(load("inputs/fixtures.json")["cases"]),
        **{k + "TestsPassed": bun_count(file_at(root, k + "-check.txt")) for k in ("sdk", "agents", "web")},
    }
    return {
        "schemaVersion": 2,
        "project": "Vennor",
        "runId": run_id,
        "generatedAt": meta["generatedAt"],
        "sourceRevision": meta["sourceRevision"],
        "sourceDirty": meta["sourceDirty"],
        "sourceTreeDigest": tree,
        "sourcePreDigest": before["sourceTreeDigest"],
        "sourcePostDigest": after["sourceTreeDigest"],
        "sourceInputs": "source-before.json",
        "dependencies": dependencies,
        "environment": meta["environment"],
        "evidenceLevel": "local-canonical-core",
        "tokenScope": "total-vault-entitlement",
        "gasScope": "clearinghouse-call-execution-only",
        "execution": {
            "command": f"bash {tool_dir}/verify.sh",
            "exitStatus": 0,
            "solidity": solidity,
            "evm": "cancun",
            "foundry": version,
            "forgeExecutable": meta["forgeExecutable"],
            "forgeSha256": meta["forgeSha256"],
            "coreCommit": dependencies["coreCommit"],
            "fork": False,
            "publicDeployment": False,
            "independentAudit": False,
        },
        "assets": [{"symbol": "WETH fixture", "decimals": 18}, {"symbol": "USDC fixture", "decimals": 6}],
        "scenarios": scenarios,
        "testResults": tests,
        "invariants": invariants,
        "gates": gates,
        "summary": summary,
        "deploymentSizes": sizes,
        "commands": commands,
        "artifacts": artifacts,
        "limitations": [
            "Local canonical v4 core with controlled tokens and oracle.",
            "Solver spread is synthetic. Organic volume and realized operator savings remain unmeasured.",
            "Call gas excludes intrinsic transaction gas, calldata and deployment. Network fees and all-in gains remain unknown.",
            "Independent audit, production oracle review and public deployment are separate milestones.",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    run = parser.parse_args().run_dir
    manifest = assemble(run)
    rendered = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    path = run / "run.json"
    if path.exists():
        require(path.read_text() == rendered, "refusing to replace a different published run manifest")
    else:
        temp = run / "run.json.partial"
        with temp.open("x") as file:
            file.write(rendered)
        temp.replace(path)
    print(
        f"Verified {manifest['runId']}: {len(manifest['testResults'])} suite-qualified tests and {len(manifest['scenarios'])} measured executions."
    )


if __name__ == "__main__":
    main()
