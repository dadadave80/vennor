# Vennor execution report

Verified run vennor-flow-release

Generated 2026-12-01T15:04:36.535+00:00.
Source revision `cbed81213e9caab974758e8a4842f7992471de00` and tree SHA-256 `1af83e9e6ca80d3274c785cb86fe431d2d955449910d89a89cd1e55454a077df`.
Manifest SHA-256 `c567416285837dab173c10374fa771664d08c3ea9a281d464732f650b745b8aa`.

Asset order is WETH fixture (18 decimals), then USDC fixture (6 decimals). The reference is token1 atoms per token0 atom scaled by 10¹⁸.

## Measured local scenarios

| Case | Vault | Matched token0 | External base equivalent | Vault charged cost (token1) | EVM call gas |
|---|---|---:|---:|---:|---:|
| Internal crossing | Vault A | 0.8 | 0.2 | 1.200001 | 1,704,724 |
| Internal crossing | Vault B | — | — | 0.000001 | — |
| Crossing disabled, same batch | Vault A | 0 | 1.8 | 6.000001 | 1,701,105 |
| Crossing disabled, same batch | Vault B | — | — | 4.800001 | — |
| Same direction, matcher enabled | Vault A | 0 | 1.5 | 6.000001 | 1,626,176 |
| Same direction, matcher enabled | Vault B | — | — | 3.000001 | — |
| Same direction, matcher disabled | Vault A | 0 | 1.5 | 6.000001 | 1,626,108 |
| Same direction, matcher disabled | Vault B | — | — | 3.000001 | — |
| Independent execution | Vault A | 0 | 1 | 6.000001 | 917,442 |
| Flow, then settlement | Vault A | 0 | 0.750749999999999999 | 4.504501 | 998,977 |

## Controlled comparisons

- Internal crossing reduced external reference notional by 3,200 USDC fixture. The call gas difference was +3,619.
- Same direction, matcher enabled reduced external reference notional by 0 USDC fixture. The call gas difference was +68.
- Flow, then settlement: the resting order sold 0.249250000000000001 WETH fixture to public swaps for 500 USDC fixture; the solver settled the remaining 0.750749999999999999 WETH fixture.

## Verification

503 Solidity tests and 80 Python tests passed.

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
| N3 · Hook authenticates native callers and exact armed liquidity context | pass |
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
| L1 · Resting order fills, then one settlement of the remainder | pass |
| H1 · Hook trading gate, liquidity guard and fill ordering | pass |
| T1 · Official scaffold hook and position manager fixtures | pass |
| D1 · Vennor typed signing domain | pass |
| B2 · Evidence interface unit checks and production build | pass |
| B3 · Standalone measurement and solver inventory reconciliation | pass |
| B4 · Study reproduction and run integrity | pass |
| B5 · Flow fill, then settlement of the remainder | pass |

## Stateful invariant campaign

128 runs at depth 32 produced 4096 calls and 0 unexpected reverts.

| Action | Attempts | Completed |
|---|---:|---:|
| activate | 216 | 5 |
| cancel | 245 | 245 |
| closeFlow | 263 | 38 |
| donate | 263 | 165 |
| exitWithFlow | 237 | 55 |
| finalExit | 215 | 122 |
| flowSwap | 220 | 31 |
| openFlow | 246 | 107 |
| paired | 230 | 51 |
| partialExit | 232 | 127 |
| pause | 240 | 43 |
| replay | 263 | 256 |
| settleFlowPair | 242 | 19 |
| settleFlowSingle | 254 | 33 |
| single | 231 | 82 |
| swap | 251 | 191 |
| transferShares | 248 | 155 |

## Measurement limits

- Local canonical v4 core with controlled tokens and oracle.
- Solver spread is synthetic. Organic volume and realized operator savings remain unmeasured.
- Call gas excludes intrinsic transaction gas, calldata and deployment. Network fees and all-in gains remain unknown.
- Independent audit, production oracle review and public deployment are separate milestones.

[Download the run manifest](run.json)
