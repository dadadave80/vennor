# Vennor demo scripts

**Independent strategies. Coordinated liquidity.** Two curators manage two vaults in one native Uniswap v4 pool. Each can rebalance independently. When their instructions overlap, the solver can cross inventory while each vault enforces its own limits.

## Record the four-role walkthrough

Open the [presentation view](https://usevennor.vercel.app/replay/flow/present) in one tab and the [live workspace](https://usevennor.vercel.app/workspace) in another. Left and right arrows change scenes. Escape returns to the interactive replay. The source label stays on screen throughout.

| Time | What to show | What to say |
| --- | --- | --- |
| 0–15 s | Curator, on the sculpture and signed minimum | “An LP manager needs to sell one WETH to move into a new price range. She signs the least her vault will accept, 1,990 test USDC.” |
| 15–35 s | Trader, on the partial blue bar | “A trader comes to Uniswap to buy WETH. The hook fills their swap straight from the vault’s order. The buyer takes about a quarter of the WETH and the vault receives 500 USDC.” |
| 35–50 s | Solver, on the remaining inventory | “The curator authorizes settlement. The solver takes the remaining three quarters. This vault can rebalance even when its peer has nothing to trade.” |
| 50–68 s | Liquidity provider, on the final receipt | “My vault received 1,996.9955 test USDC. I can see who paid it, compare it with the signed minimum, and see the new range where my liquidity is working.” |
| 68–90 s | Open the live workspace and point to its verified block. Connect a wallet and select a role. | “These are the actual funded vaults on Unichain Sepolia. The contracts decide what this wallet can do. Each manager controls their own position in the same pool.” |

For a live audience, pause before the Trader cut and ask who might buy the vault’s WETH. Then advance one scene. For a technical follow-up, open **Compare vault crossing** to see a separate case where the peer buys 0.8 WETH. The public replay uses fixture WETH and USDC. The public deployment uses VDB and VDA. Refresh the workspace on the day of the demo. For repeatable signing and mined actions, use the disposable [connected-workspace rehearsal](../web/README.md). A presenter can leave the public vault balances intact.

### Sign and settle on camera

Use the activated fork and its four-account [rehearsal wallet](../web/README.md#present-with-the-four-funded-accounts). Keep one app tab open throughout. Choose the account in the separate wallet window and then select the matching role in Vennor. The same tab carries the private solver instruction across wallet changes.

1. **Curator.** Select Vault A. Set the sale to **3 VDB** and the minimum gross output to **2.97 VDA**. Under **Range, reference limits and validity**, enter **0.99** for the minimum reference and **1.01** for the maximum, in VDA per VDB. Choose **Review order for public swaps**, then **Sign and post order**. Confirm the signature and transaction individually. Copy the mined posting hash from **Your transactions**.
2. **Trader.** Select **VDA** as the input and enter **0.25**. Get a quote, approve the exact token amount, authorize the router and confirm the swap. Pause on the mined fill attributed to Vault A. That line shows how much of the curator’s sale this trader fulfilled.
3. **Curator.** In **Recover original terms for settlement**, paste the posting hash and load the confirmed terms. Paste the funded solver’s address from the wallet into **Solver address or ENS name**. Choose **Execute independently**, review the remainder, sign the settlement instruction and choose **Submit to solver**. The contract checks these terms again at execution.
4. **Solver.** Select the instruction in the inbox, review the fill, approve the exact requirement and choose **Simulate and execute independently**. Hold on the mined receipt. The demonstrated sale completed with one public trader and one solver.
5. **Liquidity provider.** Open Vault A as the funded LP and preview an in-kind withdrawal. Show the shares and both underlying assets. Redeem the chosen amount if you want to show a final withdrawal receipt.

In the verified fork run, the trader received 0.249250143989497294 VDB and the solver took the remaining 2.750749856010502706 VDB. Use the quantities shown in your own receipts when filming a new execution. Rerunning the fork command creates a fresh pair for another take.

## Record two external solvers bidding for one vault

For a 75-second submission segment, open the [two-solver recording](https://usevennor.vercel.app/replay/solver). It shows a mined transaction on a disposable Unichain Sepolia fork with two independent test wallets. The Solver scene in the four-role replay links to this separate VDB/VDA example. To film the actions with your own wallets, follow the [external solver rehearsal](../web/README.md#rehearse-two-external-solvers), post the 3 VDB order and make the 0.25 VDA swap from steps 1 and 2 above. Leave the remainder open.

| Time | Action on the fork | Narration |
| --- | --- | --- |
| 0–12 s | As curator, open **Recover original terms for settlement**, enter the **Order posting transaction**, then **Load confirmed terms**. Show the sale and pool fill. | “Vault A put 3 VDB up for sale. A public Uniswap buyer already paid it 0.25 VDA. Who will give the vault the best price for the rest?” |
| 12–25 s | Choose **Sign request for quotes** and **Copy invitation**. In each independent solver window, open the link, **Connect wallet**, then **Open solver invitation**. | “Both desks see the same 2.750749856010502706 VDB still available. This first curator signature lets them price it.” |
| 25–40 s | Enter **2.735** and **2.75** respectively in **Payment for the remainder · VDA**. Choose **Sign solver quote** in each wallet. In the curator window choose **Refresh quotes**. | “Each desk signs what it will pay. For exactly the same inventory, the higher bid brings the vault another 0.015 VDA.” |
| 40–53 s | Select the **2.75 VDA** bid. Choose **Authorize selected quote**, confirm both signatures, then **Download private settlement packet**. Transfer the file privately to the winning solver. | “The curator chooses the offer. Only the chosen desk receives the execution signature from us. Keep that signature private because another holder could execute within the original vault limits.” |
| 53–65 s | Winner chooses **Import settlement packet**, **Approve exact payment** if required, then **Simulate and settle**. Pause at **Settlement confirmed**. | “The solver pays from its own wallet. The mined receipt shows which address supplied the money.” |
| 65–75 s | Choose **Copy receipt hash**. As curator, enter the **Settlement transaction hash** and choose **Verify settlement**. Show public swap, solver contribution and vault total together. | “One public buyer paid 0.25. The solver paid 2.75. The vault received 3 VDA against its 2.97 minimum. An LP can trace both contributions.” |

Without a relay, share **Download request** with each solver, choose **Import request**, then return both **Download signed quote** files to **Import solver quote**. Award and settlement use the same private handoff. The wallet gives each bid up to three minutes of chain time. If a public fill changes the quantity before selection, ask both solvers to quote the new remainder.

When asked about CoW, say “A CoW solver team can operate a Vennor solver wallet or implement the signed quote interface. This recording uses our two test wallets. Vennor runs its own request for quotes.” [Solver integration guide](../web/public/solver-integration.md)

## Five-minute cut: the flow route

Every figure on screen carries its scope: real-data study, fixture, or testnet. The two alternative cuts below also show a separate crossing benchmark.

| Time | Show | Say |
|---|---|---|
| 0:00–0:50 | **Problem.** The flow-coverage section of the home page and [the study](flow-coverage.md). Keep its scope line visible. | “We looked at 30 days of Uniswap v3 rebalances on mainnet: 975 rebalances by 115 managers; the 657 legs come from 109 of them, and 330 of those legs, 42.7% of leg USD, are inferred from position changes. Waiting for another manager’s opposite trade almost never works: within an hour, at most 5.87% of leg volume in any of the three pools could net. Public swaps in the same pool carry far more of the token a manager sells. That is an upper bound that ignores price limits. And the flow is not special to rebalance moments: coverage measured before each leg is higher than after it in 4 of the 12 pool and window cells. The study measures coverage and the cost managers paid. It does not measure savings.” |
| 0:50–2:00 | **Mechanism.** The lifecycle diagram in [the flow route](flow-route.md#lifecycle). Point to the curator’s `FlowIntent`, the escrowed claims, then a public swap and its `OrderFilled`. | “The curator signs a flow intent. The vault parks the amount to sell inside the pool as claims, and the hook may sell exactly that much. When a stranger swaps the other way, the hook fills them from the order at the pool’s own price plus the fee, never below the vault’s floor. The curator signs a second time to settle the rest: the peer vault can cross it and a solver pays for what is left. The pool can also use its own price as the reference, one tick per second, only while liquidity backs it.” |
| 2:00–3:00 | **Live seed and rehearsed fills.** Show the two funded vaults and the [public seed receipt](TESTNET.md#flow-route-on-unichain-sepolia). Switch to the [recorded flow fills](flow-route.md#measured-on-the-final-contracts) with the caption “Loopback fork of Unichain Sepolia”. | “Each public vault received 100 VDA and 100 VDB. On the fork, three swaps through the Universal Router filled the resting order. Settlement credited the sum of those fills.” |
| 3:00–4:15 | **Safety.** An LP exit with a flow open; then the [stated limits](flow-route.md#stated-limits). | “Any shareholder can exit in kind at any time, unless the share is worth zero atoms of both tokens; the exit closes the flow and pays a share of the escrowed claims. No swap can happen until both curators consent to opening, and the consent lasts an hour at most. Here is what it does not protect: the signed band is the only tie to the outside market, a resting order can be picked off when the market jumps by more than the fee, and a curator must never sign a flow while the pool is closed.” |
| 4:15–5:00 | **Evidence.** The test totals, the flow rehearsal record and the evidence console. | “Every number you saw comes from a recorded run, with its scope. The evidence console links to the same recorded release used by the replay.” |

The flow rehearsal record is [archived with its recorded inputs](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/flow-rehearsal.json). It comes from an uncommitted source tree; regenerate it after the owner’s commit before recording.

## Alternative ninety-second cut with peer crossing

| Time | Show | Say |
|---|---|---|
| 0:00–0:12 | Title, two vaults, one pool. Keep “Recorded execution · local test assets” visible. | “These two curators want different ranges. Each can move independently. Vennor lets them exchange the inventory they already need as part of the same range change.” |
| 0:12–0:25 | Instruction cards. A sells 1 WETH, minimum 1,990 USDC. B sells 1,600 USDC, minimum 0.79 WETH. Point to the separate LP withdrawal action. | “Each curator signs a price band, an output floor and a cost cap. An LP owns shares and can withdraw both assets without waiting for a curator.” |
| 0:25–0:43 | **Transition → Internal crossing.** Show old ranges, matched flows, solver residual and the two installed ranges in the benchmark below. | “The vaults remove their old liquidity. They cross point eight WETH against sixteen hundred USDC. The solver buys the remaining point two WETH for three hundred ninety-eight point eight USDC. Each vault installs its own new range.” |
| 0:43–0:58 | **Comparison.** Put both columns of the controlled comparison below on screen, including the two vault charges and call gas. | “With crossing, external inventory falls from one point eight WETH-equivalent to point two. Each vault pays less in this example. Crossing costs 3,619 additional call gas. The spread here is synthetic.” |
| 0:58–1:09 | **Guarantees → R1.** Highlight B’s impossible liquidity minimum, the expected revert and the passing balance checks. | “Give B an impossible minimum for its replacement position. The check fails late. Both vaults recover their opening state and the solver’s transfers roll back.” |
| 1:09–1:20 | Caption “Recorded local RFQ rehearsal”. Show the ten-second wake and the **single** receipt. | “When a partner never arrives, the queue wakes at ten seconds. The solver refreshes a standalone quote. A sells one WETH for 1,997 USDC within its signed limits.” |
| 1:20–1:28 | Caption “Connected LP rehearsal”. Show the recorded withdrawal with management paused and reference stale. | “Even with management paused and the price feed stale, this LP redeems both assets.” |
| 1:28–1:30 | Leave the receipt and source links on screen. | “Independent strategies. Coordinated liquidity.” |

## Three-minute cut

| Time | Show | Say |
|---|---|---|
| 0:00–0:25 | Open the local seed manifest. Point to the two curators, immutable policy hashes and receivers. Show the two setup deposits of 20 WETH and 40,000 USDC apiece. | “This fixture seeds one LP under curator A’s rules and another under B’s. Both hold a share of a two-asset vault. Their positions use the same Uniswap pool. When the curators choose new ranges, each may need inventory that the other wants to sell. The LP, curator and solver have different jobs.” |
| 0:25–0:50 | Switch to the benchmark instruction cards in the short cut. Highlight the price of 2,000 USDC/WETH, 600-second validity, target ranges, output floors and cost caps. | “The agent proposes a change from the vault’s current state. Only an authorized curator can sign. The instruction may execute independently or with another vault, within the limits shown. Trying a match first is a routing preference. The solver supplies residual tokens from its own account.” |
| 0:50–1:20 | Advance **Transition** through removal, crossing, residual payment and restoration. Both open at ticks [−201540, −199140]. A ends at [−201660, −199260], B at [−201420, −199020]. | “A sells one WETH. B sells sixteen hundred USDC. At the controlled reference, point eight WETH crosses inside the pair. Only point two WETH is sold externally. The solver pays 398.8 USDC for it. These are two actual replacement positions. The receipt charges A 1.200001 USDC and B one millionth of a USDC.” |
| 1:20–1:45 | **Comparison**, then same-direction controls. Keep the gas scope visible. | “Switch off crossing and repeat the same batch from the same opening state. Both vaults pay 4.8 USDC more, and external inventory rises to 1.8 WETH-equivalent. Crossing used 3,619 more call gas. Now point both sales the same way. Nothing crosses, both costs stay flat, and the matcher adds 68 gas.” |
| 1:45–2:10 | Show RFQ wait and fresh quote, then the mined single receipt at block 30. Highlight epochs A 2→3 and B 2→2. | “This queue has a ten-second limit. With no available partner the solver refreshes the single quote. Here A accepts 1,997 USDC for one WETH and is charged 3.000001 USDC. B’s position stays put. In our separate synthetic hour, zero of seven eligible requests matched. That is why the standalone path matters.” |
| 2:10–2:40 | Show R1 with the passing Foundry test. Cut to the paused, stale connected LP withdrawal. Then show the migrated deployment’s two ordinary full-exit receipts side by side, with the captions below. | “Raise B’s required liquidity until the new position cannot satisfy it. The whole paired update reverts, including payments. Now watch an LP exit on another rehearsal with the other cohort closed, management paused and the feed stale. Both assets are still withdrawable. In the mined lifecycle, each holder withdrew separately and both share supplies reached zero.” |
| 2:40–3:00 | Show run ID, mined chain ID, fork anchor, source links and receipt download. End with the review invitation. | “These are local receipts and a fixed-block fork rehearsal. The public pieces to try are the typed intent, the settlement decoder and the reproducible controls. Would you spend fifteen minutes reviewing a transition from your strategy, the longest you would wait, and what you would actually execute instead?” |

## Presenter’s evidence sheet

**Controlled Foundry comparison.** These figures come from the final flow release at source `cbed812`. Both columns use the same opening state and signed objectives. Convention is WETH fixture first (18 decimals), USDC fixture second (6). Each vault’s signed action-cost ceiling is 100 USDC, explicit fee ceiling 5 USDC, and minimum replacement liquidity 1 unit. Actual explicit fees for both legs are zero. “External” means value of externally sold inventory at the controlled reference. These gas figures cover clearinghouse execution and exclude intrinsic transaction and calldata gas. Network fees and realized operator savings are unknown. [Benchmark input](../test/Benchmark.t.sol) · [Signed bounds](../test/helpers/NativeFixture.sol) · [Verified run](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/runs/vennor-flow-release/release.md)

| Measurement | Crossing | Crossing disabled |
|---|---:|---:|
| Opposite sales, external WETH-equivalent | 0.2 | 1.8 |
| Charged to A / B, USDC | 1.200001 / 0.000001 | 6.000001 / 4.800001 |
| Opposite sales, call gas | 1,704,724 | 1,701,105 |
| Same direction, external WETH-equivalent | 1.5 | 1.5 |
| Charged to A / B, USDC | 6.000001 / 3.000001 | 6.000001 / 3.000001 |
| Same direction, call gas | 1,626,176 | 1,626,108 |

**Mined deployment.** The Anvil lifecycle was regenerated on the current contracts from source `10bf14d` with uncommitted changes. It awaits the clean record the owner’s commit allows; that record may change the block numbers and the revision. It uses a different solver quote from the benchmark. Block 27’s paired receipt charges A **0.600001** USDC and B **0.000001** USDC. Block 30’s single charges A **3.000001** USDC. At blocks 31 and 32, A’s holder receives **17.999999999999999997 WETH + 43,996.399997 USDC** and B’s holder receives **20.799999999999999998 WETH + 38,399.999998 USDC**. Each receipt carries its full transaction hash. Show the mined records when reporting those amounts. [Seed](../deployments/31337/solar/seeded-pair.json) · [Seven lifecycle stages](../deployments/31337/solar/lifecycle.json)

**Separate scene sources.** R1 is an expected-revert Foundry case with no mined rejection receipt. The queue evidence records a single ten-second wait, a fresh full-input quote and a mined single. The connected withdrawal records the paused/stale/expired and closed-peer conditions on a separate snapshot. The synthetic hour comes from a frozen decision tape. The fork uses real Unichain Sepolia dependency state at block 69,041,742, with a controlled oracle and simulated Vennor deployments. Keep these captions on cuts between sources. [R1 and paused-exit tests](../test/NativeSettlement.t.sol) · [RFQ clock and quote](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/rfq-rehearsal.json) · [Connected LP receipt](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/evidence/connected-journeys.json) · [Causal study](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md) · [Fork record](../deployments/1301/solar/fork-result.json)

## Replay before recording

For the offline cut, restore the recorded run from a full Git clone, regenerate the report and verify the published checksum. Open `evidence/runs/vennor-flow-release/review.html` in a browser. The [web console](../web/README.md) provides the interactive Transition, Comparison and Guarantees views. Its downloadable run has SHA-256 `c567416285837dab173c10374fa771664d08c3ea9a281d464732f650b745b8aa`. Use the [deployment guide](DEPLOYMENT.md) to reproduce the mined lifecycle in a fresh disposable node. Run these checks from the implementation root with the [pinned dependencies](../DEPENDENCIES.md).

```sh
run=evidence/runs/vennor-flow-release
if [ ! -d "$run" ]; then
  git archive 3624341424e6be21f282b48049d54088f8617171 "$run" ":(exclude)$run/review.html" | tar -x
fi
python3 scripts/export_review.py --manifest "$run/run.json" --output "$run/review.html" &&
  printf '%s  %s\n' 142f3891ae3177fff06765db472d629bc38b982a7745848a0a83886bbe056a9a "$run/review.html" | shasum -a 256 -c -

forge build --offline
bun sdk/scripts/verify-lifecycle.ts deployments/31337/solar/seeded-pair.json deployments/31337/solar/lifecycle.json
forge test --offline --match-contract '^NativeSettlementTest$' --match-test 'test(LateFailureRollsBackBothPositionsAndTransfers|InKindExitWorksWithPausedManagementAndStaleOracle)' -vv
```

The verifier should list seed, two activations, paired, single and two exits, with three unique authorizations. Until the clean record exists it rejects the regenerated one with “Evidence mismatch: clean source revision”. Both focused Forge tests should pass. Keep the downloaded run, the LP receipt and the RFQ receipt open before recording so the presentation can continue offline.

To replay the synthetic hour, run the study checks from a separate checkout of `be20f7828282b8d44e39c2177782644e1b205ffa`. [Archived study commands](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/model/README.md#causal-execution-study)
