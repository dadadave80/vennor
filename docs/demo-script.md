# Vennor demo scripts

**Independent strategies. Coordinated liquidity.** Two curators manage two vaults in one native Uniswap v4 pool. Each can rebalance independently. When their instructions overlap, the solver can cross inventory while each vault enforces its own limits.

## Five-minute cut: the flow route

Every figure on screen carries its scope: real-data study, fixture, or testnet. The two shorter cuts below show the earlier crossing benchmark.

| Time | Show | Say |
|---|---|---|
| 0:00–0:50 | **Problem.** The flow-coverage section of the home page and [the study](flow-coverage.md). Keep its scope line visible. | “We looked at 30 days of Uniswap v3 rebalances on mainnet: 975 rebalances by 115 managers; the 657 legs come from 109 of them, and 330 of those legs, 42.7% of leg USD, are inferred from position changes. Waiting for another manager’s opposite trade almost never works: within an hour, at most 5.87% of leg volume in any of the three pools could net. Public swaps in the same pool carry far more of the token a manager sells. That is an upper bound that ignores price limits. And the flow is not special to rebalance moments: coverage measured before each leg is higher than after it in 4 of the 12 pool and window cells. The study measures coverage and the cost managers paid. It does not measure savings.” |
| 0:50–2:00 | **Mechanism.** The lifecycle diagram in [the flow route](flow-route.md#lifecycle). Point to the curator’s `FlowIntent`, the escrowed claims, then a public swap and its `OrderFilled`. | “The curator signs a flow intent. The vault parks the amount to sell inside the pool as claims, and the hook may sell exactly that much. When a stranger swaps the other way, the hook fills them from the order at the pool’s own price plus the fee, never below the vault’s floor. The curator signs a second time to settle the rest: the peer vault can cross it and a solver pays for what is left. The pool can also use its own price as the reference, one tick per second, only while liquidity backs it.” |
| 2:00–3:00 | **Live testnet transactions.** Awaits the owner’s Unichain Sepolia broadcast; until then show the fork rehearsal table in [the flow route](flow-route.md#measured-on-the-final-contracts) and caption it “Loopback fork of Unichain Sepolia”. | Fork caption: “On a fork of Unichain Sepolia, three public swaps through the Universal Router filled the order in full, even the one sent at its raw gas estimate. Each used 168,498 gas. The settlement credited exactly the sum of the fills.” After the broadcast, replace this row with the explorer links from [TESTNET.md](TESTNET.md). |
| 3:00–4:15 | **Safety.** An LP exit with a flow open; then the [stated limits](flow-route.md#stated-limits). | “Any shareholder can exit in kind at any time, unless the share is worth zero atoms of both tokens; the exit closes the flow and pays a share of the escrowed claims. No swap can happen until both curators consent to opening, and the consent lasts an hour at most. Here is what it does not protect: the signed band is the only tie to the outside market, a resting order can be picked off when the market jumps by more than the fee, and a curator must never sign a flow while the pool is closed.” |
| 4:15–5:00 | **Evidence.** The test totals, the flow rehearsal record and the evidence console. | “Every number you saw comes from a recorded run, with its scope. The full release run on these contracts follows the owner’s commit, and its figures will replace the older benchmark in the console.” |

The flow rehearsal record is [evidence/flow-rehearsal.json](../evidence/flow-rehearsal.json). It comes from an uncommitted source tree; regenerate it after the owner’s commit before recording.

## Ninety-second cut

| Time | Show | Say |
|---|---|---|
| 0:00–0:12 | Title, two vaults, one pool. Keep “Recorded execution · local test assets” visible. | “These two curators want different ranges. Each can move independently. Vennor lets them exchange the inventory they already need as part of the same range change.” |
| 0:12–0:25 | Instruction cards. A sells 1 WETH, minimum 1,990 USDC. B sells 1,600 USDC, minimum 0.79 WETH. Point to the separate LP withdrawal action. | “Each curator signs a price band, an output floor and a cost cap. An LP owns shares and can withdraw both assets without waiting for a curator.” |
| 0:25–0:43 | **Transition → Internal crossing.** Show old ranges, matched flows, solver residual and the two installed ranges in the benchmark below. | “The vaults remove their old liquidity. They cross point eight WETH against sixteen hundred USDC. The solver buys the remaining point two WETH for three hundred ninety-eight point eight USDC. Each vault installs its own new range.” |
| 0:43–0:58 | **Comparison.** Put both columns of the controlled comparison below on screen, including the two vault charges and call gas. | “With crossing, external inventory falls from one point eight WETH-equivalent to point two. Each vault pays less in this example. Crossing costs 3,641 additional call gas. The spread here is synthetic.” |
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
| 1:20–1:45 | **Comparison**, then same-direction controls. Keep the gas scope visible. | “Switch off crossing and repeat the same batch from the same opening state. Both vaults pay 4.8 USDC more, and external inventory rises to 1.8 WETH-equivalent. Crossing used 3,641 more call gas. Now point both sales the same way. Nothing crosses, both costs stay flat, and the matcher adds 68 gas.” |
| 1:45–2:10 | Show RFQ wait and fresh quote, then the mined single receipt at block 30. Highlight epochs A 2→3 and B 2→2. | “This queue has a ten-second limit. With no available partner the solver refreshes the single quote. Here A accepts 1,997 USDC for one WETH and is charged 3.000001 USDC. B’s position stays put. In our separate synthetic hour, zero of seven eligible requests matched. That is why the standalone path matters.” |
| 2:10–2:40 | Show R1 with the passing Foundry test. Cut to the paused, stale connected LP withdrawal. Then show the migrated deployment’s two ordinary full-exit receipts side by side, with the captions below. | “Raise B’s required liquidity until the new position cannot satisfy it. The whole paired update reverts, including payments. Now watch an LP exit on another rehearsal with the other cohort closed, management paused and the feed stale. Both assets are still withdrawable. In the mined lifecycle, each holder withdrew separately and both share supplies reached zero.” |
| 2:40–3:00 | Show run ID, mined chain ID, fork anchor, source links and receipt download. End with the review invitation. | “These are local receipts and a fixed-block fork rehearsal. The public pieces to try are the typed intent, the settlement decoder and the reproducible controls. Would you spend fifteen minutes reviewing a transition from your strategy, the longest you would wait, and what you would actually execute instead?” |

## Presenter’s evidence sheet

**Controlled Foundry comparison.** These figures come from run `vennor-solar-release` (source `0d63496`), before the flow route. The run on the current contracts, `vennor-flow-release`, will replace them after the owner’s commit. Both columns use the same opening state and signed objectives. Convention is WETH fixture first (18 decimals), USDC fixture second (6). Each vault’s signed action-cost ceiling is 100 USDC, explicit fee ceiling 5 USDC, and minimum replacement liquidity 1 unit. Actual explicit fees for both legs are zero. “External” means value of externally sold inventory at the controlled reference. These gas figures cover clearinghouse execution and exclude intrinsic transaction and calldata gas. Network fees and realized operator savings are unknown. [Benchmark input](../test/Benchmark.t.sol) · [Signed bounds](../test/helpers/NativeFixture.sol) · [Verified run](../evidence/runs/vennor-solar-release/release.md)

| Measurement | Crossing | Crossing disabled |
|---|---:|---:|
| Opposite sales, external WETH-equivalent | 0.2 | 1.8 |
| Charged to A / B, USDC | 1.200001 / 0.000001 | 6.000001 / 4.800001 |
| Opposite sales, call gas | 1,592,272 | 1,588,631 |
| Same direction, external WETH-equivalent | 1.5 | 1.5 |
| Charged to A / B, USDC | 6.000001 / 3.000001 | 6.000001 / 3.000001 |
| Same direction, call gas | 1,533,624 | 1,533,556 |

**Mined deployment.** The Anvil lifecycle was regenerated on the current contracts from source `10bf14d` with uncommitted changes. It awaits the clean record the owner’s commit allows; that record may change the block numbers and the revision. It uses a different solver quote from the benchmark. Block 27’s paired receipt charges A **0.600001** USDC and B **0.000001** USDC. Block 30’s single charges A **3.000001** USDC. At blocks 31 and 32, A’s holder receives **17.999999999999999997 WETH + 43,996.399997 USDC** and B’s holder receives **20.799999999999999998 WETH + 38,399.999998 USDC**. Each receipt carries its full transaction hash. Show the mined records when reporting those amounts. [Seed](../deployments/31337/solar/seeded-pair.json) · [Seven lifecycle stages](../deployments/31337/solar/lifecycle.json)

**Separate scene sources.** R1 is an expected-revert Foundry case with no mined rejection receipt. The queue evidence records a single ten-second wait, a fresh full-input quote and a mined single. The connected withdrawal records the paused/stale/expired and closed-peer conditions on a separate snapshot. The synthetic hour comes from a frozen decision tape. The fork uses real Unichain Sepolia dependency state at block 69,041,742, with a controlled oracle and simulated Vennor deployments. Keep these captions on cuts between sources. [R1 and paused-exit tests](../test/NativeSettlement.t.sol) · [RFQ clock and quote](../evidence/rfq-rehearsal.json) · [Connected LP receipt](../evidence/connected-journeys.json) · [Causal study](../research/results/report.md) · [Fork record](../deployments/1301/solar/fork-result.json)

## Replay before recording

Open the self-contained [portable benchmark report](../evidence/runs/vennor-solar-release/review.html) in a browser for an offline cut. The [web console](../web/README.md) provides the interactive Transition, Comparison and Guarantees views. Its downloadable run has SHA-256 `f50f310d7ffb0b65fd3cbf9f66cf99cedebeb0aef3d83d718a0b0986e7fb9d0b`. Use the [deployment guide](DEPLOYMENT.md) to reproduce the mined lifecycle in a fresh disposable node. Run these checks from the implementation root with the [pinned dependencies](../DEPENDENCIES.md).

```sh
forge build --offline
bun sdk/scripts/verify-lifecycle.ts deployments/31337/solar/seeded-pair.json deployments/31337/solar/lifecycle.json
forge test --offline --match-contract '^NativeSettlementTest$' --match-test 'test(LateFailureRollsBackBothPositionsAndTransfers|InKindExitWorksWithPausedManagementAndStaleOracle)' -vv
python3 -m model.study --check
```

The verifier should list seed, two activations, paired, single and two exits, with three unique authorizations. Until the clean record exists it rejects the regenerated one with “Evidence mismatch: clean source revision”. Both focused Forge tests should pass. Keep the downloaded run, the LP receipt and the RFQ receipt open before recording so the presentation can continue offline.
