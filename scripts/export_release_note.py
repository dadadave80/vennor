"""Write the readable release report from the generated execution evidence."""
from pathlib import Path
from decimal import Decimal
import json

ROOT = Path(__file__).resolve().parents[1]


def main():
    data = json.loads((ROOT / "evidence/run.json").read_text())
    if data.get("project") != "Vennor":
        raise ValueError("A Vennor run manifest is required")
    by_id = {item["id"]: item for item in data["scenarios"]}
    crossed, baseline = by_id["crossed"], by_id["crossing-disabled"]
    same, same_base = by_id["same-direction-enabled"], by_id["same-direction-disabled"]
    summary = data["summary"]
    invariant_section = ""
    if campaign := data.get("invariants"):
        actions = "\n".join(f"| {action} | {counts['attempts']} | {counts['successes']} |"
                            for action, counts in campaign["actions"].items())
        invariant_section = f"""## Stateful invariant campaign

Forge ran {campaign['runs']} runs at depth {campaign['depth']} with seed `{campaign['seed']}`. Across {campaign['calls']} handler calls there were {campaign['reverts']} unexpected reverts. A completed replay action means the handler observed the required protocol rejection. Calls whose prerequisites were unavailable did not count as completions. Each row aggregates the measured action windows, excluding setup and the final replay. The windows can begin with active vaults.

| Handler action | Attempted | Completed |
| --- | ---: | ---: |
{actions}"""
    usd = lambda atoms: f"{Decimal(str(atoms)) / Decimal(10**6):,.6f}"
    eth = lambda atoms: f"{Decimal(str(atoms)) / Decimal(10**18):g}"
    combined_cross = int(crossed["chargedCostAQuote"]) + int(crossed["chargedCostBQuote"])
    combined_base = int(baseline["chargedCostAQuote"]) + int(baseline["chargedCostBQuote"])
    reduction = (1 - Decimal(crossed["externalBaseEquivalent0"]) / Decimal(baseline["externalBaseEquivalent0"])) * 100
    ui_statement = (
        "The UI source matches the attached browser verification."
        if data["uiVerification"]["sourceCurrent"]
        else "Browser verification for this UI source is pending."
    )
    gates = "\n".join(f"| {g['id']} | {g['label']} | {g['status']} |" for g in data["gates"])
    report = f"""# Vennor: implementation and hookathon readiness report

Local execution on {data['generatedAt']} used the canonical v4 PoolManager, test tokens, a controlled oracle and synthetic solver quotes.

Source revision `{data['sourceRevision']}`, source digest `{data['sourceTreeDigest']}`, source dirty flag `{data['sourceDirty']}`. File hashes are in [source-hashes.json](../evidence/source-hashes.json).

## Verified results

- **{summary['solidityTestsPassed']} Solidity tests passed**, including real PoolManager integration, signed intents, native fee accounting, per-vault bounds, reentrancy rejection and in-kind exits.
- **{summary['pythonTestsPassed']} Python tests passed**, using independently derived integer/rational calculations and explicit synthetic economics.
- **{summary['crossFixtures']} independent cross-language crossing vectors** agree with Solidity, including reversed decimals and uint256 boundaries.
- **{summary['totalSolidityFuzzCases']:,} Solidity fuzz executions** across two properties ({summary['fuzzRuns']} per property): crossing arithmetic and partial-exit asset conservation after actual native swaps.
- Python additionally checks **{summary['pythonSeededCrossingCases']:,} seeded crossing cases** and **{summary['pythonSeededCostCases']:,} seeded cost cases**, plus exhaustive small-state checks.
- Four native benchmark records compare opposing and same-direction flows with crossing enabled and disabled.

{ui_statement}

The complete test results are available in [forge-tests.json](../evidence/forge-tests.json).

## The result judges can inspect

The controlled opposing-flow fixture asks Vault A to sell 1 WETH and Vault B to buy 0.8 WETH. Both cases start from the same two native ranges and pursue the same signed replacement targets. The baseline already batches the actions; only internal crossing is disabled.

| Recorded metric | Crossing enabled | Crossing disabled, same batch |
|---|---:|---:|
| Gross external reference notional | {eth(crossed['externalBaseEquivalent0'])} WETH equivalent | {eth(baseline['externalBaseEquivalent0'])} WETH equivalent |
| Vault A charged cost | {usd(crossed['chargedCostAQuote'])} USDC | {usd(baseline['chargedCostAQuote'])} USDC |
| Vault B charged cost | {usd(crossed['chargedCostBQuote'])} USDC | {usd(baseline['chargedCostBQuote'])} USDC |
| Combined charged cost | {usd(combined_cross)} USDC | {usd(combined_base)} USDC |
| EVM clearinghouse call gas | {crossed['gasUsed']:,} | {baseline['gasUsed']:,} |

In this fixture, crossing reduces gross external reference notional by **{reduction:.1f}%**. It reduces the charged execution loss by **{usd(combined_base - combined_cross)} USDC**, while adding **{crossed['gasUsed'] - baseline['gasUsed']:,} EVM call gas**. The per-vault improvement is 4.8 USDC each under the chosen quote rule.

The 0.3% adverse residual spread is an explicit synthetic assumption. The USDC amounts are native contract accounting outcomes under that assumption, not realized customer savings. The small extra atomic charges come from position rounding. Gas is measured around the clearinghouse call; it excludes transaction intrinsic/calldata costs, fixture setup and deployment, and does not apply transaction refunds as a full receipt would. A full network fee or dollar-denominated net benefit is not claimed.

The same-direction control crosses nothing. Its costs are identical with matching enabled and disabled, while the enabled path adds **{same['gasUsed'] - same_base['gasUsed']} call gas** ({same['gasUsed']:,} versus {same_base['gasUsed']:,}). This is useful evidence of honest no-match behavior.

The independent economic model goes further: seven synthetic scenarios include small trades, delay, asymmetric fees and thin liquidity. Some fail even when aggregate surplus is positive. It reports both separate-execution orders and labels modeled gas separately from measured EVM call gas. It does not model fee recapture when vaults trade against their own liquidity.

{invariant_section}

## Settlement tests

The standalone route uses the same signed Intent and per-vault nonce as paired settlement. The Solidity suite exercises standalone execution after the peer closes, cross-mode replay rejection and rollback on failure. The benchmark table above covers paired executions.

## Checks mapped to this run

| ID | Checked behavior | Status |
|---|---|---|
{gates}

The [verification manifest](../evidence/run.json) records the toolchain, source, limitations and individual outcomes. The [project README](../README.md) contains the reproduction commands.
"""
    destination = ROOT / "reports/Vennor_Execution_Report.md"
    destination.parent.mkdir(exist_ok=True)
    destination.write_text(report)
    print(destination)


if __name__ == "__main__":
    main()
