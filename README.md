# Mandate Clearinghouse

**Two curated Uniswap v4 vaults. One coordinated transition. Separate limits and exit rights.**

Mandate is a bounded UHI11 reference project for Active Management & Curation. Each curator signs an exact range and inventory transition for its own vault. Compatible inventory is crossed internally; the submitting solver supplies the residual. Native liquidity positions are removed and installed through canonical Uniswap v4. Each vault independently enforces its outcome and management spending allowance.

This repository is an isolated implementation built for Dave's Mandate proposal. It does not modify or copy the Umia implementation. The original repository had not been identified when this build began.

## Start with the evidence

Run `bash scripts/verify.sh`. A successful run creates `evidence/run.json`, per-scenario results, full test results and source hashes. The displayed evidence must be read with its level: **local canonical v4 execution with controlled test assets, a controlled test oracle, and synthetic solver quotes**. There is no claim of a public deployment, independent audit, customer adoption or live-market savings.

See [the build brief](docs/BUILD_BRIEF.md), [acceptance gates](docs/acceptance-gates.md), [progress](docs/PROGRESS.md), and [the independent reference model](model/README.md).

For a guided review, open [the portable evidence report](reports/Mandate_Review.html) or [the implementation and readiness report](reports/Mandate_Execution_Report.md). Both are regenerated from the recorded verification output. The HTML report works without a running server or external resources.

## Reproduce

Requirements: git, Python 3.10+, Foundry v1.10.1 and optional Bun 1.4.5. Exact pins and verified binary hashes are in [DEPENDENCIES.md](DEPENDENCIES.md).

```sh
bash scripts/bootstrap.sh
bash scripts/verify.sh
```

If Foundry is installed under another name, set `MANDATE_FORGE` to its executable path. A checked local `tooling/forge` takes priority when present. Solidity is pinned to 0.8.26; the EVM is Cancun. Dependency bootstrap fetches canonical v4 and its pinned submodules. The source archive does not contain private keys, node modules or tool binaries.

To run only the independent model:

```sh
python -m unittest discover -s model/tests -v
python -m model.fixtures
python -m model.benchmarks
```

To run the demo after verification:

```sh
cd web
bun install --frozen-lockfile
bun run dev
```

The interface reads generated evidence. It is a review interface, not a connected wallet or a live vault application. No token approval is required to inspect it.

## Contract responsibilities

| Component | Responsibility |
|---|---|
| `StrategyVault` | Own one native position, account for proportional shares and fees, enforce an immutable mandate and a non-refilling spending allowance, and allow in-kind exits. |
| `MandateHook` | Authenticate registered native liquidity mutations at the pool boundary, including activation, rebalance, fee collection and exit. Hook data alone grants no permission. |
| `PairClearinghouse` | Verify both EIP-712 intents, consume nonces, orchestrate one PoolManager unlock, cross inventory, obtain residual tokens and finalize both independent vault checks. |
| `CrossingMath` | Calculate maximal affordable integer crossing with assigned rounding, including uint256 boundary cases. |
| `IReferenceOracle` | Supply a common atomic-unit quote, reference tick and timestamp. Tests use a controlled fixture; selecting a production adapter remains a release gate. |

The hook and clearinghouse have different addresses. Each vault calls `modifyLiquidity` as itself, so native positions remain separately owned even at identical tick ranges. Every native mutation arms an exact short-lived context, which the hook validates. The clearinghouse receives no arbitrary-call authority or standing approval over vault assets.

## Lifecycle and authorization

The two vaults, their managers and their mandates are immutable for this reference deployment. Bootstrap registers exactly those vaults and seals the hook. Depositors subscribe in both assets during a fixed setup window. The first subscription creates the fixed seed share supply; later setup subscriptions preserve the existing asset ratio. Deposits close before activation. Shares are a two-asset proportional claim, not an ERC-4626 interface.

Each curator signs the vault, pool, mandate hash, expected position epoch, nonce, validity window, replacement ticks, sell asset/quantity, gross minimum output, minimum liquidity, maximum cost, maximum explicit fee, and acceptable reference-price interval. EIP-712 also binds chain and clearinghouse. A partial exit changes the epoch, invalidating an old signed position state. Curators can cancel individual nonces.

A batch collects fees, removes both old ranges, crosses compatible assets, fills each residual and installs both new ranges. The operation reverts atomically if either vault fails. A successful result consumes both nonces; an unsuccessful result consumes neither.

