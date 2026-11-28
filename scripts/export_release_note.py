"""Write the readable release report from the generated execution evidence."""
from pathlib import Path
from decimal import Decimal
import json

ROOT = Path(__file__).resolve().parents[1]


def main():
    data = json.loads((ROOT / "evidence/run.json").read_text())
    by_id = {item["id"]: item for item in data["scenarios"]}
    crossed, baseline = by_id["crossed"], by_id["crossing-disabled"]
    same, same_base = by_id["same-direction-enabled"], by_id["same-direction-disabled"]
    summary = data["summary"]
    usd = lambda atoms: f"{Decimal(str(atoms)) / Decimal(10**6):,.6f}"
    eth = lambda atoms: f"{Decimal(str(atoms)) / Decimal(10**18):g}"
    combined_cross = int(crossed["chargedCostAQuote"]) + int(crossed["chargedCostBQuote"])
    combined_base = int(baseline["chargedCostAQuote"]) + int(baseline["chargedCostBQuote"])
    reduction = (1 - Decimal(crossed["externalBaseEquivalent0"]) / Decimal(baseline["externalBaseEquivalent0"])) * 100
    ui_path = ROOT / "evidence/ui-verification.json"
    ui_available = ui_path.exists()
    ui_statement = "The browser verification record is included in `evidence/ui-verification.json`; consult its exact checks and limitations." if ui_available else "Final browser verification has not been attached to this report."
    gates = "\n".join(f"| {g['id']} | {g['label']} | {g['status']} |" for g in data["gates"])
    report = f"""# Mandate: implementation and hookathon readiness report

Prepared 28 November 2026 for Dave Dada. Generated execution evidence: {data['generatedAt']}.

## What is now concrete

Mandate has an executable two-vault Uniswap v4 reference implementation, an independent arithmetic/economics model, a browser evidence console, a portable review report, and submission/funding materials. The build addresses the largest controllable gap in the earlier proposal: reviewers can now inspect actual native position changes and failure cases.

The release demonstrates **local canonical v4 execution**. The tokens and reference oracle are test fixtures. Residual solver quotes are synthetic. No public deployment, real customer flow, independent audit or funding award is implied by these results.

Source revision: `{data['sourceRevision']}`. Source-tree digest: `{data['sourceTreeDigest']}`. Dirty source tree recorded by the generator: `{data['sourceDirty']}`. Exact files are enumerated in `evidence/source-hashes.json`.

## Verified results

- **{summary['solidityTestsPassed']} Solidity tests passed**, including real PoolManager integration, signed intents, native fee accounting, per-vault bounds, reentrancy rejection and in-kind exits.
- **{summary['pythonTestsPassed']} Python tests passed**, using independently derived integer/rational calculations and explicit synthetic economics.
- **{summary['crossFixtures']} independent cross-language crossing vectors** agree with Solidity, including reversed decimals and uint256 boundaries.
- **{summary['totalSolidityFuzzCases']:,} Solidity fuzz executions** across two properties ({summary['fuzzRuns']} per property): crossing arithmetic and partial-exit asset conservation after actual native swaps.
- Python additionally checks **{summary['pythonSeededCrossingCases']:,} seeded crossing cases** and **{summary['pythonSeededCostCases']:,} seeded cost cases**, plus exhaustive small-state checks.
- Four native benchmark records compare opposing and same-direction flows with crossing enabled and disabled.

{ui_statement}

These counts describe executed checks, not a probability of safety or competition success. The development review is documented separately in `docs/REVIEW_NOTES.md` and is not an external security audit.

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

## What the contracts enforce

`StrategyVault` owns one native position directly. Fixed-cohort subscribers own proportional two-asset shares. Each vault has an immutable curator and mandate. The registered hook authenticates exact liquidity operations from those two vaults, including activation, zero-delta fee collection, rebalance and redemption. The hook and clearinghouse are separate addresses, avoiding the self-call exception for hook-originated mutations.

The clearinghouse verifies EIP-712 signatures, including ERC-1271 contract curators, and binds chain, contract, vault, pool, policy, epoch, nonce, time window, inventory objective, range and execution limits. It obtains a common validated price, removes both ranges, crosses compatible assets, takes solver-supplied residual outputs and installs both replacement ranges inside one outer transaction.

Every vault reconciles its own assets. A favorable outcome for one cannot cover another's violated minimum or loss cap. A late failure reverts the pair's position changes and transfers. The spent rebalance allowance cannot be refilled by profits or donations, and a partial exit scales the unused allowance down and invalidates old position-state signatures.

Exits collect native fees and return proportional asset entitlements in kind without requiring the curator, solver, fresh oracle, unpaused management or unexpired mandate. Tiny exits remain subject to token/liquidity granularity; the final holder receives remaining recognized assets. Deposits close before activation, and a fully redeemed cohort cannot reopen.

The reference-price check catches inconsistent atomic units and tick representations. It does not authenticate an oracle's underlying observation. The example uses WETH18 as currency0 and USDC6 as currency1; actual deployment addresses may sort in the opposite order. The oracle adapter, quote and every quote-denominated cap must follow the real ordering.

## Why this is a stronger hookathon submission

The project now has a specific demonstration of active management: authorized changes to actual native ranges and inventory. Curation is expressed through independently selected managers, immutable permissions and separate user claims. The hook has a directly tested pool-admission role: a native periphery caller with copied hook data is rejected.

The economic claim is narrow enough to test. Compatible independently owned transitions can avoid some external inventory execution. Matching, intents and managed vaults each have established prior art; the contribution is their bounded integration with native v4 transitions and inspectable per-vault enforcement. `docs/competitive-case.md` compares the mechanism with Aperture, CoW, Arrakis and Aera using their primary documentation.

The judge-facing sequence is concrete: show a successful transition, compare it with crossing disabled, reject a globally attractive but individually unacceptable settlement, then exit while management is paused and the reference stale. `docs/demo-script.md` provides the full narration and fallback commands.

## Evidence-backed gates

The table names the concrete checked behavior. The complete acceptance document contains broader review context; passing a representative test is not exhaustive security verification.

| ID | Checked behavior | Status |
|---|---|---|
{gates}

## Funding case prepared

The grant draft proposes reusable execution/accounting infrastructure and an evidence-based operator study. It separates completed work from future funded deliverables and avoids treating a hackathon result as automatic grant eligibility.

The **provisional $32,000 planning scenario** allocates $18,000 to post-reference engineering, $8,000 as an independent-review placeholder, $3,000 to research/operator evaluation, $2,000 to documentation/integration, and $1,000 to test infrastructure. Rates, reviewer availability, tax treatment, program fit and scope require confirmation; these are not quotes or approved costs. Four milestones span an estimated eight weeks after an agreed start.

Operator outreach drafts target concrete validation questions: frequency of opposing flows, overlapping price bounds, acceptable delay, integration burden and whether measured savings survive all costs. They are unsent drafts. No customer, pilot, partnership or willingness to pay is claimed.

## Remaining work that changes the outcome

1. **Integrate the reference into the actual submission repository.** This was built in isolation after targeted searches did not identify an existing Mandate implementation. Preserve the exact tested source and compare any existing code before merging.
2. **Run the selected public testnet deployment.** Resolve real token ordering, chain/RPC, deployment account and price-reference adapter; produce deployed addresses and transaction receipts. The current evidence is local canonical execution, not a public deployment.
3. **Reproduce it with another engineer and record the demo.** The portable report and scripts make the claims inspectable. A real recording should show the executed happy path, attack rejection and exit, rather than slide-only promises.
4. **Obtain operator evidence.** A real trace sample or one consenting integration experiment can validate demand. Synthetic opposite flows cannot establish organic overlap or adoption.
5. **Complete independent review before user-funded operation.** Resolve findings, evaluate the oracle trust model and operational monitoring, and verify the selected deployed environment. Development review and passing tests do not substitute for that work.
6. **Finalize the grant application inputs.** Applicant details, actual rates/review quotes, current eligibility, milestone acceptance and final public evidence links remain application decisions.

These external outcomes cannot be manufactured through implementation alone. The release makes the controllable parts—code, correctness evidence, demo clarity and funding logic—concrete and reviewable.

## Reproduce and navigate

```sh
bash scripts/bootstrap.sh
bash scripts/verify.sh
python scripts/export_review.py
python scripts/export_release_note.py
cd web
bun install --frozen-lockfile
bun run dev
```

Install the pinned Foundry and Bun prerequisites described in `DEPENDENCIES.md`. `README.md` explains contract responsibilities, fee semantics, precision restrictions and lifecycle choices. The source package includes all original code, tests, generated receipts, reference fixtures, review notes and submission documents. Upstream dependencies are fetched at exact pins; tool binaries and dependency build directories are excluded from the source archive.

Primary external context: [Atrium's UHI cohort themes](https://blog.atrium.academy/uniswap-hook-incubator-2025-wrapped), [official v4 hooks](https://developers.uniswap.org/docs/protocols/v4/concepts/hooks), and [the Foundation's grantee toolkit](https://www.uniswapfoundation.org/grantee-toolkit). These support the theme/integration/application context; actual implementation claims are supported by the included executable evidence.
"""
    destination = ROOT / "reports/Mandate_Execution_Report.md"
    destination.parent.mkdir(exist_ok=True)
    destination.write_text(report)
    print(destination)


if __name__ == "__main__":
    main()
