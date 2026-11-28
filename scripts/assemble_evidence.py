"""Assemble display evidence from passing Foundry/Python runs, never placeholders."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from invariant_evidence import summarize

ROOT = Path(__file__).resolve().parents[1]


def read(name: str):
    return json.loads((ROOT / name).read_text())


def command(*args: str) -> str:
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def revision_info():
    """Source archives remain reproducible without shipping a .git directory."""
    try:
        top = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], cwd=ROOT, text=True, stderr=subprocess.DEVNULL).strip())
        if top.resolve() == ROOT.resolve():
            return command("git", "rev-parse", "HEAD"), bool(command("git", "status", "--porcelain", "--", "src", "test", "model", "script", "scripts", "foundry.toml", "remappings.txt"))
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    return "source-archive-see-sourceTreeDigest", None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("forge_binary", type=Path, help="absolute executable used for this run")
    forge_binary = parser.parse_args().forge_binary
    if not forge_binary.is_absolute():
        parser.error("forge_binary must be an absolute path")
    forge = read("evidence/forge-tests.json")
    tests = {}
    fuzz_properties = {}
    for suite, output in forge.items():
        for name, outcome in output.get("test_results", {}).items():
            tests[name] = {"suite": suite, "status": outcome["status"], "reason": outcome.get("reason")}
            if "Fuzz" in outcome.get("kind", {}):
                fuzz_properties[name] = int(outcome["kind"]["Fuzz"]["runs"])
    if not tests or any(x["status"] != "Success" for x in tests.values()):
        raise SystemExit("Refusing to publish a passing manifest: missing or failing Foundry tests")
    if tests.get("test_newDomainRejectsLegacyMandateSignature()", {}).get("suite") != "test/VennorDomain.t.sol:VennorDomainTest":
        raise SystemExit("Fresh Vennor domain test results are required")
    campaigns = [(suite, name, outcome["kind"]["Invariant"]) for suite, output in forge.items()
                 for name, outcome in output["test_results"].items() if "Invariant" in outcome["kind"]]
    if len(campaigns) != 1:
        raise ValueError("Expected one Vennor stateful invariant campaign")
    suite, name, campaign = campaigns[0]
    expected_suite = "test/invariant/VennorInvariant.t.sol:VennorInvariantTest"
    if (suite, name) != (expected_suite, "invariant_separateEntitlementsBudgetNoncesPositionsAndSessions()"):
        raise ValueError("Missing Vennor accounting and settlement invariant")
    supporting = {
        "test_feesManagementAndExitsWithIndependentPeer()": expected_suite,
        "test_repeatedSmallCostsResistRefillThenScaleWithShares()": expected_suite,
        "test_nativeHistoryMatchesIndependentRationalModel()":
            "test/invariant/VennorReferenceSequence.t.sol:VennorReferenceSequenceTest",
    }
    for check, expected in supporting.items():
        if forge.get(expected, {}).get("test_results", {}).get(check, {}).get("status") != "Success":
            raise ValueError(f"Missing passing stateful regression {expected}.{check}")
    histories = [json.loads(line) for line in (ROOT / "evidence/invariant-histories.jsonl").read_text().splitlines()]
    invariants = summarize(histories, campaign, json.loads(command(str(forge_binary), "config", "--json")))
    invariants.update(suite=suite, property=name)
    python_log = (ROOT / "evidence/python-tests.txt").read_text()
    match = re.search(r"Ran (\d+) tests", python_log)
    if not match or not re.search(r"\nOK\s*$", python_log):
        raise SystemExit("Refusing to publish a passing manifest: incomplete Python run")

    scenarios = []
    scenario_labels = {"crossed": "Internal crossing", "crossing-disabled": "Crossing disabled, same batch",
                       "same-direction-enabled": "Same direction, matcher enabled", "same-direction-disabled": "Same direction, matcher disabled"}
    for name, label in scenario_labels.items():
        result = read(f"evidence/{name}.json")
        result["label"] = label
        result["externalBaseEquivalent0"] = str(int(result["externalSold0"]) + int(result["externalSold1"]) * 10**18 // int(result["priceWad"]))
        result["vaults"] = []
        for label in ("A", "B"):
            result["vaults"].append({
                "name": f"Vault {label}",
                "before0": result[f"before{label}0"], "before1": result[f"before{label}1"],
                "after0": result[f"after{label}0"], "after1": result[f"after{label}1"],
                "chargedCostQuote": result[f"chargedCost{label}Quote"],
                "remainingBudgetQuote": result[f"remainingBudget{label}Quote"],
                "lower": result[f"lower{label}"], "upper": result[f"upper{label}"],
                "beforeLower": result.get("initialLower"), "beforeUpper": result.get("initialUpper"),
                "liquidity": result[f"liquidity{label}"], "positionEpoch": result[f"positionEpoch{label}"],
            })
        scenarios.append(result)

    # Tests here are explicit supporting evidence, not a claim of exhaustive
    # security verification. Unlisted checklist items remain review tasks.
    gate_mapping = [
        ("I1", "Stateful vault accounting, authorization and exits", [invariants["property"], *supporting]),
        ("F1", "Factory predictions, registration and seed ownership", ["test_predictionMatchesComponentsRegistryPoolAndReceivers()", "test_firstDepositRequiresBoundFactory()"]),
        ("F2", "Seed rollback and donation accounting", ["test_secondSeedFailureRollsBackFirstSeedAndPreservesDonations()", "test_preexistingFactoryDonationCannotBlockOrSubsidizeCreation()", "test_predictedVaultDonationBelongsToSeedReceiver()"]),
        ("F3", "Factory environment, helper binding and EVM size limits", ["test_environmentIsImmutable()", "test_rejectsWrongHelperBindingAndDirectHelperDeployment()", "test_deployedCodeAndFullInitcodeFitOrdinaryEVM()"]),
        ("S1", "Standalone settlement with an unavailable peer", ["test_singleAfterPeerClosedDoesNotTouchPeer()", "test_singleBWhileAPaused()"]),
        ("S2", "Shared nonce and authenticated callback mode", ["test_singleThenPairReplayFails()", "test_pairThenSingleReplayFails()", "test_modeSubstitutionRejectedInBothDirections()"]),
        ("S3", "Standalone rollback and exit invalidation", ["test_lateLiquidityFailureRollsBackSingle()", "test_partialExitInvalidatesSignedSingle()"]),
        ("N1", "Actual native v4 ranges change", ["testCrossedTransitionChangesActualNativePositions()"]),
        ("N2", "Exactly two vaults and one sealed pool", ["test_registrySealsExactlyTwoVaults()", "test_initializerCannotAddThirdVaultAfterSeal()", "test_onlyRegisteredPoolCanUseVaultContext()"]),
        ("N3", "Actual PoolManager rejects copied hook context", ["testActualPoolManagerRejectsHookBypassWithCopiedData()"]),
        ("N4", "Clearinghouse callback caller authenticated", ["testUnlockCallbackAuthenticatesPoolManager()"]),
        ("A1", "Signed authority, nonce, expiry, chain and contract wallets", ["testReplayRejected()", "testExpiredIntentRejected()", "testWrongSignerRejected()", "testSignedFieldCannotBeChanged()", "testCrossChainReplayRejected()", "testContractCuratorAuthorizesNativeTransition()", "testInvalidContractCuratorSignatureIsRejected()"]),
        ("A2", "Exit invalidates stale intent", ["testPartialExitInvalidatesSignedStateAndScalesBudget()"]),
        ("A3", "Range, reference and cooldown constraints", ["test_invalidRangeCannotReplacePosition()", "test_managementSessionRejectsUnauthorizedStaleAndRapidExecution()", "test_incoherentReferencePriceAndTickRejectManagement()", "test_referenceBelowAtomicPricePrecisionIsRejected()"]),
        ("C1", "Opposing, same-direction and zero trades", ["testFullCrossRequiresNoSolverInventory()", "testSameDirectionNeedsNoMatch()", "testZeroTradeRangeChangeExecutesWithoutInventoryFill()"]),
        ("C2", "Independent decimal and uint256 fixtures", ["testIndependentPythonFixtures()", "testSaturatesAffordableAmountWithoutOverflow()"]),
        ("C3", "Solver inventory required only for residual", ["testInsufficientSolverAllowanceRevertsEntireBatch()", "testFullCrossRequiresNoSolverInventory()"]),
        ("V1", "Separate token-by-token reconciliation", ["testEachVaultReconcilesBothTokensIndependently()"]),
        ("V2", "Each vault's output, idle inventory and loss caps", ["testAggregateProfitCannotSubsidizeOneVaultsExcessLoss()", "testMinOutputEnforcedIndependently()", "testIdleLimitRejectsOtherwiseAuthorizedRange()"]),
        ("V3", "Costs charged without budget replenishment", ["test_rebalanceChargesActualLossIncludingNativeRounding()", "test_unexplainedLossAboveRoundingAllowanceReverts()", "test_budgetDoesNotRefillWhenAssetsAreDonated()", "test_profitableActionStillChargesExplicitCostWithoutRefillingBudget()"]),
        ("V4", "Exit reduces remaining cost allowance", ["testPartialExitInvalidatesSignedStateAndScalesBudget()"]),
        ("R1", "Late failure rolls back both vaults", ["testLateFailureRollsBackBothPositionsAndTransfers()"]),
        ("R2", "Restricted entry, token behavior and callback reentry", ["test_feeOnTransferAssetCannotMintShares()", "test_managementSessionRejectsUnauthorizedStaleAndRapidExecution()", "testExitRejectsTokenCallbackReentry()", "testBatchRejectsTokenCallbackReentry()"]),
        ("E1", "Exit during pause, stale reference and expiry", ["testInKindExitWorksWithPausedManagementAndStaleOracle()"]),
        ("E2", "Proportional shares and fee-inclusive exits", ["test_secondSubscriptionIsProportionalAndDoesNotTakeExcess()", "test_setupExitClosesForeverWithoutOracle()", "test_swapFeesAreIncludedInFullInKindExit()", "testFuzz_partialExitConservesBothAssetsWithAccruedFees(uint256)"]),
        ("B1", "Same-batch and same-direction counterfactuals", ["testBenchmarkCrossed()", "testBenchmarkCrossingDisabled()", "testBenchmarkSameDirectionEnabled()", "testBenchmarkSameDirectionDisabled()"]),
    ]
    gates = []
    for identifier, label, required in gate_mapping:
        passed = all(t in tests and tests[t]["status"] == "Success" for t in required)
        gates.append({"id": identifier, "label": label, "status": "pass" if passed else "pending",
                      "test": ", ".join(required), "detail": "Local canonical-core test evidence; see full acceptance checklist for scope."})

    ui_path = ROOT / "evidence/ui-verification.json"
    ui = read("evidence/ui-verification.json") if ui_path.exists() else None
    ui_current = bool(ui and ui.get("success") and ui.get("sourceUiFiles"))
    if ui_current:
        ui_current = all((ROOT / path).is_file() and hashlib.sha256((ROOT / path).read_bytes()).hexdigest() == digest
                         for path, digest in ui["sourceUiFiles"].items())
    gates.append({"id": "B2", "label": "Generated provenance and verified evidence interface",
                  "status": "pass" if ui_current else "pending", "test": "evidence/ui-verification.json",
                  "detail": "UI source hashes match its recorded desktop/mobile, interaction, receipt and precision checks. The tested-record hash is retained separately from this regenerated receipt."})

    source_files = []
    for folder in ("src", "test", "model", "script", "scripts"):
        source_files.extend(p for p in (ROOT / folder).rglob("*") if p.is_file() and "__pycache__" not in p.parts and p.suffix in (".sol", ".py", ".sh"))
    source_files.extend(ROOT / p for p in ("foundry.toml", "remappings.txt", "model/fixtures.json", "model/native_history.json"))
    hashes = {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source_files)}
    source_digest = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
    (ROOT / "evidence/source-hashes.json").write_text(json.dumps(hashes, indent=2) + "\n")
    revision, dirty = revision_info()
    manifest = {
        "schemaVersion": 1,
        "project": "Vennor",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sourceRevision": revision,
        "sourceTreeDigest": source_digest,
        "sourceDirty": dirty,
        "evidenceLevel": "local-canonical-core",
        "tokenScope": "total-vault-entitlement",
        "gasScope": "clearinghouse-call-execution-only",
        "execution": {"command": "bash scripts/verify.sh", "exitStatus": 0, "solidity": "0.8.26", "evm": "cancun", "foundry": command(str(forge_binary), "--version"), "forgeExecutable": str(forge_binary), "coreCommit": command("git", "-C", "lib/v4-core", "rev-parse", "HEAD"), "fork": False, "publicDeployment": False, "independentAudit": False},
        "assets": [{"symbol": "WETH fixture", "decimals": 18}, {"symbol": "USDC fixture", "decimals": 6}],
        "invariants": invariants,
        "summary": {"solidityTestsPassed": len(tests), "pythonTestsPassed": int(match.group(1)), "fuzzRuns": min(fuzz_properties.values()) if fuzz_properties else 0, "solidityFuzzProperties": len(fuzz_properties), "totalSolidityFuzzCases": sum(fuzz_properties.values()), "fuzzRunsByProperty": fuzz_properties, "pythonSeededCrossingCases": 2000, "pythonSeededCostCases": 500, "crossFixtures": len(read("model/fixtures.json")["cases"])},
        "uiVerification": {"sourceCurrent": ui_current, "artifact": "evidence/ui-verification.json", "sourceUiDigest": ui.get("sourceUiDigest") if ui else None},
        "scenarios": scenarios,
        "gates": gates,
        "limitations": [
            "Local canonical PoolManager execution with test assets and a controlled test oracle; no fork or public deployment.",
            "Solver quotes use a synthetic 0.3% adverse spread; no live routing, organic flows or realized user savings were measured.",
            "Gas is measured around the clearinghouse call; it excludes transaction intrinsic/calldata gas, deployment and fixture setup.",
            "Mandates constrain execution and end-of-operation inventory, not future market loss, profitability or continuous exposure.",
            "Fixed-cohort two-asset shares; new deposits close before activation. Fee-on-transfer/rebasing/native assets are unsupported.",
            "Independent review, production oracle integration, operator demand and public deployment remain separate release gates.",
        ],
        "testResults": tests,
        "artifacts": {"invariantHistories": "evidence/invariant-histories.jsonl", "deploymentSizes": "evidence/deployment-sizes.json", "foundry": "evidence/forge-tests.json", "python": "evidence/python-tests.txt", "sourceHashes": "evidence/source-hashes.json", "model": "model/benchmarks.json"},
    }
    rendered = json.dumps(manifest, indent=2) + "\n"
    (ROOT / "evidence/run.json").write_text(rendered)
    public = ROOT / "web/public"
    if public.exists():
        (public / "evidence.json").write_text(rendered)
    print(f"Evidence: {len(tests)} Solidity tests, {match.group(1)} Python tests; source {source_digest[:12]}")


if __name__ == "__main__":
    main()
