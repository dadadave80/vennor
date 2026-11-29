# Vennor

**Independent strategies. Coordinated liquidity.**

Vennor is a bounded UHI11 reference project for Active Management & Curation. Each curator signs an exact range and inventory transition for its own vault. Compatible inventory is crossed internally; the submitting solver supplies the residual. Native liquidity positions are removed and installed through canonical Uniswap v4. Each vault independently enforces its outcome and management spending allowance.

Vennor starts from the preserved Mandate reference. The original source archive, historical revisions and receipts are identified in the handoff’s source provenance.

## UHI11 reviewer guide

A liquidity operator can run one of two vaults in a shared v4 pool. When the curators want opposite inventory changes, a solver can cross the overlap and fund the residual. Either curator can authorize a standalone transition. Each LP can redeem both assets in kind.

**Watch the trade-off.** In the controlled opposing-flow benchmark, crossing 0.8 WETH cut gross external inventory from 1.8 to 0.2 WETH-equivalent. It reduced the two vaults’ total charged cost by 9.60 fixture USDC and used 3,641 additional clearinghouse call-gas units. With same-direction flow, external inventory and both vault charges stayed the same, and matching added 68 call gas. In the separate synthetic request hour, none of seven eligible requests matched. [Benchmark](evidence/runs/vennor-solar-release/release.md) · [Economic study](research/results/report.md)

| Reviewer question | Open |
| --- | --- |
| What can I see in 90 seconds or three minutes? | [Timed demo and replay commands](docs/demo-script.md) |
| What actually executed, where, and at which revision? | [Submission evidence and G1–G12](reports/submission-evidence.md) · [Deployment receipts and replay](docs/DEPLOYMENT.md) |
| Could a manager use this with their existing route and limits? | [Operator case and four questions](docs/operator-evaluation.md) · [Review status](research/operator-reviews/) |
| How does this differ from existing liquidity automation and matching? | [Competitive case](docs/competitive-case.md) |
| What future work could a grant pay for? | [Grant proposal](docs/grant-proposal.md) · [Unsent peer-review invitations](docs/outreach-drafts.md) |

