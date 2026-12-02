# Vennor web app

The home page opens on the Split V sculpture. Choose **Follow one rebalance** to follow a recorded order from the curator to the trader, solver and LP. **Evidence console** opens the underlying records at `/evidence`. **Quote review** compares private operator inputs in the browser. **Vault workspace** verifies the configured contracts through a connected Ethereum wallet for LP, curator, trader and solver operations. The home page also shows the real-data flow-coverage study from `public/flow-coverage.json`, with its scope and caveats.

The landing page and its JSON downloads use the same two bundled recordings in `app/recordings/request-hour/` and `app/recordings/solver-charge/`. Their figures come from the [archived study results](https://github.com/dadadave80/vennor/tree/be20f7828282b8d44e39c2177782644e1b205ffa/research/results). The public flow-coverage export links to the original study in its `source.study` field.

## Public deployment

[Vennor](https://usevennor.vercel.app) serves the recorded evidence and operator scenarios without a wallet. The workspace defaults to the December flow pair on Unichain Sepolia (chain 1301). Anyone can inspect both vaults and the trading gate without connecting. The observer and wallet independently verify the [workspace manifest](../deployments/1301/flow-workspace.json), including its deployment anchor, runtime hashes, pool and signing domain. Public observer data comes from one canonical block. On RPC failure the page offers the recorded replay. The test currencies VDB and VDA carry no fiat valuation.

Set the server-only `VENNOR_READ_RPC_URL` to use a dedicated RPC that supports canonical block-hash contract reads. The default is the official Sepolia RPC for chain 1301. Rebuild the manifest from the committed public deployment evidence with `bun sdk/scripts/export-sepolia-workspace.ts` from the implementation root.

The Vercel project is `usevennor`, with the Next.js root directory set to `web` and files outside that directory enabled. Run `vercel deploy --prod` from the linked implementation root. Its `.vercelignore` includes the app, shared SDK, workspace manifests and public rehearsal data. The install command is `bun install --frozen-lockfile`.

## Replay and private operator review

The [public replay](https://usevennor.vercel.app/replay) compares two controlled benchmark recordings for each order direction. Each of the four views has its own URL, social preview and downloadable SVG card. Token quantities, per-vault charges and clearinghouse call gas come from the [benchmark packaged with the replay](https://usevennor.vercel.app/recordings/replay-benchmark). Both comparison routes are paired batches.

For a read-only operator pilot, start with [Find historical overlap](https://usevennor.vercel.app/review#overlap). Each manager can fill in one WETH/USDC request template with a vault alias, v4 pool ID, side, size, price limit, ready time and cutoff. The browser intersects the two sets of time and price limits. Several candidate rows can refer to the same request. Open a [quote review](https://usevennor.vercel.app/review) when there are contemporaneous prices for a specific full-size trade, including the separate routes each side could have taken. “My quotes” starts a blank draft. Exporting a review saves the inputs and calculated decision locally. Opening it recalculates from the inputs.

To exercise the public screens with synthetic files, run `bun web/scripts/review-public.mjs http://127.0.0.1:3000` from the implementation root against a production build. It also accepts `https://usevennor.vercel.app`. Set `PLAYWRIGHT_MODULE` for a local Playwright installation, `CHROMIUM_PATH` for Chromium or `WEBKIT_PATH` for WebKit.

## Run locally

From the implementation root, install the locked dependencies and start a disposable seeded chain with the pinned Foundry tools:

```sh
bun install --frozen-lockfile
python3 scripts/rehearse_deployment.py --keep-alive --output /tmp/vennor-workspace.json
```

Keep that process running. Use its printed loopback RPC URL in the wallet (chain 31337) and as `VENNOR_READ_RPC_URL` below. In a second terminal start the app:

```sh
cd web
VENNOR_WEB_DEPLOYMENT=/tmp/vennor-workspace.json VENNOR_READ_RPC_URL=http://127.0.0.1:PORT bun run dev
```

Open `http://127.0.0.1:3000/workspace`. Replace `PORT` with the port printed by the rehearsal. The server selects the local manifest only when explicitly configured. The wallet checks its chain, deployment block and contract identities before enabling actions. Stopping the rehearsal discards its chain.

For indexed receipts and strategy reasons, run the [local receipt service](../agents/README.md#local-receipt-service) with the same RPC and manifest, and provide `VENNOR_RECEIPT_SERVICE=http://127.0.0.1:8787` to Next.js. The service accepts an optional private operator database, opened read-only. The Activity tab identifies an absent feed or stale index. Direct contract actions work independently of indexing.

The LP signs individual token approvals to the selected vault. The curator separately reviews, signs, then delivers the instruction to a private solver desk in the same tab. Switching wallet accounts retains this inbox. Reloading clears it. The named solver reviews one standalone or two compatible requests, approves its own exact residual inventory and submits the simulated clearinghouse call. This desk uses a 15 bps residual spread and zero explicit fee. Its quotes are local demonstration terms.

## Operator pilot

Start the web app with `cd web && bun run dev` from the implementation root. Open [the operator pilot](http://127.0.0.1:3000/pilot). The three scenarios work without a wallet.

- **Rebalance and buyback.** Start with the local receipt’s one-WETH order. Compare both sides against their own alternatives, request a bid that splits the available surplus, and record a decision. Each of the three simulated orders has its own deadline and draws from one 6,000 USDC session budget. Simulated fills reserve the displayed gas cap. The separate [mined Anvil receipt](../evidence/buyback-rehearsal.json) records a 1,999 USDC transfer and the gas actually paid. The treasury enforces its budget before sending its own transaction. The signed curator deadline is enforced by the clearinghouse.
- **Depth target.** Set a two-sided price-impact limit. The synthetic hour has ten unobserved minutes. Import a [pool observation file](public/pilot-depth-example.json) to run the calculation privately in your browser. Each sorted, non-overlapping interval supplies both impacts at the declared size. Supply an optional `managementCharges` object with `usdcAtoms` (a decimal string, six decimals per USDC) and `source` (a receipt or accounting reference for that window). Without it, the desk reports cost as unknown. The operator supplies the observations and supporting evidence.
- **LP cash exit.** Compare two expiring mock conversion offers for the entire WETH entitlement with immediately selling the same amount after redemption. Increase the cash minimum or advance the clock to see when the existing in-kind exit is preferable.

To reproduce the separate funded fill, run `python3 scripts/rehearse_deployment.py --buyback-check --output /tmp/vennor-pilot.json` from the implementation root. The runner writes `/tmp/vennor-pilot.buyback.json`. Outside prices and the ETH-to-USDC gas conversion are synthetic. The three-order budget and the cash offers are browser scenarios. [Rehearsal details](../agents/README.md)

With the built app running locally and Playwright available, run `bun web/scripts/review-pilot.mjs http://127.0.0.1:3000` from the implementation root to exercise all three scenarios at desktop and phone widths. The browser runner accepts the same `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` overrides as the workspace check.

## Verify

```sh
(cd web && bun run typecheck && bun test && bun run build)
python3 scripts/rehearse_deployment.py --workspace-check --output /tmp/vennor-journeys.json
```

The adjacent `.workspace.json` records the mined LP, curator and solver outcomes. For the desktop and mobile browser rehearsal, start the production web server and receipt service with the same fresh seeded Anvil described above. Run `bun web/scripts/review-browser.mjs APP_URL RPC_URL MANIFEST OUTPUT_JSON` with Playwright and Chromium available. `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` select local installations. The runner uses a private browser profile, an injected Anvil-only test wallet and a snapshot that it restores on completion.

## Evidence contract

The verification runner writes each run locally to `evidence/runs/<run-id>/`. CI uploads this directory as the `verification` artifact. The portable HTML embeds the exact bytes of `run.json`, and the exporter publishes the same bytes to `web/public/evidence.json`. The preserved schema-1 historical run is in `evidence/run.json`. The UI fetches the public file without caching. The refresh control reloads the file; the receipt button downloads that same file.

Schema versions 1 and 2 are validated in `lib/evidence.ts`. Currency amounts must be decimal integer strings, preserving precision with `BigInt`. WETH uses 18 decimals and USDC uses 6. Ticks must be safe integer numbers. Missing quantities display an em dash, never zero. Unknown schema versions or invalid numeric formats invalidate the record and display an error.

Native run fields are `schemaVersion`, `generatedAt`, `sourceRevision`, `evidenceLevel`, optional `summary`, `scenarios`, `gates` and `limitations`. Each scenario carries its own actual execution result and vault states. Do not fill any field with intended or illustrative output.

The current local fixtures use exact-transfer mock assets assigned WETH18/token0 and USDC6/token1 metadata, plus a controlled oracle. They are not organic funds or deployed WETH/USDC contracts. Asset rows report each vault's **total entitlement**, including idle assets, native-position principal and accrued fees, rather than only its wallet balance. Set `tokenScope` to `total-vault-entitlement` in the generated record. A real deployment must check sorted currency addresses and adapt labels/decimals accordingly.

Controlled comparisons match the opening-state commitment, both signed intent commitments, opening balances and ranges, target ranges, reference and gross requested quantity. The exact archived manifest is recognized by SHA-256. Its controlled cases share a fresh setup and identical signed objectives in the published Foundry benchmark. New benchmark runs emit the commitments directly. A failed or incomplete run remains available for inspection.

Optional `independentComparisons` entries contain an SDK `LegComparison` in `leg` and `selectedBranch` / `alternativeBranch`. Each branch records the common pre-decision `startState` digest and `startAt` time, artifacts for `liquidityHistory`, `feeOwnershipHistory` and `opportunitySet`, and execution-ordered `steps`. Each step records `requestId`, `objectiveDigest`, `readyAt`, `decidedAt`, `executedAt`, `quoteAvailableAt`, `beforeState` and `afterState`. A discontinuity needs an `interveningHistory` artifact binding the previous and next states. Multiple steps require an `orderSensitivity` artifact. Timestamps use UTC millisecond precision. The explorer recalculates the signed per-operator gain at the common mark, requires all four SDK cost kinds on both branches, and keeps embedded and sponsor-paid charges out of the operator’s additional costs. An incomplete comparison shows its missing inputs and a null gain.

The recorded receipt selector also reads the public Task 8 rehearsal from `evidence/index-rehearsal.json`. Its download is available at `/recordings/index-rehearsal`. These receipts contain transaction-local observations for the paired executions, standalone executions, withdrawal and cancellation.

A run may carry a sixth scenario, `flow-then-settle`, labelled **Flow, then settlement**. A resting order is filled by public swaps, then one standalone settlement sells the remainder. The parser requires it to run in `single` mode for one vault, and it must share its opening state and signed objective with `standalone`. Its `sold` plus `flowSell` must equal the requested size. Published runs before the flow route have five scenarios and still parse. The published flow release includes this sixth scenario. Its measured fills drive the [four-role presentation](https://usevennor.vercel.app/replay/flow/present). [Flow route](../docs/flow-route.md)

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

The home page pairs the Split V sculpture with the custom wordmark. “Follow one rebalance” opens the recorded four-role flow. “Open app” opens the wallet workspace. The console and workspace share the ink masthead and blue-paper palette. The evidence console labels Vault A in forest and Vault B in terracotta, with the per-vault results alongside the provenance rail. UI controls and recorded values use semantic HTML.

The Split V artwork lives in `public/brand/`. The original console concept and QA ledger are preserved in the [baseline design directory](https://github.com/dadadave80/vennor/tree/478ece34ee1507a0a7e11215a131f2b6dc68a83b/web/design).

## Rehearse the wallet demo

From the implementation root, run the same viem functions used by the role panels against a fresh, disposable pair on a pinned Unichain Sepolia fork. The runner requires the pinned Foundry tools (`bash scripts/bootstrap.sh`), the frozen Bun workspace dependencies, and historical access to the public RPC. The example writes local receipts under `/tmp`. Pass your preferred output file to keep a copy.

```sh
python3 scripts/rehearse_workspace_fork.py --output /tmp/vennor-wallet-receipts.json --keep-alive
```

The runner connects four distinct local test accounts, deposits LP assets, obtains both opening consents, activates the pair, posts a signed order, buys part of it through the Universal Router, settles the remainder and redeems half the LP shares. It writes the mined receipts, decoded fill quantities and fork anchor. Every transaction targets the loopback Anvil chain. The viewer-facing production pair retains its funded state.

For filming, `--keep-alive` rewinds the disposable pair to just after trading opens, with the curator, trader, solver and LP accounts funded. Follow the printed Next.js command. Leave the fork and Next.js running while filming. Stop the fork with Ctrl-C when the demonstration ends. Omit `--keep-alive` for an unattended rehearsal.

### Present with the four funded accounts

From the implementation root, launch the rehearsal wallet with the local app origin, the loopback RPC and the `workspace.json` path printed by the runner. It uses Playwright with Chromium. For an existing installation, `PLAYWRIGHT_MODULE` accepts the path to Playwright's `index.mjs` and `CHROMIUM_PATH` accepts a compatible browser executable. The optional `--smoke` flag checks the setup and exits.

```sh
bun web/scripts/open-rehearsal-wallet.mjs http://127.0.0.1:3000 http://127.0.0.1:RPC_PORT /path/to/workspace.json
```

The app and the wallet open in separate windows. Click **Connect wallet** in the workspace and approve the connection in **Vennor rehearsal wallet**. Choose each funded account in the wallet’s role selector, return to Vennor, and choose the matching role in the workspace. Approve each signature and transaction in the wallet window. The launcher checks the fork and the app against the manifest before offering the four accounts. It only forwards wallet requests for this local rehearsal. You can also use a separate browser wallet configured for the printed loopback network.

### Rehearse two external solvers

The [two-solver recording](https://usevennor.vercel.app/replay/solver) shows two signed bids for the same remaining inventory and the mined vault receipt. It works without a wallet. The [camera script](../docs/demo-script.md#record-two-external-solvers-bidding-for-one-vault) follows the same sequence in the wallet workspace.

1. Start the fork with `--keep-alive` as above. To rehearse the shared inbox, add `VENNOR_SOLVER_DB=/tmp/vennor-rehearsal-quotes.sqlite` to the printed Next.js command before `bun run dev`. For a file-based take, leave the relay storage unconfigured. Check `GET /api/solver-rfqs` for `{"available":true}` or `false`.
2. Open the normal rehearsal wallet for the curator and public trader. Launch the same command twice more in separate terminals, appending `--solver` each time. Each launcher opens an independent app and wallet. In the first solver window select the **Liquidity provider** test account to sign the losing bid. Keep the **Solver** account selected in the second wallet to supply the winning payment. In both apps use the **Solver** role. The rehearsal funds these two addresses independently.
3. After the public swap, use **Sign request for quotes** in the curator’s **Who will fill the remainder?** section. Open the copied invitation in each solver’s existing app window so the local wallet stays available. Keep the curator’s origin and selected vault when copying the link. The shared inbox accepts both signed bids. Portable mode uses **Download signed quote** and **Import solver quote** instead.
4. The winner receives the private packet directly. After the mined payment, return the transaction hash to the curator. **Download verification file** exports the signed request, signed quote and mined transaction hash for another workspace connected to the same deployment. The private packet contains a bearer execution signature and stays out of the recording.

For an automated take, run from the implementation root against that local fork and app. Substitute the ports and manifest that the runner printed.

```sh
bun web/scripts/review-external-solvers.mjs http://127.0.0.1:3000 http://127.0.0.1:RPC_PORT /path/to/workspace.json /tmp/vennor-external-solvers.json relay
```

Use `portable` as the last argument to exercise the file return path. The runner uses isolated browser contexts, verifies the independent signatures and reconciles the mined payment and vault receipt. It restores its Anvil snapshot after the test. The JSON output records the fork evidence.

To prepare a live take that starts immediately after the public partial fill, use a fresh activated fork and change the last argument from `relay` to `prepare`. That mode writes `curatorUrl`, `postingHash`, `swapHash` and `remainingSell` to the output file and leaves the order open. Block time then advances with transactions on the disposable chain. Open the printed curator URL in the curator app window or launch the rehearsal wallet with `--opening-tx=0x…` using that posting hash. Continue from **Load confirmed terms**. Record new offers and the winning settlement live.

External teams can integrate from the [public guide](https://usevennor.vercel.app/solver-integration.md) and [deployment, ABI and EIP-712 discovery endpoint](https://usevennor.vercel.app/api/solver-protocol). For a hosted shared inbox, configure a private Vercel Blob store and its server-side `BLOB_READ_WRITE_TOKEN`. A persistent self-hosted server can use an absolute path in `VENNOR_SOLVER_DB`. The portable workflow also runs with both storage options absent.
