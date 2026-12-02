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

External-oracle pairs ignore `outside` and `outsidePriceMaxAge`. The rehearsal `python3 scripts/rehearse_deployment.py --reference hook --flow-check --output <scratch>/seeded-pair.json` rests, fills, resumes and closes two flows with a synthetic outside price, and writes `seeded-pair.flow.json` beside the seed manifest. [Flow route and its limits](../docs/flow-route.md)

## Local verification

From the implementation root with pinned Foundry, Cast, Anvil and Bun available:

```sh
bun install --frozen-lockfile
(cd agents && bun run typecheck && bun test)
(cd sdk && bun run typecheck && bun test)
"$(bash scripts/resolve-forge.sh)" test --match-contract AgentPreflightTest
python3 agents/scripts/export-preflight.py --check
python3 scripts/rehearse_deployment.py --agents-check --output /tmp/vennor-seeded.json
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
python3 scripts/rehearse_deployment.py --rfq-check --output /tmp/vennor-routing.json
```

The sibling `.rfq.json` identifies both mock operators, their vaults, curator addresses and signed configuration hashes. It records the partial cross, bounded wait, standalone fill and nonce reconciliation. The fixture offers team-operated synthetic terms with a 15 basis point residual spread and assumes sponsored network costs. The rehearsal verifies solver balances, allowances and settlement on ephemeral Anvil.

### Funded treasury buyback

Run the buyback from the implementation root.

```sh
python3 scripts/rehearse_deployment.py --buyback-check --output /tmp/vennor-buyback.json
```

Arrakish Treasury authorizes its vault to sell one test WETH. A funded fallback desk offers 1,997 test USDC. A separate treasury buyer has an all-in budget of 2,004 and an illustrative outside purchase cost of 2,005. Its first bid of 2,003 fails the budget once gas is included. At 1,999 the vault improves on its executable fallback by 2 USDC, and the buyer improves on its modeled outside cost even at its transaction gas limit. The treasury pays gas in native ETH. A fixed fixture conversion of 2,000 USDC per ETH expresses that cost in quote units.

The sibling `.buyback.json` records the signed minimum, expiration, simulated fallback, initial and revised terms, mined transaction and both parties’ economics. The clearinghouse enforces the curator’s signed deadline and bounds. The treasury’s local decision checks the outside cost and budget before sending exact calldata with a fixed gas limit and gas price. The rehearsal tests expiry in the EVM and reconciles the actual token transfers, treasury gas debit and vault settlement events. All accounts are fixture-controlled. Neither the outside price nor the fallback constitutes an external market observation.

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
python3 scripts/rehearse_deployment.py --index-check --output /tmp/vennor-index-demo.json
```

The sibling `.index.json` contains the served paired and standalone receipts, cancellation, LP exit and a separate end-of-block balance observation.