The public Unichain Sepolia demo has ten mined transactions and eleven Sourcify-verified contract instances. The complete settlement and exit lifecycle also runs on Anvil and a fixed-block fork. [Public deployment](docs/TESTNET.md) The operator case is ready for review. The project has recorded zero external operator reviews or independent team integrations. The Foundation’s Open Grants tooling route requires actual use by multiple independent teams, so the grant draft is on hold. [Current eligibility criteria](https://uniswap.notion.site/UF-Open-Grants-Eligibility-Criteria-3275073cd08a80b599a9f5b9687b158b)

## Start with the evidence

Run `bash scripts/verify.sh`. Each invocation allocates a fresh directory under `evidence/runs/` and prints the path to its schema-2 manifest. Open the adjacent `review.html` offline or read `release.md`. The evidence console serves the same manifest bytes. The original schema-1 [local run](evidence/run.json) remains available as historical evidence.

The Foundry project uses the official Uniswap v4 template at `1fbf955`. Its Counter example, position-manager utilities, scripts, and dependency lock live at the project root. Vennor’s factory tests use the template’s PoolManager fixture. To compare the two paths, run `forge test --match-contract '^(CounterTest|EasyPosmTest|FactoryTest)$'` after bootstrap. The operator script, `DeployVennor is BaseScript`, mines the hook address, broadcasts the atomic pair creation and checks the seeded vaults. [Scaffold and compiler pins](DEPENDENCIES.md) · [Deployment and replay](docs/DEPLOYMENT.md)

The final release run uses frozen source revision `0d63496`. [Offline review](evidence/runs/vennor-solar-release/review.html) · [Execution report](evidence/runs/vennor-solar-release/release.md) · [Run manifest](evidence/runs/vennor-solar-release/run.json). To regenerate this HTML, pass its run manifest to `scripts/export_review.py --manifest` and its destination to `--output`.

The run records four paired benchmarks and one standalone benchmark against canonical v4 core, controlled tokens, a controlled oracle and synthetic residual quotes. Each receipt identifies the producing test, fixture contracts, settlement events and reconciled token movements. Gas covers the clearinghouse call. Network fees and public transaction identities are unavailable for these in-process executions.

## Reproduce

Requirements: git, Python 3.10+, Foundry v1.10.1 and Bun 1.4.5 on PATH. Exact pins and verified binary hashes are in [DEPENDENCIES.md](DEPENDENCIES.md).

```sh
bash scripts/bootstrap.sh
bun install --frozen-lockfile
bash scripts/verify.sh
```

Set `VENNOR_FORGE` to select a Foundry executable. Resolution falls back to `MANDATE_FORGE`, executable `tooling/forge`, then `forge` on PATH. For a focused test, run `"$(bash scripts/resolve-forge.sh)" test --match-path test/VennorDomain.t.sol -vv`. Builds use Solar 0.3.1 and target Cancun. Dependency bootstrap fetches canonical v4 and its pinned submodules. The source archive does not contain private keys, node modules or tool binaries.

The evidence runner uses the pinned Solar 0.3.1 binary offline. It fingerprints source, configuration, lockfiles, frozen inputs and dependencies before and after execution. Forge starts from a fresh temporary workspace. Command output, exit status, artifact hashes and the randomized invariant histories stay in the run directory. A failed run retains its diagnostics. Use `bash scripts/verify.sh --run-id NAME` to assign a new directory name. Reusing an existing name fails.

### Run a bounded strategy client

The `@vennor/agents` workspace provides deterministic range-recenter and inventory-target clients, a nonce store, and an existing-curator signing adapter. The RFQ router screens each vault’s benefit independently and refreshes standalone terms when the matching window closes. The local rehearsals compare the selected routes with mined settlements. [Integration, authorization and reproduction](agents/README.md)

### Use the connected vault workspace

The web app keeps recorded execution available without a wallet. Its connected workspace supports proportional deposits, in-kind withdrawals, curator signing and settlement from a separately funded solver account. [Run the connected journeys and local rehearsals](web/README.md)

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

### Reproduce the causal execution study

Run `python3 -m model.study --check` to replay the frozen synthetic request tape, validate the study envelopes against the SDK and verify the published artifacts byte for byte. The report follows all eligible economic requests through matching, standalone execution, cancellation or cutoff. It includes the original no-match hour and a separate fixed-price diagnostic. [Economic report](research/results/report.md) · [Inputs and reproduction](model/README.md#causal-execution-study)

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

The deployment script stages three helpers and their factory as four ordinary CREATE transactions. The factory address depends on the staging account’s nonce. Two separate ERC-20 approvals fund the later `createPair` call. Only that final call is atomic across both vaults. A reverted call leaves the earlier staging transactions and payer approvals on chain.

The [size report](evidence/deployment-sizes.json) includes each contract’s constructor arguments. To regenerate it, run `python3 scripts/deployment_sizes.py` after building.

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

The home page displays recorded evidence without a wallet. The separate [connected workspace](web/README.md) verifies a local deployment before offering LP and curator actions.

## Contract responsibilities

| Component | Responsibility |
|---|---|
| `StrategyVault` | Own one native position, account for proportional shares and fees, enforce an immutable mandate and a non-refilling spending allowance, and allow in-kind exits. |
| `VennorHook` | Authenticate registered native liquidity mutations at the pool boundary, including activation, rebalance, fee collection and exit. Hook data alone grants no permission. |
| `PairClearinghouse` | Verify signed intents, consume per-vault nonces and settle one or two positions inside one PoolManager unlock. |
| `CrossingMath` | Calculate maximal affordable integer crossing with assigned rounding, including uint256 boundary cases. |
| `IReferenceOracle` | Supply a common atomic-unit quote, reference tick and timestamp. Tests use a controlled fixture; selecting a production adapter remains a release gate. |

The hook and clearinghouse have different addresses. Each vault calls `modifyLiquidity` as itself, so native positions remain separately owned even at identical tick ranges. Every native mutation arms an exact short-lived context, which the hook validates. The clearinghouse receives no arbitrary-call authority or standing approval over vault assets.

## Lifecycle and authorization

The factory binds one PoolManager, ordered token pair, oracle and set of deployment helpers. The payer supplies both seed baskets. One `createPair` transaction deploys the four child contracts, seals the registry, initializes the native pool and mints exactly `1e18` shares in each vault to its specified receiver. A failure in either seed reverts the entire transaction. Phase remains Setup until activation after the subscription window.

A donation sent to the factory before creation stays there. A donation sent to a predicted vault address belongs to that vault’s first shareholder. The `VaultSeeded` event records each token’s seed and preexisting balance separately.

The two vaults, their managers and their mandates are immutable for this reference deployment. Bootstrap registers exactly those vaults and seals the hook. Depositors subscribe in both assets during a fixed setup window. The first subscription creates the fixed seed share supply; later setup subscriptions preserve the existing asset ratio. Deposits close before activation. Shares are a two-asset proportional claim, not an ERC-4626 interface.

Each curator signs the vault, pool, mandate hash, expected position epoch, nonce, validity window, replacement ticks, sell asset/quantity, gross minimum output, minimum liquidity, maximum cost, maximum explicit fee, and acceptable reference-price interval. The EIP-712 domain is `VennorClearinghouse`, version `1`, and binds the chain and clearinghouse address. Shares use `Vennor Vault Share` / `vVNR`. A partial exit changes the epoch, invalidating an old signed position state. Curators can cancel individual nonces.

One signature permits paired or standalone execution within the same limits. A routing preference is advisory. With `executeSingle`, the solver supplies the entire bought amount, the selected vault installs its new range and the clearinghouse emits `VaultSettled` and `SingleSettled`. The peer can be paused or closed. Either route consumes the same nonce on success.

A paired batch collects fees, removes both old ranges, crosses compatible assets, fills each residual and installs both new ranges. The operation reverts atomically if either vault fails. A successful result consumes both nonces; an unsuccessful result consumes neither.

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

## Scope and release boundaries

The implementation is deliberately two vaults, one static-fee native pool and one range per vault. Tokens must transfer exact amounts; rebasing, transfer-tax and native currency assets are unsupported. The reference fixture has a trusted price feed and a solver with inventory. There is no automatic keeper, public solver market, production price adapter or continuously open deposit vault in this build.

The sample sorts test-token addresses and assigns WETH's 18 decimals to currency0 and USDC's 6 decimals to currency1. Real deployment addresses can have the opposite order. Resolve actual address ordering, decimals, atomic quote and quote-denominated mandate caps before using a deployment configuration; do not blindly reuse the sample's `2e9` price. Very small partial redemptions are also subject to native-liquidity and token granularity: a redemption that yields zero atoms of both assets reverts; a last-share redemption receives all remaining entitlement.

Before public use with user capital, choose and evaluate the actual price-reference trust model, complete independent security review and remediation, test the selected deployed environment, and define monitoring and incident response. These are concrete uncompleted release gates, not implied achievements of this reference.

Original Mandate code is MIT-licensed. Dependencies retain their own licenses; see [LICENSE](LICENSE) and [DEPENDENCIES.md](DEPENDENCIES.md).
