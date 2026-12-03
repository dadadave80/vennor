# Bounded Vennor managers

The manager evaluates one vault at one observed block. Its reasons, settings and amounts are deterministic. It has no counterparty feed or model provider. The signing boundary accepts a versioned decision, an independently read snapshot, and an approval from the existing curator.

| Plugin | Rule and units |
| --- | --- |
| `recenter` | Propose a zero-sale range replacement once center drift reaches `triggerTicks`. Preserve `widthTicks` and align boundaries to the native tick grid. |
| `inventory-target` | Value both token balances at the atomic reference price. Hold inside `toleranceBps` of `targetBaseBps`; outside that band, trade toward the target subject to the sold token's atom cap. Preserve the current range. |

Common configuration binds the vault, policy hash, plugin version, authority artifact, minimum liquidity, maximum fee and action cost in token1 atoms, gross-output slippage and price band in basis points, validity in seconds, and finite wait in milliseconds. `configHashFor` computes SHA-256 over the canonical configuration, excluding the hash field itself. Unknown or incomplete configuration produces an insufficient-data decision; recording one requires a usable block cutoff. Both paired and standalone settlement can consume an issued intent.

## Integration

1. Construct `VaultReader` with a viem public client, a trusted deployment manifest, and the actual evidence classification. Call `snapshot(vault)`. The reader binds native balances, oracle observation, spot, policy, epoch and token order to a canonical block. Its deployless Solidity view uses the pinned v4 math.
2. Open `AgentStore` in a private directory. Use `plan(scope, configHash, nonce => decide(snapshot, config, nonce), planningKey)` to commit the decision, hashes, nonce reservation and status together. A stable planning key makes a repeated observation idempotent. A hold consumes no nonce.
3. Have the existing curator approve `approvalTypedData(domain, approval)` in its custody system. This separate EIP-712 message binds the vault, curator, chain, clearinghouse, exact config hash, validity and permitted action. Provide `CuratorApprovalAuthority` with a lookup into the operator-controlled, current approval and revocation registry. A decision author cannot grant itself authority by supplying a file or a hash.
4. Construct `BoundedSigner` with the reader, authority, store and custody adapter. Call `authorize(decision, snapshot)`. The signer replays the approved plugin and validates the native postconditions of a full standalone sale at minimum gross output and maximum fee. It rechecks the current block and grant before custody and before releasing a verified signature. A changed block requires a fresh observation and decision. A fresh, signed simulation from the actual funded solver is still required for the selected fill.
5. Keep the store and signing adapter behind the operator's process boundary. Share only decision or receipt evidence. An interrupted signing request remains in flight or uncertain. Reconcile its authorization ID and digest with custody before completing the stored record or cancelling the nonce. The store does not retry an uncertain wallet request automatically.

`eoaCustody` requests typed-data signing from the operator's connected wallet. For a contract curator, inject its custody-specific `Custody.sign` implementation, which must produce the signature envelope accepted by that wallet's ERC-1271 validation. The curator wallet must also use its own authorized transaction execution path to call `PairClearinghouse.cancelNonce(vault, nonce)` or `StrategyVault.setManagementPaused(true)`; the target sees the curator wallet as caller. Revocation stops future client signatures. An already issued intent remains usable within its signed bounds until it expires, its epoch changes, or its nonce is consumed or cancelled.

### Hook-referenced pairs and flows

On a pair whose vaults use the hook as their reference, the hook’s price is the pool’s own. The manager therefore centres the signed price band and `minBuyAmount` on an outside price the operator supplies, never on the hook’s read. Observe the outside price first, then take the snapshot.

- Supply `outside: { priceWad, observedAt }` on the `VaultSnapshot` (same units as `market.priceWad`, unix seconds) and `outsidePriceMaxAge` in seconds in the strategy config. There is no default age.
- The manager holds with `pool-not-open` until the hook reports `openedAt()`, and with `outside-price-missing`, `outside-price-max-age-missing`, `outside-price-after-cutoff` or `outside-price-stale` when the input is absent or too old. It holds with `reference-outside-band` when the hook’s price lies outside the band signed around the outside price.
- The vault value and the cost cap still use the hook’s price. Neither the signer nor the contracts can verify the outside price: the approved configuration bounds only its age, and its value is the operator’s word, recorded with a hash in the decision.
- Never sign a `FlowIntent` while the pool is closed. The signer requires `validAfter > openedAt`. Even so, a flow opened before any swap has moved the price after the opening rests at the creation price; the band centred on the outside price is what refuses it.
- A flow needs two curator signatures over the same struct: `FlowIntent` to rest the order and the plain `Intent` to settle the remainder. `closeFlow` revokes the second; `cancelNonce` does not.
- Send the resume with a gas margin over a fresh estimate. A resume sent at an estimate from the block of the last fill reverted one block later in the rehearsal.

