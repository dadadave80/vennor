# Vennor web app

The home page opens on the Split V sculpture. Choose **Follow one rebalance** to open **How it works**, which combines the ribbon replay with a walkthrough from the curator to the trader, solver and LP. **Quote review** compares private operator inputs in the browser. **Live pair** (the vault workspace) verifies the configured contracts and, through a connected Ethereum wallet, supports LP, trader, curator and solver operations on the public testnet pair. Without a wallet it still shows the verified pair state, a quote preview and public activity. Each action is offered only when the live pair state allows it. Otherwise the page states why and offers the recorded replay. The home page also shows the real-data flow-coverage study from `public/flow-coverage.json`, with its scope and caveats.

## Routes

| Route | Purpose |
| --- | --- |
| `/` | Landing page, recorded flow summary and flow-coverage study |
| `/workspace` | Wallet workspace. `?role=` selects LP, trader, curator, solver or activity. `?pair=cohort` selects the deposit cohort pair when the operator configures one |
| `/replay`, `/replay/solver`, `/replay/flow/present` | Combined ribbon comparison and four-role walkthrough, two-solver recording and presentation mode. Legacy `/replay/flow` links redirect to `/replay`. |
| `/review`, `/pilot` | Private quote review and operator pilot scenarios, computed in the browser |
| `/api/pair` | Server-verified snapshot of the configured pair, read from one canonical block. `?pair=cohort` selects the cohort pair |
| `/api/pair-activity` | Public fills and settlements for the pair from the Blockscout API, with an RPC log fallback |
| `/api/quote-preview` | Read-only swap quote for a disconnected visitor, from the Uniswap v4 quoter |
| `/api/solver-rfqs`, `/api/solver-rfqs/[id]` | Solver relay. `?open=1` lists public open requests. A room returns its signed request, quotes and award |
| `/api/solver-protocol` | Deployment, ABI and EIP-712 discovery for external solvers |
| `/api/activity` | Local-only proxy for the receipt service. It answers 403 off loopback and 503 without `VENNOR_RECEIPT_SERVICE` |
| `/recordings/*` | JSON downloads of the bundled recordings and rehearsal receipts |
| `/robots.txt`, `/sitemap.xml` | Production indexing. Preview deployments and `/replay/flow/present` are not indexed |

## Environment variables

Server-only variables stay secret. Anything prefixed `NEXT_PUBLIC_` is compiled into the browser bundle and visible to every visitor, including any key in a URL.

| Variable | Scope | Purpose |
| --- | --- | --- |
| `VENNOR_WEB_DEPLOYMENT` | Server | Absolute path to a workspace manifest that replaces the bundled public pair. Used for local forks |
| `VENNOR_COHORT_DEPLOYMENT` | Server | Absolute path to the manifest of the deposit cohort pair. Without it the app offers no cohort pair |
| `VENNOR_READ_RPC_URL` | Server | Dedicated RPC for `/api/pair`, `/api/pair-activity` and `/api/quote-preview`. It must support canonical block-hash reads. The default is the public Unichain Sepolia RPC |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | Build | Public WalletConnect project ID for mobile pairing in the wallet picker. Leave unset for injected browser wallets only. |
| `NEXT_PUBLIC_UNICHAIN_SEPOLIA_RPC_URL` | Browser | Browser reads. Use a separate key restricted to the site origin, never the server key. Wallet network additions always use the public RPC. Recommended for production: connecting verifies the deployment with about 130 reads, which this RPC batches. Without it they go one by one through the wallet's RPC, and the public sequencer RPC may rate-limit them |
| `NEXT_PUBLIC_MAINNET_RPC_URL` | Browser | Ethereum mainnet RPC used only to resolve ENS names for the solver address field |
| `NEXT_PUBLIC_SITE_URL` | Build | Canonical origin for the sitemap and robots. Default `https://usevennor.vercel.app` |
| `VERCEL_ENV` | Platform | Set by Vercel. Only `production` is indexed |
| `VERCEL` | Platform | Set by Vercel. Disables the SQLite relay store, whose filesystem is ephemeral there |
| `BLOB_READ_WRITE_TOKEN` | Server | Private Vercel Blob store that holds relay rooms, quotes and awards. Creating the store sets it |
| `VENNOR_SOLVER_DB` | Server | Absolute path of a SQLite relay store for a persistent self-hosted server. Ignored on Vercel |
| `VENNOR_TRUSTED_PROXY` | Server | Set on a self-hosted server whose proxy writes `x-real-ip` or appends the client to `X-Forwarded-For`. Relay limits then key on that address. Unset off Vercel, every caller shares one relay bucket |
| `VENNOR_RECEIPT_SERVICE` | Server | Loopback URL of the local receipt service for the Activity tab. Unset on the public site |
| `PLAYWRIGHT_MODULE`, `CHROMIUM_PATH`, `WEBKIT_PATH` | Scripts | Local Playwright, Chromium and WebKit installations for the browser review scripts |

