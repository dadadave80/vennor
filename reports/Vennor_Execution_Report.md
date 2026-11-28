# Vennor: implementation and hookathon readiness report

Local execution on 2026-11-28T13:40:40.877105+00:00 used the canonical v4 PoolManager, test tokens, a controlled oracle and synthetic solver quotes.

Source revision `5c17c9e00b08fb175ae4bc55565af96563d0cc08`, source digest `888ab7819c81540efba4be51fb07cec7c2f65df23a6862c88f0f207c9f779f12`, source dirty flag `False`. File hashes are in [source-hashes.json](../evidence/source-hashes.json).

## Verified results

- **93 Solidity tests passed**, including real PoolManager integration, signed intents, native fee accounting, per-vault bounds, reentrancy rejection and in-kind exits.
- **44 Python tests passed**, using independently derived integer/rational calculations and explicit synthetic economics.
- **77 independent cross-language crossing vectors** agree with Solidity, including reversed decimals and uint256 boundaries.
- **1,024 Solidity fuzz executions** across two properties (512 per property): crossing arithmetic and partial-exit asset conservation after actual native swaps.
- Python additionally checks **2,000 seeded crossing cases** and **500 seeded cost cases**, plus exhaustive small-state checks.
- Four native benchmark records compare opposing and same-direction flows with crossing enabled and disabled.

Browser verification for this UI source is pending.

The complete test results are available in [forge-tests.json](../evidence/forge-tests.json).

## The result judges can inspect

The controlled opposing-flow fixture asks Vault A to sell 1 WETH and Vault B to buy 0.8 WETH. Both cases start from the same two native ranges and pursue the same signed replacement targets. The baseline already batches the actions; only internal crossing is disabled.

| Recorded metric | Crossing enabled | Crossing disabled, same batch |
|---|---:|---:|
| Gross external reference notional | 0.2 WETH equivalent | 1.8 WETH equivalent |
| Vault A charged cost | 1.200001 USDC | 6.000001 USDC |
| Vault B charged cost | 0.000001 USDC | 4.800001 USDC |
| Combined charged cost | 1.200002 USDC | 10.800002 USDC |
| EVM clearinghouse call gas | 1,721,621 | 1,716,173 |

In this fixture, crossing reduces gross external reference notional by **88.9%**. It reduces the charged execution loss by **9.600000 USDC**, while adding **5,448 EVM call gas**. The per-vault improvement is 4.8 USDC each under the chosen quote rule.

The 0.3% adverse residual spread is an explicit synthetic assumption. The USDC amounts are native contract accounting outcomes under that assumption, not realized customer savings. The small extra atomic charges come from position rounding. Gas is measured around the clearinghouse call; it excludes transaction intrinsic/calldata costs, fixture setup and deployment, and does not apply transaction refunds as a full receipt would. A full network fee or dollar-denominated net benefit is not claimed.

The same-direction control crosses nothing. Its costs are identical with matching enabled and disabled, while the enabled path adds **75 call gas** (1,661,598 versus 1,661,523). This is useful evidence of honest no-match behavior.

The independent economic model goes further: seven synthetic scenarios include small trades, delay, asymmetric fees and thin liquidity. Some fail even when aggregate surplus is positive. It reports both separate-execution orders and labels modeled gas separately from measured EVM call gas. It does not model fee recapture when vaults trade against their own liquidity.

## Settlement tests

The standalone route uses the same signed Intent and per-vault nonce as paired settlement. The Solidity suite exercises standalone execution after the peer closes, cross-mode replay rejection and rollback on failure. The benchmark table above covers paired executions.

## Checks mapped to this run

| ID | Checked behavior | Status |
|---|---|---|
| F1 | Factory predictions, registration and seed ownership | pass |
| F2 | Seed rollback and donation accounting | pass |
| F3 | Factory environment, helper binding and EVM size limits | pass |
| S1 | Standalone settlement with an unavailable peer | pass |
| S2 | Shared nonce and authenticated callback mode | pass |
| S3 | Standalone rollback and exit invalidation | pass |
| N1 | Actual native v4 ranges change | pass |
| N2 | Exactly two vaults and one sealed pool | pass |
| N3 | Actual PoolManager rejects copied hook context | pass |
| N4 | Clearinghouse callback caller authenticated | pass |
| A1 | Signed authority, nonce, expiry, chain and contract wallets | pass |
| A2 | Exit invalidates stale intent | pass |
| A3 | Range, reference and cooldown constraints | pass |
| C1 | Opposing, same-direction and zero trades | pass |
| C2 | Independent decimal and uint256 fixtures | pass |
| C3 | Solver inventory required only for residual | pass |
| V1 | Separate token-by-token reconciliation | pass |
| V2 | Each vault's output, idle inventory and loss caps | pass |
| V3 | Costs charged without budget replenishment | pass |
| V4 | Exit reduces remaining cost allowance | pass |
| R1 | Late failure rolls back both vaults | pass |
| R2 | Restricted entry, token behavior and callback reentry | pass |
| E1 | Exit during pause, stale reference and expiry | pass |
| E2 | Proportional shares and fee-inclusive exits | pass |
| B1 | Same-batch and same-direction counterfactuals | pass |
| B2 | Generated provenance and verified evidence interface | pending |

The [verification manifest](../evidence/run.json) records the toolchain, source, limitations and individual outcomes. The [project README](../README.md) contains the reproduction commands.