External-oracle pairs ignore `outside` and `outsidePriceMaxAge`. The rehearsal `python3 script/rehearse_deployment.py --reference hook --flow-check --output <scratch>/seeded-pair.json` rests, fills, resumes and closes two flows with a synthetic outside price, and writes `seeded-pair.flow.json` beside the seed manifest. [Flow route and its limits](../docs/flow-route.md)

## Local verification

From the implementation root with pinned Foundry, Cast, Anvil and Bun available:

```sh
bun install --frozen-lockfile
(cd agents && bun run typecheck && bun test)
(cd sdk && bun run typecheck && bun test)
"$(bash script/resolve-forge.sh)" test --match-contract AgentPreflightTest
python3 agents/scripts/export-preflight.py --check
python3 script/rehearse_deployment.py --agents-check --output /tmp/vennor-seeded.json
```

The rehearsal uses separate ephemeral Anvil accounts for the curator, solver and fixture funding. It activates a seeded vault, approves a local strategy, simulates and settles its exact signed request, compares the mined balances, liquidity and charge with the preflight model, and verifies grant revocation. The sibling `.agents.json` receipt contains public hashes and reconciled amounts. The local result demonstrates software behavior with controlled assets and oracle observations.

## RFQ routing

Pass one or two signed requests to `routeOnce` with the solver address, trusted deployment manifest, and operator rules. Supply `decisionHashes[requestId]` from the signed entry in the operator's `AgentStore`. The curator signature covers the onchain intent. The stored hash also binds its queue timing and strategy configuration.

Use an operator-trusted quote adapter to authenticate venue responses and assess each route under the cost model pinned by `rules.modelDigest`. The router checks quote hashes, block identity and solver funding.

The pure selector `chooseExecution` prioritizes the earliest ready request and breaks ties by request ID. It qualifies each leg against its own standalone terms, required alternative venues and declared costs in token1 atoms. A fixed-quantity crossing requires the signed price bands to intersect at exactly the quoted reference. Missing material costs or inadequate gain on either leg disqualify the pair. `explainExecution` exposes the reasons.

Use `awaitExecution` around a callback that rereads the pending requests on each wake. A scheduler can wake early for a new peer or quote. At the matching cutoff the router requests fresh standalone terms, rechecks the common nonce and solver funding, and simulates the exact call from the solver. Preserve the submission margin and keep returned calldata private. Another executor may consume the nonce before inclusion. `reconcileNonce` reports whether the nonce is available or consumed. A settlement receipt or cancellation event identifies the cause.

### Hackathon mock operators

The local RFQ demo runs two fictional curators using separate Anvil accounts. **Arrakish Treasury** targets 45% of vault value in the base asset and sells base from the opening inventory. **KeyPebble Capital** targets 55% and buys base. Both use the inventory-target strategy with a one-percentage-point tolerance. Each signs only for its own vault. The solver fills the unmatched inventory. A later request exercises the ten-second matching deadline and standalone fallback.

Run the controlled rehearsal from the implementation root:

```sh
python3 script/rehearse_deployment.py --rfq-check --output /tmp/vennor-routing.json
```

The sibling `.rfq.json` identifies both mock operators, their vaults, curator addresses and signed configuration hashes. It records the partial cross, bounded wait, standalone fill and nonce reconciliation. The fixture offers team-operated synthetic terms with a 15 basis point residual spread and assumes sponsored network costs. The rehearsal verifies solver balances, allowances and settlement on ephemeral Anvil.

### Funded treasury buyback

Run the buyback from the implementation root.

```sh
python3 script/rehearse_deployment.py --buyback-check --output /tmp/vennor-buyback.json
```

