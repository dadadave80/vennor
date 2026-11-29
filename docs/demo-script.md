# Vennor demo scripts

**Independent strategies. Coordinated liquidity.** Two curators manage two vaults in one native Uniswap v4 pool. Each can rebalance independently. When their instructions overlap, the solver can cross inventory while each vault enforces its own limits.

## Ninety-second cut

| Time | Show | Say |
|---|---|---|
| 0:00–0:12 | Title, two vaults, one pool. Keep “Recorded execution · local test assets” visible. | “These two curators want different ranges. Each can move independently. Vennor lets them exchange the inventory they already need as part of the same range change.” |
| 0:12–0:25 | Instruction cards. A sells 1 WETH, minimum 1,990 USDC. B sells 1,600 USDC, minimum 0.79 WETH. Point to the separate LP withdrawal action. | “Each curator signs a price band, an output floor and a cost cap. An LP owns shares and can withdraw both assets without waiting for a curator.” |
| 0:25–0:43 | **Transition → Internal crossing.** Show old ranges, matched flows, solver residual and the two installed ranges in the benchmark below. | “The vaults remove their old liquidity. They cross point eight WETH against sixteen hundred USDC. The solver buys the remaining point two WETH for three hundred ninety-eight point eight USDC. Each vault installs its own new range.” |
| 0:43–0:58 | **Comparison.** Put both columns of the controlled comparison below on screen, including the two vault charges and call gas. | “With crossing, external inventory falls from one point eight WETH-equivalent to point two. Each vault pays less in this example. Crossing costs 5,553 additional call gas. The spread here is synthetic.” |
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
| 1:20–1:45 | **Comparison**, then same-direction controls. Keep the gas scope visible. | “Switch off crossing and repeat the same batch from the same opening state. Both vaults pay 4.8 USDC more, and external inventory rises to 1.8 WETH-equivalent. Crossing used 5,553 more call gas. Now point both sales the same way. Nothing crosses, both costs stay flat, and the matcher adds 74 gas.” |
| 1:45–2:10 | Show RFQ wait and fresh quote, then the mined single receipt at block 28. Highlight epochs A 2→3 and B 2→2. | “This queue has a ten-second limit. With no available partner the solver refreshes the single quote. Here A accepts 1,997 USDC for one WETH and is charged 3.000001 USDC. B’s position stays put. In our separate synthetic hour, zero of seven eligible requests matched. That is why the standalone path matters.” |
| 2:10–2:40 | Show R1 with the passing Foundry test. Cut to the paused, stale connected LP withdrawal. Then show the migrated deployment’s two ordinary full-exit receipts side by side, with the captions below. | “Raise B’s required liquidity until the new position cannot satisfy it. The whole paired update reverts, including payments. Now watch an LP exit on another rehearsal with the other cohort closed, management paused and the feed stale. Both assets are still withdrawable. In the mined lifecycle, each holder withdrew separately and both share supplies reached zero.” |
| 2:40–3:00 | Show run ID, mined chain ID, fork anchor, source links and receipt download. End with the review invitation. | “These are local receipts and a fixed-block fork rehearsal. The public pieces to try are the typed intent, the settlement decoder and the reproducible controls. Would you spend fifteen minutes reviewing a transition from your strategy, the longest you would wait, and what you would actually execute instead?” |

## Presenter’s evidence sheet

**Controlled Foundry comparison.** Both columns use the same opening state and signed objectives. Convention is WETH fixture first (18 decimals), USDC fixture second (6). Each vault’s signed action-cost ceiling is 100 USDC, explicit fee ceiling 5 USDC, and minimum replacement liquidity 1 unit. Actual explicit fees for both legs are zero. “External” means value of externally sold inventory at the controlled reference. These gas figures cover clearinghouse execution and exclude intrinsic transaction and calldata gas. Network fees and realized operator savings are unknown. [Benchmark input](../test/Benchmark.t.sol) · [Signed bounds](../test/helpers/NativeFixture.sol) · [Verified run](../evidence/runs/vennor-deploy-script/release.md)

| Measurement | Crossing | Crossing disabled |
|---|---:|---:|
| Opposite sales, external WETH-equivalent | 0.2 | 1.8 |
| Charged to A / B, USDC | 1.200001 / 0.000001 | 6.000001 / 4.800001 |
| Opposite sales, call gas | 1,721,689 | 1,716,136 |
| Same direction, external WETH-equivalent | 1.5 | 1.5 |
| Charged to A / B, USDC | 6.000001 / 3.000001 | 6.000001 / 3.000001 |
| Same direction, call gas | 1,661,590 | 1,661,516 |

**Mined deployment.** The Anvil lifecycle at source `472cba0` uses a different solver quote from the benchmark. Block 25’s paired receipt charges A **0.600001** USDC and B **0.000001** USDC. Block 28’s single charges A **3.000001** USDC. At blocks 29 and 30, A’s holder receives **17.999999999999999997 WETH + 43,996.399997 USDC** and B’s holder receives **20.799999999999999998 WETH + 38,399.999998 USDC**. Each receipt carries its full transaction hash. Show the mined records when reporting those amounts. [Seed](../deployments/31337/template-deploy/seeded-pair.json) · [Seven lifecycle stages](../deployments/31337/template-deploy/lifecycle.json)

**Separate scene sources.** R1 is an expected-revert Foundry case with no mined rejection receipt. The queue evidence records a single ten-second wait, a fresh full-input quote and a mined single. The connected withdrawal records the paused/stale/expired and closed-peer conditions on a separate snapshot. The synthetic hour comes from a frozen decision tape. The fork uses real Unichain Sepolia dependency state at block 69,041,742, with a controlled oracle and simulated Vennor deployments. Keep these captions on cuts between sources. [R1 and paused-exit tests](../test/NativeSettlement.t.sol) · [RFQ clock and quote](../evidence/rfq-rehearsal.json) · [Connected LP receipt](../evidence/connected-journeys.json) · [Causal study](../research/results/report.md) · [Fork record](../deployments/1301/template-deploy/fork-result.json)

## Replay before recording

Open the self-contained [portable benchmark report](../evidence/runs/vennor-deploy-script/review.html) in a browser for an offline cut. The [web console](../web/README.md) provides the interactive Transition, Comparison and Guarantees views. Its downloadable run has SHA-256 `4027a48a6fdb2cf35943db794cbca914814570ab61f1caab3b8a898a9d46829e`. Use the [deployment guide](DEPLOYMENT.md) to reproduce the mined lifecycle in a fresh disposable node. Run these checks from the implementation root with the [pinned dependencies](../DEPENDENCIES.md).

```sh
forge build --offline
bun sdk/scripts/verify-lifecycle.ts deployments/31337/template-deploy/seeded-pair.json deployments/31337/template-deploy/lifecycle.json
forge test --offline --match-contract '^NativeSettlementTest$' --match-test 'test(LateFailureRollsBackBothPositionsAndTransfers|InKindExitWorksWithPausedManagementAndStaleOracle)' -vv
python3 -m model.study --check
```

The verifier should list seed, two activations, paired, single and two exits, with three unique authorizations. Both focused Forge tests should pass. Keep the downloaded run, the LP receipt and the RFQ receipt open before recording so the presentation can continue offline.
