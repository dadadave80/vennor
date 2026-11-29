# Vennor execution report

Verified run vennor-basescript-release

Generated 2026-11-29T01:30:57.109+00:00.
Source revision `c28d96ca074baefe79942f198bb6fbbef666a2b5` and tree SHA-256 `77ccd067c33badf16c5bb878ee563ddf0c81066ee29305c3a6fecd386506d0b7`.
Manifest SHA-256 `149b79b8fbb0ebd7405f8b38071dbe5fedd953d69b1d8624a40a2375e78c7683`.

Asset order is WETH fixture (18 decimals), then USDC fixture (6 decimals). The reference is token1 atoms per token0 atom scaled by 10¹⁸.

## Measured local scenarios

| Case | Vault | Matched token0 | External base equivalent | Vault charged cost (token1) | EVM call gas |
|---|---|---:|---:|---:|---:|
| Internal crossing | Vault A | 0.8 | 0.2 | 1.200001 | 1,721,689 |
| Internal crossing | Vault B | — | — | 0.000001 | — |
| Crossing disabled, same batch | Vault A | 0 | 1.8 | 6.000001 | 1,716,136 |
| Crossing disabled, same batch | Vault B | — | — | 4.800001 | — |
| Same direction, matcher enabled | Vault A | 0 | 1.5 | 6.000001 | 1,661,590 |
| Same direction, matcher enabled | Vault B | — | — | 3.000001 | — |
| Same direction, matcher disabled | Vault A | 0 | 1.5 | 6.000001 | 1,661,516 |
| Same direction, matcher disabled | Vault B | — | — | 3.000001 | — |
| Independent execution | Vault A | 0 | 1 | 6.000001 | 926,466 |

## Controlled comparisons

- Internal crossing reduced external reference notional by 3,200 USDC fixture. The call gas difference was +5,553.
- Same direction, matcher enabled reduced external reference notional by 0 USDC fixture. The call gas difference was +74.

## Verification

122 Solidity tests and 80 Python tests passed.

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
| T1 · Official scaffold hook and position manager fixtures | pass |
| D1 · Vennor typed signing domain | pass |
| B2 · Evidence interface unit checks and production build | pass |
| B3 · Standalone measurement and solver inventory reconciliation | pass |
| B4 · Study reproduction and run integrity | pass |

## Stateful invariant campaign

128 runs at depth 32 produced 4096 calls and 0 unexpected reverts.

| Action | Attempts | Completed |
|---|---:|---:|
| activate | 404 | 29 |
| cancel | 394 | 394 |
| donate | 432 | 182 |
| finalExit | 398 | 140 |
| paired | 381 | 64 |
| partialExit | 408 | 184 |
| replay | 444 | 417 |
| single | 417 | 160 |
| swap | 422 | 277 |
| transferShares | 396 | 189 |

## Measurement limits

- Local canonical v4 core with controlled tokens and oracle.
- Solver spread is synthetic. Organic volume and realized operator savings remain unmeasured.
- Call gas excludes intrinsic transaction gas, calldata and deployment. Network fees and all-in gains remain unknown.
- Independent audit, production oracle review and public deployment are separate milestones.

[Download the run manifest](run.json)
