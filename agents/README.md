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