With neither `BLOB_READ_WRITE_TOKEN` nor `VENNOR_SOLVER_DB` the relay answers 503 and solver requests and quotes travel as files. Relay limits are per client in code. On Vercel they key on `x-vercel-forwarded-for`, then `x-real-ip`. A route handler cannot see the socket address, so off Vercel the client headers are ignored and every caller shares one bucket, unless `VENNOR_TRUSTED_PROXY` says a proxy in front sets `x-real-ip` or the last `X-Forwarded-For` hop. Each request also takes at most 30 submissions a minute, whoever sends them. Past these caps the request's creator can still post its award from a small reserve, proven by the private creation key it was created with. Add a Vercel Firewall rate-limit rule on `/api/solver-rfqs` for a cap that spans instances. [Rule and runbook](../docs/TESTNET.md#operator-runbook)

The landing page and its JSON downloads use the same two bundled recordings in `app/recordings/request-hour/` and `app/recordings/solver-charge/`. Their figures come from the [archived study results](https://github.com/dadadave80/vennor/tree/be20f7828282b8d44e39c2177782644e1b205ffa/research/results). The public flow-coverage export links to the original study in its `source.study` field.

## Public deployment

[Vennor](https://usevennor.vercel.app) serves the recordings and operator scenarios without a wallet. The workspace defaults to the December flow pair on Unichain Sepolia (chain 1301). Anyone can inspect both vaults and the trading gate without connecting. A visitor with a wallet and gas ETH can claim demo tokens from the pair's faucet when its manifest lists one. The page links to external faucets for gas ETH. [Get gas ETH](../docs/TESTNET.md#get-gas-eth) The observer and wallet independently verify the [workspace manifest](../deployments/1301/flow-workspace.json), including its deployment anchor, runtime hashes, pool and signing domain. Public observer data comes from one canonical block. On RPC failure the page offers the recorded replay. The test currencies VDB and VDA carry no fiat valuation.

Set `VENNOR_READ_RPC_URL` as described above to use a dedicated RPC. The default is the official Sepolia RPC for chain 1301. Rebuild the manifest from the committed public deployment receipts with `bun sdk/scripts/export-sepolia-workspace.ts` from the implementation root.

The Vercel project is `usevennor`, with the Next.js root directory set to `web` and files outside that directory enabled. Run `vercel deploy --prod` from the linked implementation root. Its `.vercelignore` includes the app, shared SDK, workspace manifests and public rehearsal data. The install command is `bun install --frozen-lockfile`.

## Replay and private operator review

The [public replay](https://usevennor.vercel.app/replay) compares two controlled benchmark recordings for each order direction. Each of the four views has its own URL, social preview and downloadable SVG card. Token quantities, per-vault charges and clearinghouse call gas come from the [benchmark packaged with the replay](https://usevennor.vercel.app/recordings/replay-benchmark). Both comparison routes are paired batches.

For a read-only operator pilot, start with [Find historical overlap](https://usevennor.vercel.app/review#overlap). Each manager can fill in one WETH/USDC request template with a vault alias, v4 pool ID, side, size, price limit, ready time and cutoff. The browser intersects the two sets of time and price limits. Several candidate rows can refer to the same request. Open a [quote review](https://usevennor.vercel.app/review) when there are contemporaneous prices for a specific full-size trade, including the separate routes each side could have taken. “My quotes” starts a blank draft. Exporting a review saves the inputs and calculated decision locally. Opening it recalculates from the inputs.

To exercise the public screens with synthetic files, run `bun web/scripts/review-public.mjs http://127.0.0.1:3000` from the implementation root against a production build. It also accepts `https://usevennor.vercel.app`. Set `PLAYWRIGHT_MODULE` for a local Playwright installation, `CHROMIUM_PATH` for Chromium or `WEBKIT_PATH` for WebKit.

## Run locally

From the implementation root, install the locked dependencies and start a disposable seeded chain with the pinned Foundry tools:

```sh
bun install --frozen-lockfile
python3 script/rehearse_deployment.py --keep-alive --output /tmp/vennor-workspace.json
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
- **Depth target.** Set a two-sided price-impact limit. The synthetic hour has ten unobserved minutes. Import a [pool observation file](public/pilot-depth-example.json) to run the calculation privately in your browser. Each sorted, non-overlapping interval supplies both impacts at the declared size. Supply an optional `managementCharges` object with `usdcAtoms` (a decimal string, six decimals per USDC) and `source` (a receipt or accounting reference for that window). Without it, the desk reports cost as unknown. The operator supplies the observations and supporting records.
- **LP cash exit.** Compare two expiring mock conversion offers for the entire WETH entitlement with immediately selling the same amount after redemption. Increase the cash minimum or advance the clock to see when the existing in-kind exit is preferable.

To reproduce the separate funded fill, run `python3 script/rehearse_deployment.py --buyback-check --output /tmp/vennor-pilot.json` from the implementation root. The runner writes `/tmp/vennor-pilot.buyback.json`. Outside prices and the ETH-to-USDC gas conversion are synthetic. The three-order budget and the cash offers are browser scenarios. [Rehearsal details](../agents/README.md)

With the built app running locally and Playwright available, run `bun web/scripts/review-pilot.mjs http://127.0.0.1:3000` from the implementation root to exercise all three scenarios at desktop and phone widths. The browser runner accepts the same `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` overrides as the workspace check.

## Verify

```sh
(cd web && bun run typecheck && bun test && bun run build)
python3 script/rehearse_deployment.py --workspace-check --output /tmp/vennor-journeys.json
```

The adjacent `.workspace.json` records the mined LP, curator and solver outcomes. For the desktop and mobile browser rehearsal, start the fork with `python3 script/rehearse_workspace_fork.py --keep-alive` (see [Rehearse the wallet demo](#rehearse-the-wallet-demo)) and a production build with the printed environment. Run `bun web/scripts/review-browser.mjs APP_URL RPC_URL MANIFEST OUTPUT_JSON` with Playwright and Chromium available. A fresh, unfunded fork account connects through an injected test-only wallet, draws test tokens from the faucet, swaps, subscribes to the open cohort and withdraws in kind. `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` select local installations. The runner restores its Anvil snapshot on completion.

## Benchmark recording

`public/evidence.json` holds the recorded local benchmark that drives the home page and the replay pages. `/recordings/replay-benchmark` serves the same bytes as a download, including fields the pages do not display.

Schema versions 1 and 2 are validated in `lib/evidence.ts`. Currency amounts must be decimal integer strings, preserving precision with `BigInt`. WETH uses 18 decimals and USDC uses 6. Ticks must be safe integer numbers. Missing quantities display an em dash, never zero. Unknown schema versions or invalid numeric formats invalidate the record.

Native run fields are `schemaVersion`, `generatedAt`, `sourceRevision`, `evidenceLevel`, optional `summary`, `scenarios`, `gates` and `limitations`. Each scenario carries its own actual execution result and vault states. Do not fill any field with intended or illustrative output.

The current local fixtures use exact-transfer mock assets assigned WETH18/token0 and USDC6/token1 metadata, plus a controlled oracle. They are not organic funds or deployed WETH/USDC contracts. Asset rows report each vault's **total entitlement**, including idle assets, native-position principal and accrued fees, rather than only its wallet balance. A real deployment must check sorted currency addresses and adapt labels/decimals accordingly.

Controlled comparisons match the opening-state commitment, both signed intent commitments, opening balances and ranges, target ranges, reference and gross requested quantity. Benchmark runs emit the commitments directly.

A run may carry a sixth scenario, `flow-then-settle`. A resting order is filled by public swaps, then one standalone settlement sells the remainder. The parser requires it to run in `single` mode for one vault. Its `sold` plus `flowSell` must equal the requested size. The published recording includes this sixth scenario. Its measured fills drive the [four-role presentation](https://usevennor.vercel.app/replay/flow/present). [Flow route](../docs/flow-route.md)

`externalSold0` and `externalSold1` are distinct amounts of tokens sold externally. The aggregate comparison uses the separately supplied `externalBaseEquivalent0`, not token0 sales alone. The displayed reduction is a mechanical quantity comparison, never a yield or net-saving claim. Gas is shown only for `gasScope` `clearinghouse-call-execution-only`, measured with `gasleft()` around execution.

`/recordings/index-rehearsal` serves the public rehearsal receipts from `evidence/index-rehearsal.json`: paired executions, standalone executions, withdrawal and cancellation.

## Design and verification

The home page pairs the Split V sculpture with the custom wordmark. “Follow one rebalance” opens the combined ribbon replay and four-role walkthrough. The sculpture stays on the landing page; app diagrams use amounts from the recording. “Open app” opens the wallet workspace; on a phone the header shows the compact four-link nav instead, where Live pair opens it. The replay and workspace share the ink masthead and blue-paper palette. UI controls and recorded values use semantic HTML.

The Split V artwork lives in `public/brand/`. The original design concept and QA ledger are preserved in the [baseline design directory](https://github.com/dadadave80/vennor/tree/478ece34ee1507a0a7e11215a131f2b6dc68a83b/web/design).

## Rehearse the wallet demo

From the implementation root, run the same viem functions used by the role panels against a fresh, disposable pair on a pinned Unichain Sepolia fork. The runner requires the pinned Foundry tools (`bash script/bootstrap.sh`), the frozen Bun workspace dependencies, and historical access to the public RPC. The example writes local receipts under `/tmp`. Pass your preferred output file to keep a copy.

```sh
python3 script/rehearse_workspace_fork.py --output /tmp/vennor-wallet-receipts.json --keep-alive
```

The runner connects four distinct local test accounts, deposits LP assets, obtains both opening consents, activates the pair, posts a signed order, buys part of it through the Universal Router, settles the remainder and redeems half the LP shares. It writes the mined receipts, decoded fill quantities and fork anchor. Every transaction targets the loopback Anvil chain. The viewer-facing production pair retains its funded state.

For filming, `--keep-alive` rewinds the disposable pair to just after trading opens, with the curator, trader, solver and LP accounts funded. Follow the printed Next.js command. Leave the fork and Next.js running while filming. Stop the fork with Ctrl-C when the demonstration ends. Omit `--keep-alive` for an unattended rehearsal.

### Present with the four funded accounts

From the implementation root, launch the rehearsal wallet with the local app origin, the loopback RPC and the `workspace.json` path printed by the runner. It uses Playwright with Chromium. For an existing installation, `PLAYWRIGHT_MODULE` accepts the path to Playwright's `index.mjs` and `CHROMIUM_PATH` accepts a compatible browser executable. The optional `--smoke` flag checks the setup and exits.

```sh
bun web/scripts/open-rehearsal-wallet.mjs http://127.0.0.1:3000 http://127.0.0.1:RPC_PORT /path/to/workspace.json
```

The app and the wallet open in separate windows. Click **Connect wallet** in the workspace, select **Vennor rehearsal wallet**, then approve the connection in the wallet window. Choose each funded account in the wallet’s role selector, return to Vennor, and choose the matching role in the workspace. Approve each signature and transaction in the wallet window. The launcher checks the fork and the app against the manifest before offering the four accounts. It only forwards wallet requests for this local rehearsal. You can also use a separate browser wallet configured for the printed loopback network.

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

Use `portable` as the last argument to exercise the file return path. The runner uses isolated browser contexts, verifies the independent signatures and reconciles the mined payment and vault receipt. It restores its Anvil snapshot after the test. The JSON output records the fork results.

To prepare a live take that starts immediately after the public partial fill, use a fresh activated fork and change the last argument from `relay` to `prepare`. That mode writes `curatorUrl`, `postingHash`, `swapHash` and `remainingSell` to the output file and leaves the order open. Block time then advances with transactions on the disposable chain. Open the printed curator URL in the curator app window or launch the rehearsal wallet with `--opening-tx=0x…` using that posting hash. Continue from **Load confirmed terms**. Record new offers and the winning settlement live.

External teams can integrate from the [public guide](https://usevennor.vercel.app/solver-integration.md) and [deployment, ABI and EIP-712 discovery endpoint](https://usevennor.vercel.app/api/solver-protocol). For a hosted shared inbox, configure a private Vercel Blob store and its server-side `BLOB_READ_WRITE_TOKEN`. A persistent self-hosted server can use an absolute path in `VENNOR_SOLVER_DB`. The portable workflow also runs with both storage options absent.
