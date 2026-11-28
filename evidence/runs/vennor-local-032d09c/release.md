# Vennor execution report

Verified run vennor-local-032d09c

Generated 2026-11-28T19:33:15.280+00:00.
Source revision `032d09cdaa108888612c8cfb6b23512a1081f422` and tree SHA-256 `06123b3eb149b5fe1f3a762d599a4c53d79cf2a6e00ad2080c9a27e706890f32`.
Manifest SHA-256 `1f00c8eb4c4abe459d363688202b191f12cdd588a840fa4437b0b7fbf2ac0856`.

Asset order is WETH fixture (18 decimals), then USDC fixture (6 decimals). The reference is token1 atoms per token0 atom scaled by 10¹⁸.

## Measured local scenarios

| Case | Vault | Matched token0 | External base equivalent | Vault charged cost (token1) | EVM call gas |
|---|---|---:|---:|---:|---:|
| Internal crossing | Vault A | 0.8 | 0.2 | 1.200001 | 1,721,839 |
| Internal crossing | Vault B | — | — | 0.000001 | — |
| Crossing disabled, same batch | Vault A | 0 | 1.8 | 6.000001 | 1,716,286 |
| Crossing disabled, same batch | Vault B | — | — | 4.800001 | — |
| Same direction, matcher enabled | Vault A | 0 | 1.5 | 6.000001 | 1,661,740 |
| Same direction, matcher enabled | Vault B | — | — | 3.000001 | — |
| Same direction, matcher disabled | Vault A | 0 | 1.5 | 6.000001 | 1,661,666 |
| Same direction, matcher disabled | Vault B | — | — | 3.000001 | — |
| Independent execution | Vault A | 0 | 1 | 6.000001 | 926,541 |

## Controlled comparisons

- Internal crossing reduced external reference notional by 3,200 USDC fixture. The call gas difference was +5,553.
- Same direction, matcher enabled reduced external reference notional by 0 USDC fixture. The call gas difference was +74.

## Verification

102 Solidity tests and 80 Python tests passed.

| Gate | Recorded result |
|---|---|
| I1 · Stateful vault accounting, authorization and exits | pass |
| F1 · Factory predictions, registration and seed ownership | pass |
| F2 · Seed rollback and donation accounting | pass |
| F3 · Factory environment, helper binding and EVM size limits | pass |
| S1 · Standalone settlement with an unavailable peer | pass |
| S2 · Shared nonce and authenticated callback mode | pass |
| S3 · Standalone rollback and exit invalidation | pass |
| N1 · Actual native v4 ranges change | pass |
| N2 · Exactly two vaults and one sealed pool | pass |
| N3 · Actual PoolManager rejects copied hook context | pass |
| N4 · Clearinghouse callback caller authenticated | pass |
| A1 · Signed authority, nonce, expiry, chain and contract wallets | pass |
| A2 · Exit invalidates stale intent | pass |
| A3 · Range, reference and cooldown constraints | pass |
| C1 · Opposing, same-direction and zero trades | pass |
| C2 · Independent decimal and uint256 fixtures | pass |
| C3 · Solver inventory required only for residual | pass |
| V1 · Separate token-by-token reconciliation | pass |
| V2 · Each vault's output, idle inventory and loss caps | pass |
| V3 · Costs charged without budget replenishment | pass |
| V4 · Exit reduces remaining cost allowance | pass |
| R1 · Late failure rolls back both vaults | pass |
| R2 · Restricted entry, token behavior and callback reentry | pass |
| E1 · Exit during pause, stale reference and expiry | pass |
| E2 · Proportional shares and fee-inclusive exits | pass |
| B1 · Same-batch and same-direction counterfactuals | pass |
| D1 · Vennor typed signing domain | pass |
| B2 · Evidence interface unit checks and production build | pass |
| B3 · Standalone measurement and solver inventory reconciliation | pass |
| B4 · Study reproduction and run integrity | pass |

## Stateful invariant campaign

128 runs at depth 32 produced 4096 calls and 0 unexpected reverts.

| Action | Attempts | Completed |
|---|---:|---:|
| activate | 404 | 31 |
| cancel | 394 | 394 |
| donate | 432 | 165 |
| finalExit | 398 | 135 |
| paired | 381 | 35 |
| partialExit | 408 | 139 |
| replay | 444 | 430 |
| single | 417 | 117 |
| swap | 422 | 249 |
| transferShares | 396 | 155 |

## Measurement limits

- Local canonical v4 core with controlled tokens and oracle.
- Solver spread is synthetic. Organic volume and realized operator savings remain unmeasured.
- Call gas excludes intrinsic transaction gas, calldata and deployment. Network fees and all-in gains remain unknown.
- Independent audit, production oracle review and public deployment are separate milestones.

[Download the run manifest](run.json)