Shareholders redeem their pro-rata assets in kind. This path does not ask the curator, solver or oracle for permission. Paused or expired management does not close shareholder exits. A last-share exit closes the cohort permanently.

## Units, fees and cost limits

`priceWad` means **token1 atomic units per token0 atomic unit × 10^18**. WETH18/USDC6 at 2,000 USDC/WETH therefore uses `2_000_000_000`. Passing `2000e18` would be a different and incorrect atomic price for these decimals.

Crossing chooses the greatest base amount affordable by the quote seller, then rounds the quote payment upward. The base seller receives that small rounding advantage. The quote seller's adverse rounding is explicitly included in its cost. Each remaining input must receive an exact residual fill; there is no silent dust skip.

`minBuyAmount` is **gross acquired output** from the internal cross and residual together. Explicit solver fees are separate token1 payments, bounded by `maxExplicitFeeQuote` and all cost limits. An explicit fee can reduce the retained quote balance below the gross minimum output; the interface and integrator must show both terms.

Adverse matched and residual legs are charged separately at the cached reference price. Positive legs do not erase negative legs. Explicit fees are added in token1 units. The vault also reconciles actual marked inventory and charges the greater of reported execution cost and actual marked loss; unexplained loss above its named rounding tolerance is rejected. Every charge must satisfy the signed per-action maximum, immutable value-based maximum and remaining fixed allowance. Profits and donations never refill the allowance. Partial exits reduce it proportionally.

The spending allowance covers ongoing rebalances. Initial activation separately permits only the immutable position-rounding tolerance and does not debit that ongoing allowance. These are constraints on management execution. They do not cap market losses, impermanent loss or future exposure as swaps move the pool. Range, inventory and idle-asset checks apply at the management checkpoint.

## Comparison that can be defended

The primary benchmark changes only whether compatible inventory is crossed. Both cases are batched, use the same initial positions and signed objectives, and use the same explicit synthetic residual quote rule. This avoids assigning ordinary batching benefits to the matcher.

The fixture requests A sell 1 WETH and B buy 0.8 WETH. A compatible cross leaves 0.2 WETH of external reference notional instead of 1.8 WETH gross. The 88.9% reduction is a mechanical property of that input, not a claim of equivalent fee savings, returns, demand or net profit. Both vaults' outcomes and measured gas are shown separately. EVM call gas excludes transaction intrinsic/calldata costs.

The independent economic model also includes same-direction, tiny, delayed, fee-heavy and thin-liquidity cases. Some reject coordination even when the pair's combined result looks positive. Its assumed gas dollars and external-pool model are synthetic and are distinct from measured Solidity execution gas.

## Submission and funding materials

- [Competitive case and prior art](docs/competitive-case.md)
- [Demonstration script](docs/demo-script.md)
- [Grant proposal and provisional milestones](docs/grant-proposal.md)
- [Operator validation drafts](docs/outreach-drafts.md)
- [Acceptance criteria and release levels](docs/acceptance-gates.md)

Outreach and applications remain drafts. A prize, grant, willing integrator or actual matching frequency cannot be established by passing local tests. The next external validation is an operator trace study and a reproduced sandbox integration.

## Scope and release boundaries

The implementation is deliberately two vaults, one static-fee native pool and one range per vault. Tokens must transfer exact amounts; rebasing, transfer-tax and native currency assets are unsupported. The reference fixture has a trusted price feed and a solver with inventory. There is no automatic keeper, public solver market, production price adapter or continuously open deposit vault in this build.

The sample sorts test-token addresses and assigns WETH's 18 decimals to currency0 and USDC's 6 decimals to currency1. Real deployment addresses can have the opposite order. Resolve actual address ordering, decimals, atomic quote and quote-denominated mandate caps before using a deployment configuration; do not blindly reuse the sample's `2e9` price. Very small partial redemptions are also subject to native-liquidity and token granularity: a redemption that yields zero atoms of both assets reverts; a last-share redemption receives all remaining entitlement.

Before public use with user capital, choose and evaluate the actual price-reference trust model, complete independent security review and remediation, test the selected deployed environment, and define monitoring and incident response. These are concrete uncompleted release gates, not implied achievements of this reference.

Original Mandate code is MIT-licensed. Dependencies retain their own licenses; see [LICENSE](LICENSE) and [DEPENDENCIES.md](DEPENDENCIES.md).
