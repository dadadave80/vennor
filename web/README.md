# Vennor web app

The home page explores recorded execution without a wallet. Open **Vault workspace** to verify the configured deployment against an injected Ethereum wallet, subscribe, withdraw, review a curator instruction or act as its solver.

## Run locally

From the implementation root, install the locked dependencies and start a disposable seeded chain with the pinned Foundry tools:

```sh
bun install --frozen-lockfile
python3 scripts/rehearse_deployment.py --keep-alive --output /tmp/vennor-workspace.json
```

Keep that process running. Use its printed loopback RPC URL in the wallet (chain 31337). In a second terminal start the app:

```sh
cd web
VENNOR_WEB_DEPLOYMENT=/tmp/vennor-workspace.json bun run dev
```

Open `http://127.0.0.1:3000/workspace`. Without an override, the app selects the bundled local manifest and checks its chain, deployment block and contract identities before enabling wallet actions. Stopping the rehearsal discards its chain.

For indexed receipts and strategy reasons, run the [local receipt service](../agents/README.md#local-receipt-service) with the same RPC and manifest, and provide `VENNOR_RECEIPT_SERVICE=http://127.0.0.1:8787` to Next.js. The service accepts an optional private operator database, opened read-only. The Activity tab identifies an absent feed or stale index. Direct contract actions work independently of indexing.

The LP signs individual token approvals to the selected vault. The curator separately reviews, signs, then delivers the instruction to a private solver desk in the same tab. Switching wallet accounts retains this inbox. Reloading clears it. The named solver reviews one standalone or two compatible requests, approves its own exact residual inventory and submits the simulated clearinghouse call. This desk uses a 15 bps residual spread and zero explicit fee. Its quotes are local demonstration terms.

## Verify

```sh
(cd web && bun run typecheck && bun test && bun run build)
python3 scripts/rehearse_deployment.py --workspace-check --output /tmp/vennor-journeys.json
```

The adjacent `.workspace.json` records the mined LP, curator and solver outcomes. For the desktop and mobile browser rehearsal, start the production web server and receipt service with the same fresh seeded Anvil described above. Run `bun web/scripts/review-browser.mjs APP_URL RPC_URL MANIFEST OUTPUT_JSON` with Playwright and Chromium available. `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` select local installations. The runner uses a private browser profile, an injected Anvil-only test wallet and a snapshot that it restores on completion.

## Evidence contract

The verification runner assembles `evidence/runs/<run-id>/run.json`. The portable HTML embeds those exact bytes, and the exporter publishes the same bytes to `web/public/evidence.json`. The preserved schema-1 historical run is in `evidence/run.json`. The UI fetches the public file without caching. The refresh control reloads the file; the receipt button downloads that same file.

Schema versions 1 and 2 are validated in `lib/evidence.ts`. Currency amounts must be decimal integer strings, preserving precision with `BigInt`. WETH uses 18 decimals and USDC uses 6. Ticks must be safe integer numbers. Missing quantities display an em dash, never zero. Unknown schema versions or invalid numeric formats invalidate the record and display an error.

Native run fields are `schemaVersion`, `generatedAt`, `sourceRevision`, `evidenceLevel`, optional `summary`, `scenarios`, `gates` and `limitations`. Each scenario carries its own actual execution result and vault states. Do not fill any field with intended or illustrative output.

The current local fixtures use exact-transfer mock assets assigned WETH18/token0 and USDC6/token1 metadata, plus a controlled oracle. They are not organic funds or deployed WETH/USDC contracts. Asset rows report each vault's **total entitlement**, including idle assets, native-position principal and accrued fees, rather than only its wallet balance. Set `tokenScope` to `total-vault-entitlement` in the generated record. A real deployment must check sorted currency addresses and adapt labels/decimals accordingly.

Controlled comparisons match the opening-state commitment, both signed intent commitments, opening balances and ranges, target ranges, reference and gross requested quantity. The exact archived manifest is recognized by SHA-256. Its controlled cases share a fresh setup and identical signed objectives in the published Foundry benchmark. New benchmark runs emit the commitments directly. A failed or incomplete run remains available for inspection.

Optional `independentComparisons` entries contain an SDK `LegComparison` in `leg` and `selectedBranch` / `alternativeBranch`. Each branch records the common pre-decision `startState` digest and `startAt` time, artifacts for `liquidityHistory`, `feeOwnershipHistory` and `opportunitySet`, and execution-ordered `steps`. Each step records `requestId`, `objectiveDigest`, `readyAt`, `decidedAt`, `executedAt`, `quoteAvailableAt`, `beforeState` and `afterState`. A discontinuity needs an `interveningHistory` artifact binding the previous and next states. Multiple steps require an `orderSensitivity` artifact. Timestamps use UTC millisecond precision. The explorer recalculates the signed per-operator gain at the common mark, requires all four SDK cost kinds on both branches, and keeps embedded and sponsor-paid charges out of the operator’s additional costs. An incomplete comparison shows its missing inputs and a null gain.

The recorded receipt selector also reads the public Task 8 rehearsal from `evidence/index-rehearsal.json`. Its download is available at `/recordings/index-rehearsal`. These receipts contain transaction-local observations for the paired executions, standalone executions, withdrawal and cancellation.

`externalSold0` and `externalSold1` are distinct amounts of tokens sold externally. The aggregate comparison uses the separately supplied `externalBaseEquivalent0`, not token0 sales alone. `grossRequestedBase0` can preserve the shared intended gross quantity. The displayed reduction is a mechanical quantity comparison, never a yield or net-saving claim.

Set `gasScope` to `clearinghouse-call-execution-only` for `gasleft()` measurements around execution; the UI labels this **EVM call gas** and discloses excluded intrinsic/calldata cost. Use `transaction-receipt` only for an actual full transaction receipt. A missing scope is visibly unconfirmed.

Useful optional fields include `beforeLower`/`beforeUpper`, scenario `detail`, scenario `test`, and gate `detail`/`test`. Unknown additional fields are ignored. Receipt download preserves the complete original file, including fields not displayed.

## Meaningful interactions

- Switch between Transition, Comparison and Guarantees.
- Select an actual recorded scenario; inspect each vault's before/after assets and position.
- Select transition stages to examine the lifecycle explanation.
- Compare crossing-enabled and crossing-disabled runs; incompatible pairings do not receive a saving headline.
- Filter checks by status and expand a check to inspect its test reference and scope.
- Reload or download the actual evidence file.

## Design and verification

The design uses an off-white canvas, forest text, sage borders, one native-position panel and an unboxed provenance rail. Vault B has a terracotta accent. All UI and data text is semantic HTML, not a raster screenshot. No fabricated activity feed, wallet balance or deployment badge is included.

The visual concept and QA ledger are under `design/`. See the final ledger for the actual browser, viewport, interaction checks and any intentional deviations. Do not treat a successful build as a substitute for visual QA.