Arrakish Treasury authorizes its vault to sell one test WETH. A funded fallback desk offers 1,997 test USDC. A separate treasury buyer has an all-in budget of 2,004 and an illustrative outside purchase cost of 2,005. Its first bid of 2,003 fails the budget once gas is included. At 1,999 the vault improves on its executable fallback by 2 USDC, and the buyer improves on its modeled outside cost even at its transaction gas limit. The treasury pays gas in native ETH. A fixed fixture conversion of 2,000 USDC per ETH expresses that cost in quote units.

The sibling `.buyback.json` records the signed minimum, expiration, simulated fallback, initial and revised terms, mined transaction and both parties’ economics. The clearinghouse enforces the curator’s signed deadline and bounds. The treasury’s local decision checks the outside cost and budget before sending exact calldata with a fixed gas limit and gas price. The rehearsal tests expiry in the EVM and reconciles the actual token transfers, treasury gas debit and vault settlement events. All accounts are fixture-controlled. Neither the outside price nor the fallback constitutes an external market observation.

## Keeper

`scripts/keeper.ts` keeps the public demo usable without anyone present. `.github/workflows/keeper.yml` runs it every 5 minutes. Each run is one idempotent pass (`keeperTick` in `src/keeper.ts`) with the trading vaults' curator key:

