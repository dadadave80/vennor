# Vennor

**Independent strategies. Coordinated liquidity.**

Vennor is a bounded UHI11 reference project for Active Management & Curation. Each curator signs an exact range and inventory transition for its own vault. Compatible inventory is crossed internally; the submitting solver supplies the residual. Native liquidity positions are removed and installed through canonical Uniswap v4. Each vault independently enforces its outcome and management spending allowance.

Vennor starts from the preserved Mandate reference. The original source archive, historical revisions and receipts are identified in the handoff’s source provenance.

**What the hook does.**

1. **Price reference.** A pair created with `oracle = 0` uses its own hook as the reference. Before the first swap of each block the hook records the pool’s tick, moving at most one tick per second and only while in-range liquidity backs it. Pairs with an external oracle keep working.
2. **Flow-filled rebalances.** A curator signs a `FlowIntent` to rest part of a rebalance in the hook. Public swaps in the opposite direction fill it at the pre-swap spot price plus the pool fee, never below the vault’s reference or the signed rate. A second signature from the curator settles the rest: it crosses with the peer vault and the solver pays for what is left.
3. **Vault-only liquidity.** Only the two registered vaults can add or remove liquidity. No swap is possible until both vaults have left Setup and each active vault’s curator has given live opening consent.

[How the flow route works](docs/flow-route.md). Read its [limits](#flow-route-limits) before using it.

**What real data says.** In 30 days of Uniswap v3 history on Ethereum mainnet there were 975 rebalances by 115 managers; the 657 legs come from 109 of them. Within 60 minutes, at most 5.87% of leg USD in any of the three pools could net against another manager’s opposite leg. Public swaps in the same pool moved enough of the sold token to cover 32.2% to 99.9% of leg USD within 5 minutes. That coverage is an upper bound that ignores price limits. 330 of the 657 legs (42.7% of leg USD) are inferred from position changes. Placebo coverage is not merely similar: it is higher than measured coverage in 4 of the 12 pool and window cells. The study measures coverage and the cost managers paid. It does not measure savings. [Study, scope and limits](docs/flow-coverage.md)

**Measured on the final contracts, with fixtures.** On a loopback Anvil fork of Unichain Sepolia, public swaps through the Universal Router filled a resting order in full at gas limits of 1,000,000, Forge’s default and the raw gas estimate of 176,156, each using 168,498 gas. Settling the remainder used 733,312 gas. The least gas at which the swap succeeds was 142,531 with one order resting and filled, against 129,317 for the same swap with no order. The largest contract, `VaultDeployer`, is 19,656 of the 24,576 permitted runtime bytes. [Figures and sources](docs/flow-route.md#measured-on-the-final-contracts) The final [flow release](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/runs/vennor-flow-release/release.md) includes the public-fill and peer-crossing benchmarks.

**On Unichain Sepolia.** The hook-referenced flow pair is deployed. Each vault received 100 VDA and 100 VDB, and both were in Setup at the deployment snapshot. [Flow pair addresses and receipts](docs/TESTNET.md#flow-route-on-unichain-sepolia)

**Run the tests.**

```sh
bash scripts/bootstrap.sh && bun install --frozen-lockfile
export PATH="$PWD/tooling:$PATH"
forge test --offline
(cd sdk && bun run typecheck && bun test)
(cd agents && bun run typecheck && bun test)
(cd web && bun run typecheck && bun test)
```

## UHI11 reviewer guide

A liquidity operator can run one of two vaults in a shared v4 pool. When the curators want opposite inventory changes, a solver can cross the overlap and fund the residual. Either curator can authorize a standalone transition. Each LP can redeem both assets in kind.

[Follow a rebalance](https://usevennor.vercel.app/replay/flow) through four roles or use [presentation mode](https://usevennor.vercel.app/replay/flow/present) for the submission. [Connect a wallet](https://usevennor.vercel.app/workspace) to inspect the funded pair and use the controls for your role on Unichain Sepolia. [Compare peer crossing](https://usevennor.vercel.app/replay) to see each vault’s charge with crossing on or off. The [private quote review](https://usevennor.vercel.app/review) evaluates a full-size WETH/USDC quote against both parties’ stated alternatives. To check whether two vaults had overlapping requests in the first place, [compare their anonymized histories](https://usevennor.vercel.app/review#overlap). Both operator tools run locally in the browser.

**Watch the trade-off.** In the controlled opposing-flow benchmark of run `vennor-flow-release` (source `cbed812`), crossing 0.8 WETH cut gross external inventory from 1.8 to 0.2 WETH-equivalent. It reduced the two vaults’ total charged cost by 9.60 fixture USDC and used 3,619 additional clearinghouse call-gas units. With same-direction flow, external inventory and both vault charges stayed the same, and matching added 68 call gas. In the separate synthetic request hour, none of seven eligible requests matched. [Benchmark](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/runs/vennor-flow-release/release.md) · [Economic study](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md)

| Reviewer question | Open |
| --- | --- |
| What can I see in 90 seconds or three minutes? | [Timed demo and replay commands](docs/demo-script.md) |
| Can a treasury buy the inventory a vault needs to sell? | [Try the operator pilot](web/README.md#operator-pilot) · [Reconciled local fill](evidence/buyback-rehearsal.json) |
| What actually executed, where, and at which revision? | [Archived UHI11 submission evidence and G1–G12](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/reports/submission-evidence.md) · [Deployment receipts and replay](docs/DEPLOYMENT.md) |
| Could a manager use this with their existing route and limits? | [Operator case and four questions](docs/operator-evaluation.md) · [Review status](https://github.com/dadadave80/vennor/tree/be20f7828282b8d44e39c2177782644e1b205ffa/research/operator-reviews) |
| How does this differ from existing liquidity automation and matching? | [Competitive case](docs/competitive-case.md) |

The public Unichain Sepolia demo, deployed from source `acea1de` before the flow route, has ten mined transactions and eleven Sourcify-verified contract instances. The complete settlement and exit lifecycle also runs on Anvil and a fixed-block fork. [Public deployment](docs/TESTNET.md) The operator case is ready for review. The project has recorded zero external operator reviews or independent team integrations.

## Flow route limits

The flow route and the hook-referenced price come with these limits. Each is stated in full, with its test, in [the flow route’s stated limits](docs/flow-route.md#stated-limits).

- **The pool prices itself.** When the hook is the reference, cost caps and the loss budget are measured against a price the pool sets. The curator’s signed price band and minimum output are the only ties to the outside market. Centre the band on the outside market, not on the pool.
- **Pick-off.** A resting order can be picked off when the outside market jumps by more than the fee before the reference catches up. The loss is bounded by the order size times the jump, and by the signed band.
- **Held push.** The reference follows the pool at one tick per second. A push held for h seconds lets a rebalance or a flow install up to h ticks further from the market than the cap. Sign a band narrower than the fee and a deadline of seconds.
- **Timing a signed flow.** Whoever holds a signed `FlowIntent` chooses when it opens, inside the signed band.
- **Whole ticks.** The reference is the price at the floor of its tick. A sale of token0 can settle up to one tick below the honest price with no push at all. A one-wei push at a range edge costs the vault one atom.
- **Opening a hook-referenced pair.** While one curator’s consent is live, the side that becomes ready last chooses when the frozen creation price meets the market. The loss grows with the square of the drift. Consent lasts at most an hour; revoke it with `approveOpen(0)` when the market moves.
- **The first price after opening a hook-referenced pair.** A flow opened before any swap has moved the price after the opening rests at the creation price. Measured: −21 bps of the vault with the market 900 ticks away. Never sign a `FlowIntent` while the pool is closed. A plain `Intent` signed before the opening has only its band and minimum output as protection.
- **A closed pool stays closed.** A vault that is not openable (consent lapsed, paused, mandate expired, or an external oracle stale or out of bounds) keeps the pool closed until that changes or its last share exits. Mandate expiry does not release it, and with equal expiries neither does a peer that expired in Setup. A curator who pauses in Setup holds the peer’s swap fees closed until that mandate expires. In-kind exits work throughout.
- **Curators must send transactions.** A curator that can only sign, such as an ERC-1271 wallet with no way to call, can never open its vault.
- **Factory oracle.** For a hook-referenced pair, pass `oracle = 0`. The factory’s oracle must never be, read from or forward to a VennorHook. No contract check can detect a forwarder.
- **Swaps that revert.** On a hook-referenced pair, a swap larger than the in-range liquidity reverts instead of filling partially, and when the market leaves both ranges the price stays at the range edge until a vault recentres. With gapped ranges, a partial fill that ends at the edge facing the gap reverts.
- **Gas.** There is no gas floor. A fresh gas estimate includes the fill, but a swap whose gas limit was set before an order was due needs the fill’s extra gas and reverts without it. An order that rests but cannot fill makes every opposite swap pay extra gas until it clears. Send a resume with a margin: one sent at a bare estimate from the previous block reverted.
- **Indexing and quotes.** A full fill emits the PoolManager’s `Swap` event with zero amounts; read `OrderFilled` and the ERC-6909 `Transfer` events. A minimum output from a fill-inclusive quote, sent with a stale gas limit, can fail.
- **Paired resume.** A fill that lands between a solver’s simulation and inclusion can make a paired resume revert or clear a residual below the solver’s price. Settle flow legs with `executeSingle`.
- **Revocation and timing.** `closeFlow` revokes a resume signature; `cancelNonce` does not. `openFlow` waits out `minRebalanceInterval` after a settlement, and each flow needs its own signed `FlowIntent`.
- **Exits and accounting.** Any shareholder’s exit closes an open flow. Claims gifted to a vault during a flow count as bought, and a large enough gift blocks the resume but not the close or the exit. A share worth zero atoms of both tokens cannot exit. One seeded atom per direction stays with the vault. The whole fee on filled volume goes to the filling vault.

## Future improvements

**Let each vault find the best available peer in its pool.** Today a vault’s peer is fixed at deployment. A future version could let solvers compare quotes from several eligible vaults in the same Uniswap v4 pool and settle two compatible requests atomically. Each vault would accept a match only if it improves on its own executable standalone quote after fees, gas and the cost of waiting. At its deadline, either vault could take a fresh standalone quote within its signed limits.

To judge whether a wider search is worthwhile, replay the same real operator requests with fixed peers, best-available peers and fills split across multiple peers. Use only quotes available at each decision time. Count every request, including standalone fills, cancellations and expiries, and measure net savings per vault. Pursue multi-vault settlement only if split fills consistently deliver additional savings over choosing the best single peer. [Existing replay and per-vault comparisons](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md)

## Start with the evidence

Foundry loads Solidity deployment and fork scripts from `script/`. The shell, Python and TypeScript tools under `scripts/` run the builds, rehearsals and evidence checks.

Run `bash scripts/verify.sh`. Each invocation allocates a fresh directory under `evidence/runs/` and prints the path to its schema-2 manifest. Open the adjacent `review.html` offline or read `release.md`. The evidence console serves the same manifest bytes. The original schema-1 [local run](evidence/run.json) remains available as historical evidence.

The Foundry project uses the official Uniswap v4 template at `1fbf955`. This repository keeps its Counter contract, position-manager utilities, deployment base script and dependency lock. Vennor’s factory tests use the template’s PoolManager fixture. To compare the two paths, run `forge test --match-contract '^(CounterTest|EasyPosmTest|FactoryTest)$'` after bootstrap. The operator script, `DeployVennor is BaseScript`, mines the hook address, broadcasts the atomic pair creation and checks the seeded vaults. [Scaffold and compiler pins](DEPENDENCIES.md) · [Deployment and replay](docs/DEPLOYMENT.md)

The demo ships the published flow manifest from source revision `cbed812`. Its raw logs and original report are archived in Git. For a new CI run, download the `verification` artifact from GitHub Actions and open its `review.html`. [Execution report](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/runs/vennor-flow-release/release.md) · [Demo manifest](web/public/evidence.json) · [Offline export command](docs/demo-script.md#replay-before-recording)

The run records four paired benchmarks, one standalone settlement and one public fill followed by settlement against canonical v4 core, controlled tokens, a controlled oracle and synthetic residual quotes. Each receipt identifies the producing test, fixture contracts, settlement events and reconciled token movements. Gas covers the clearinghouse call. Network fees and public transaction identities are unavailable for these in-process executions.

## Reproduce

Requirements: git, Python 3.10+, Foundry v1.10.1 and Bun 1.4.5 on PATH. Exact pins and verified binary hashes are in [DEPENDENCIES.md](DEPENDENCIES.md).

```sh
bash scripts/bootstrap.sh
bun install --frozen-lockfile
bash scripts/verify.sh
```

Set `VENNOR_FORGE` to select a Foundry executable. Resolution falls back to `MANDATE_FORGE`, executable `tooling/forge`, then `forge` on PATH. For a focused test, run `"$(bash scripts/resolve-forge.sh)" test --match-path test/VennorDomain.t.sol -vv`. Builds use Solar 0.3.1 and target Cancun. Dependency bootstrap fetches canonical v4 and its pinned submodules. The source archive does not contain private keys, node modules or tool binaries.

The evidence runner uses the pinned Solar 0.3.1 binary offline. It fingerprints source, configuration, lockfiles, frozen inputs and dependencies before and after execution. Forge starts from a fresh temporary workspace. Command output, exit status, artifact hashes and the randomized invariant histories stay in the run directory. A failed run retains its diagnostics. Use `bash scripts/verify.sh --run-id NAME` to assign a new directory name. Reusing an existing name fails.

On pull requests, **Contracts**, **Python**, **SDK**, **Agents**, and **Web** run in parallel. Open a check for its logs. **Verify Vennor** collects the five results and uploads the combined `verification` artifact. Read `release.md` for the report or a summary of missing or failed checks.

### Run a bounded strategy client

The `@vennor/agents` workspace provides deterministic range-recenter and inventory-target clients, a nonce store, and an existing-curator signing adapter. The RFQ router screens each vault’s benefit independently and refreshes standalone terms when the matching window closes. The local rehearsals compare the selected routes with mined settlements. [Integration, authorization and reproduction](agents/README.md)

### Use the connected vault workspace

The web app keeps recorded execution available without a wallet. Its connected workspace supports proportional deposits, in-kind withdrawals, curator signing and settlement from a separately funded solver account. [Run the connected journeys and local rehearsals](web/README.md)

Curators can invite independent solver teams to bid for the inventory left after public swaps. In the recorded run, two wallets offered 2.735 and 2.75 VDA for the same remainder. The curator chose the higher bid and verified the winning payment from the mined receipt. External services can implement the same signed request and quote exchange over HTTP. [Watch the two-solver demo](https://usevennor.vercel.app/replay/solver) · [Integrate a solver](https://usevennor.vercel.app/solver-integration.md) · [Deployment, signing types and ABI](https://usevennor.vercel.app/api/solver-protocol)

### Inspect indexed execution

The local read-only service exposes deployment, vault, request and receipt endpoints. Settlement receipts tie calldata and token transfers to the vault’s transaction-local balances and budget. The rehearsal includes a settlement and a subsequent LP exit in one block. [Run the service and reproduce the receipts](agents/README.md#local-receipt-service)

### Use the typed SDK

From the implementation root, install the locked workspace and verify the generated ABI and signing vectors.

```sh
bun install --frozen-lockfile
"$(bash scripts/resolve-forge.sh)" test --match-contract SDKParityTest
python3 scripts/export_sdk_abi.py --check
(cd sdk && bun run typecheck && bun test)
python3 scripts/rehearse_deployment.py --sdk-check --output /tmp/vennor-sdk-manifest.json
```

Import the public functions and wire types from `@vennor/sdk`. Pass a trusted deployment manifest and a viem public client to `verifyDeployment`, then pass its successful result and the wire intent to `previewIntent`. The preview checks the onchain digest at the verified block and returns the typed message, token order, decimals, and signed inventory limits. One signature authorizes either paired or standalone settlement. Solver selection, funding and operator consent are separate decisions.

Wire amounts are canonical decimal strings. `humanPriceToAtomicWad` takes a positive exact rational expressed in human token1 per token0 and the verified token decimals. It rejects prices that would require rounding a signed bound. In the signing preview, `atSignedLimits` uses the gross minimum bought and maximum token1 fee. For a quoted fill, `settlementAmounts` uses its actual gross output and explicit fee. `simulateSettlement` uses the specified solver account. `readSettlementReceipt` checks the mined transaction’s block and decodes its per-vault settlement events.

The versioned decision, RFQ, lifecycle, evaluation, study and operator-review validators return field paths for rejected records. They validate record structure and relationships. Artifact provenance and signing authority need independent verification by the consuming application.

### Replay the archived synthetic study

Seven requests were eligible in the original hour. Five settled standalone, one was cancelled and one remained open. A separate fixed-price diagnostic matched two. To check the reports byte for byte, use a checkout of `be20f7828282b8d44e39c2177782644e1b205ffa` and follow the commands in its model guide. [Economic report](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md) · [Archived model guide](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/model/README.md#causal-execution-study)

### Exercise stateful vault histories

From the implementation root, run the focused Foundry suite:

```sh
"$(bash scripts/resolve-forge.sh)" test --match-path 'test/invariant/*.t.sol' -vv
```

The handler starts with two seeded vaults in Setup. It spends only the fixture’s token balances on donations, residual fills and pool swaps. Each randomized step checks the two vaults’ budgets, shares, epochs, nonces, native positions and session cleanup. Deterministic histories also exercise mixed settlement modes, accrued fees, share transfers, partial burns and final redemption.

The full verification command records attempted and completed actions separately in the run’s `release.md`. Expected replay rejections count as completed checks. Unexpected reverts fail the run. The per-history evidence exporter retains the last 32 actions, matching the project’s pinned depth.

### Rehearse atomic pair deployment

The [deployment evidence and replay guide](docs/DEPLOYMENT.md) covers the mined Anvil lifecycle and the fixed-block Unichain Sepolia simulation.

Run the following command from the implementation root with pinned Forge, Cast and Anvil available. The runner launches a fresh local chain (31337) with controlled assets and saves mined receipts and contract readbacks in [the deployment manifest](deployments/31337/seeded-pair.json). Set `VENNOR_CAST` and `VENNOR_ANVIL` to select explicit executables.

```sh
python3 scripts/rehearse_deployment.py
```

Add `--reference hook --flow-check` and a scratch `--output` to deploy a hook-referenced pair instead and rest, fill, resume and close two flows. [Flow route reproduction](docs/flow-route.md#reproduce)

The deployment script stages three helpers and their factory as four ordinary CREATE transactions. The factory address depends on the staging account’s nonce. Two separate ERC-20 approvals fund the later `createPair` call. Only that final call is atomic across both vaults. A reverted call leaves the earlier staging transactions and payer approvals on chain.

After building, run `python3 scripts/deployment_sizes.py` to measure each contract’s runtime and initcode size, including its constructor arguments.

To run only the independent model:

```sh
python3 -m unittest discover -s model/tests -v
python3 -m model.fixtures
python3 -m model.benchmarks
```

To run the demo after verification:

```sh
cd web
bun install --frozen-lockfile
bun run dev
```

The Split V home page leads to recorded evidence at `/evidence`. The separate [connected workspace](web/README.md) verifies a local deployment before offering LP and curator actions.

## Contract responsibilities

| Component | Responsibility |
|---|---|
| `StrategyVault` | Own one native position, account for proportional shares and fees, enforce an immutable mandate and a non-refilling spending allowance, and allow in-kind exits. |
| `VennorHook` | Authenticate registered native liquidity mutations at the pool boundary, including activation, rebalance, fee collection and exit. Hook data alone grants no permission. Keep the pool closed until both vaults are ready, serve the pool’s own rate-limited price when a pair opts in, and fill a vault’s resting order from opposite-direction swaps. |
| `PairClearinghouse` | Verify signed intents, consume per-vault nonces and settle one or two positions inside one PoolManager unlock. |
| `CrossingMath` | Calculate maximal affordable integer crossing with assigned rounding, including uint256 boundary cases. |
| `IReferenceOracle` | Supply a common atomic-unit quote, reference tick and timestamp. Tests use a controlled fixture or the pair’s own hook; selecting a production adapter remains a release gate. |

The hook and clearinghouse have different addresses. Each vault calls `modifyLiquidity` as itself, so native positions remain separately owned even at identical tick ranges. Every native mutation arms an exact short-lived context, which the hook validates. The clearinghouse receives no arbitrary-call authority or standing approval over vault assets.

## Lifecycle and authorization

The factory binds one PoolManager, ordered token pair, oracle and set of deployment helpers. The payer supplies both seed baskets. One `createPair` transaction deploys the four child contracts, seals the registry, initializes the native pool and mints exactly `1e18` shares in each vault to its specified receiver. A failure in either seed reverts the entire transaction. Phase remains Setup until activation after the subscription window. Activation needs the curator’s live opening consent, given with `approveOpen` for at most one hour ahead.

A donation sent to the factory before creation stays there. A donation sent to a predicted vault address belongs to that vault’s first shareholder. The `VaultSeeded` event records each token’s seed and preexisting balance separately.

The two vaults, their managers and their mandates are immutable for this reference deployment. Bootstrap registers exactly those vaults and seals the hook. Depositors subscribe in both assets during a fixed setup window. The first subscription creates the fixed seed share supply; later setup subscriptions preserve the existing asset ratio. Deposits close before activation. Shares are a two-asset proportional claim, not an ERC-4626 interface.

Each curator signs the vault, pool, mandate hash, expected position epoch, nonce, validity window, replacement ticks, sell asset/quantity, gross minimum output, minimum liquidity, maximum cost, maximum explicit fee, and acceptable reference-price interval. The EIP-712 domain is `VennorClearinghouse`, version `1`, and binds the chain and clearinghouse address. Shares use `Vennor Vault Share` / `vVNR`. A partial exit changes the epoch, invalidating an old signed position state. Curators can cancel individual nonces.

One signature permits paired or standalone execution within the same limits. A routing preference is advisory. With `executeSingle`, the solver supplies the entire bought amount, the selected vault installs its new range and the clearinghouse emits `VaultSettled` and `SingleSettled`. The peer can be paused or closed. Either route consumes the same nonce on success.

A paired batch collects fees, removes both old ranges, crosses compatible assets, fills each residual and installs both new ranges. The operation reverts atomically if either vault fails. A successful result consumes both nonces; an unsuccessful result consumes neither.

Shareholders redeem their pro-rata assets in kind. This path does not ask the curator, solver or oracle for permission. Paused or expired management does not close shareholder exits. An exit while a flow is open closes the flow first and pays pro rata on the escrowed claims too. A last-share exit closes the cohort permanently.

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

## Scope and release boundaries

The implementation is deliberately two vaults, one static-fee native pool and one range per vault. Tokens must transfer exact amounts; rebasing, transfer-tax and native currency assets are unsupported. The reference fixture has a trusted price feed and a solver with inventory. There is no automatic keeper, public solver market, production price adapter or continuously open deposit vault in this build.

The sample sorts test-token addresses and assigns WETH's 18 decimals to currency0 and USDC's 6 decimals to currency1. Real deployment addresses can have the opposite order. Resolve actual address ordering, decimals, atomic quote and quote-denominated mandate caps before using a deployment configuration; do not blindly reuse the sample's `2e9` price. Very small partial redemptions are also subject to native-liquidity and token granularity: a redemption that yields zero atoms of both assets reverts; a last-share redemption receives all remaining entitlement.

Before public use with user capital, choose and evaluate the actual price-reference trust model, complete independent security review and remediation, test the selected deployed environment, and define monitoring and incident response. These are concrete uncompleted release gates, not implied achievements of this reference.

Original Mandate code is MIT-licensed. Dependencies retain their own licenses; see [LICENSE](LICENSE) and [DEPENDENCIES.md](DEPENDENCIES.md).
