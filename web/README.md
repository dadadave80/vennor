# Vennor evidence console

A local Next.js interface for the generated Vennor receipt. It never connects a wallet, signs an intent or sends a transaction. All values are recorded evidence; missing or invalid evidence remains visibly pending/unavailable.

## Run

From the repository root, after dependencies have been installed:

```bash
cd web
../tooling/bun install --frozen-lockfile
../tooling/bun run dev
```

Open `http://localhost:3000`. The server binds to `0.0.0.0` for the workspace preview. Do not expose a development server publicly without a separate deployment review.

Validation:

```bash
../tooling/bun run typecheck
../tooling/bun test tests/evidence.test.ts
../tooling/bun run build
```

The installed package versions and exact resolved dependencies are recorded in `package.json` and the workspace lockfile `../bun.lock`. DM Sans is bundled locally; the interface requires no external font service.

## Evidence contract

The implementation owner generates `evidence/run.json` at the repository root, then copies the verified JSON to `web/public/evidence.json`. The UI fetches the public file without caching. The refresh control reloads the file; the receipt button downloads that same file.

The version-1 schema is defined and validated in `lib/evidence.ts`. Currency amounts must be decimal integer strings, preserving precision with `BigInt`. WETH uses 18 decimals and USDC uses 6. Ticks must be safe integer numbers. Missing quantities display an em dash, never zero. Unknown schema versions or invalid numeric formats invalidate the record and display an error.

Native run fields are `schemaVersion`, `generatedAt`, `sourceRevision`, `evidenceLevel`, optional `summary`, `scenarios`, `gates` and `limitations`. Each scenario carries its own actual execution result and vault states. Do not fill any field with intended or illustrative output.

The current local fixtures use exact-transfer mock assets assigned WETH18/token0 and USDC6/token1 metadata, plus a controlled oracle. They are not organic funds or deployed WETH/USDC contracts. Asset rows report each vault's **total entitlement**, including idle assets, native-position principal and accrued fees, rather than only its wallet balance. Set `tokenScope` to `total-vault-entitlement` in the generated record. A real deployment must check sorted currency addresses and adapt labels/decimals accordingly.

For the controlled comparison, both scenarios need the same nonempty `comparisonGroup`. Their opening assets, reference quote and target ranges must match. This is a sanity check of the supplied manifest, not independent proof of identical calldata or objectives. The underlying test must establish comparability.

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
