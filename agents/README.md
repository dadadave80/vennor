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

Run the controlled rehearsal from the implementation root:

```sh
python3 scripts/rehearse_deployment.py --rfq-check --output /tmp/vennor-routing.json
```

The sibling `.rfq.json` records the partial cross, bounded wait, standalone fill and nonce reconciliation. The fixture offers team-operated synthetic terms with a 15 basis point residual spread and assumes sponsored network costs. The rehearsal verifies solver balances, allowances and settlement on ephemeral Anvil.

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