1. It keeps a flow resting on vault A. The flow uses the shared recipe (`keeperRecipe` in `sdk/src/keeper-recipe.ts`, mirrored by `DemoLifecycle`): sell 2 tokens for one hour, nonce equal to `validAfter`, inside a band that follows the price. The band's centre is the reference price when the flow opens, rounded down to 0.0001. The band is the centre ± 0.5%, and the minimum output is 99.5% of the sale's value at the centre. An order can therefore rest at any price inside the position range. Fills happen off the pool curve and take only the swaps on the order's own side, so the side is the token that is rich: token0 when the reference tick is above 0, token1 at or below it. The order absorbs the buyers who push the price further from 1 and leaves the curve to the trades that bring it back. One rule comes first: a token whose idle ERC-20 balance is worth more than 20% of the vault is sold whatever the price, so idle inventory never climbs to `maxIdleBps`. The centre is not stored on chain, so the keeper rebuilds the intent of an open flow from the vault's flow record (side, size, deadline and the reference at the open), trying each centre that reference allows, nearest first. It needs no database. A flow with less than 5 minutes left, one with nothing left to fill (sold out, or paused and resumed: the pause withdraws the hook's allowance and resuming does not restore it), or one whose signed band the reference has left is closed, and the new flow, centred on the current price, opens after `minRebalanceInterval`. It waits for that in the same run when the wait is at most 2 minutes, and otherwise leaves the open to the next run.
2. It holds, closing any flow and failing the run, in two cases: the pool spot is more than `maxSpotDeviation` ticks from the reference, which clears within minutes because the reference follows the spot at one tick a second; or the reference is outside the vault's position range. It never pauses. Flows resume on the first run after the hold clears. If the price stays outside the position range, the operator moves it back (see "Price stuck outside the position range" in [docs/DEMO-REDEPLOY.md](../docs/DEMO-REDEPLOY.md#keeper)). It also fails the run when idle inventory comes within 500 bps of `maxIdleBps`, which calls for a curator rebalance before every new flow reverts `InventoryLimitExceeded`.
3. It sends itself 0 ETH when it has sent nothing for 30 minutes. This keeps the app's keeper check green. That check is `readKeeper` in `web/lib/pair-observer.ts`: the latest transaction from the keeper on Blockscout must be under 90 minutes old, and its balance at least 0.005 ETH. A lower balance fails the run.
4. It signs the resting flow as a `vennor-rfq/1` and posts it to the app relay as a public request. The create key is stable, so every run gets the same room back. When the vault's `remainingBudgetQuote` is below the keeper's signed action cost (0.025 token1), no solver can settle, so the run reports "solver budget exhausted", skips publishing and exits 1. The budget never refills. It goes down by the cost each settlement charges, and an LP withdrawal shrinks it in proportion to the shares redeemed (subscriptions never add to it). A settlement is marked at the reference inside the signed band, so a quote at the floor costs at most about 1% of the notional: 0.02 near a price of 1 and 0.0226 at the edge of the position range (tick 1200, price 1.1275). The signed cap of 0.025 bounds any settlement. At 96 settlements a day for a year, that is at most 0.025 × 96 × 365 = 876 of the 1,000 budget (about 701 at 0.02), before any withdrawal.
5. It awards the best quote that passes the checks the solver desk repeats after the award: signature, remainder, minimum output, action cost, and at least 2 minutes left. The quote must also have been seen at least `KEEPER_AWARD_GRACE_SECONDS` earlier, by default 240, which in practice means an earlier run. Sightings persist in `KEEPER_STATE_FILE`, which the workflow keeps in the Actions cache.

Chain work comes first. A relay outage is reported as a failed run, but it never stops the flow from resting. Every transaction is simulated before it is sent.

| Variable | Meaning |
| --- | --- |
| `KEEPER_PRIVATE_KEY` | Curator key of the trading pair. It must match the manifest's `keeper`. If unset, the run is skipped with exit 0 |
| `UNICHAIN_SEPOLIA_RPC_URL` | Read and send RPC. Defaults to `https://sepolia.unichain.org` for chain 1301 |
| `KEEPER_RELAY_URL` | App base URL. Defaults to `https://usevennor.vercel.app` |
| `KEEPER_MANIFEST` | Trading manifest. Defaults to the bundled `deployments/1301/flow-workspace.json`. A manifest without `keeper` is skipped with exit 0. As in the web app, only the bundled manifest reads Blockscout |
| `KEEPER_STATE_FILE` | JSON file of first-seen quote times. Defaults to a file in the system temp directory |
| `KEEPER_CREATE_KEY` | Optional 64-hex relay create key. By default it is derived from a signature by the keeper key |
| `KEEPER_AWARD_GRACE_SECONDS` | Minimum age of a quote before it can win. Default 240 |

`bun agents/scripts/keeper.ts --dry-run` prints what the pass would do. It never signs or sends, and it needs no key. The run exits 1 with the reason on any problem. Turning the keeper on is covered in [docs/DEMO-REDEPLOY.md](../docs/DEMO-REDEPLOY.md#keeper).

## Local receipt service

Start the service from the implementation root with a trusted deployment manifest and a dedicated index database. An optional fourth argument names an existing operator database. The service opens that database read-only and exposes request IDs, digest, nonce, timing and authorization status.

```sh
bun agents/scripts/serve-receipts.ts "$RPC_URL" "$DEPLOYMENT_JSON" /tmp/vennor-index.sqlite
curl 'http://127.0.0.1:8787/v1/receipts?limit=10'
```

| GET endpoint | Result |
| --- | --- |
| `/v1/deployment` | Verified contract identities, deployment anchor, source revision, build and token order |
| `/v1/vaults`, `/v1/vaults/:address` | Mandates and last indexed vault activity |
| `/v1/requests` | Canonical nonce outcomes and, when configured, a separate page of operator requests |
| `/v1/requests/:vault/:nonce`, `/v1/requests/:requestId` | Onchain disposition or operator record with digest correlation |
| `/v1/receipts`, `/v1/receipts/:transactionHash` | Versioned transaction evidence and confirmation depth |

List requests and receipts accept `limit` (1–100) and `offset`. Each response includes the indexed cursor and sync state. If polling fails, the service labels its last indexed data stale. The service binds to IPv4 loopback. Set `VENNOR_RECEIPT_PORT` to change the port and `VENNOR_INDEX_CONFIRMATIONS` to change the default depth of two blocks. Use a separate index file for another deployment or confirmation policy.

A transaction-hash lookup returns HTTP 202 for a known pending direct vault or clearinghouse transaction, or for one mined above the indexed head. Unknown hashes return 404. Mined receipts report confirmation depth separately from evidence quality. A fully reconciled settlement ties both vault balances, the signed range, liquidity, fee, charged cost, budget and matching transfers to that transaction. Missing session logs, inner-call data or historical state leave explicit gaps. A redemption provides the emitted shares and payouts, while its unobserved post-state stays unknown. Use pinned contract reads for current custody state.

To reproduce the mined same-block case, run:

```sh
python3 script/rehearse_deployment.py --index-check --output /tmp/vennor-index-demo.json
```

The sibling `.index.json` contains the served paired and standalone receipts, cancellation, LP exit and a separate end-of-block balance observation.
