# The flow route

A curator can rest part of a rebalance inside the pool's hook. Public swaps in the opposite direction fill it. The curator's second signature then settles what is left through the clearinghouse, where it can cross with the peer vault and the solver supplies the rest. This page describes the mechanism, the order of events, what the contracts guarantee and every limit the design states. Read the limits before you use the route.

Sources: the contracts in `src/`, the tests named below and the measured runs cited in each figure. Where this page and the contracts differ, the contracts win.

## What the hook does

1. **Price reference, opt in per pair.** A pair created with `oracle = 0` uses its own hook as the reference for both vaults. Before the first swap of each block, the hook records the pool's tick, moving at most one tick per second from its last mark and only while in-range liquidity backs it. `read()` serves that mark through `IReferenceOracle`. Pairs with an external oracle keep working as before.
2. **Flow-filled rebalances.** A curator signs a `FlowIntent`. The vault escrows the amount to sell as its own ERC-6909 claims at the PoolManager and gives the hook an exact allowance. When a swap in the opposite direction arrives, `beforeSwap` sells from that allowance at the pre-swap spot price plus the pool fee. A fill is never below the vault's reference at open or the signed rate. The whole fee on filled volume goes to the filling vault.
3. **Vault-only liquidity and a trading gate.** Only the two registered vaults can add or remove liquidity. No swap is possible until both vaults have left Setup and each Active vault is `openable()`: its curator's opening consent is live, management is not paused, the mandate has not expired and the reference check passes. The swap that opens trading emits `TradingOpened` and records `openedAt()`.

## Lifecycle

```
createPair (cfg.oracle = 0 for a hook-referenced pair)
  │
  ├─ each curator: vault.approveOpen(validUntil)           consent, at most one hour ahead
  ├─ anyone:       vault.activate(...)                     both vaults, after the deposit window
  ├─ first public swap                                     TradingOpened, hook.openedAt() set once
  │
  ├─ curator signs FlowIntent (validAfter > openedAt)
  ├─ anyone:       clearinghouse.openFlow(intent, sig)     nonce spent; claims escrowed;
  │                                                        hook allowance; OrderPosted; FlowOpened
  ├─ public swaps in the opposite direction                OrderFilled each; sell claims burnt,
  │                                                        buy claims minted to the vault
  │
  └─ the flow ends in exactly one of three ways
       ├─ resume: curator signs the plain Intent of the same struct;
       │          execute / executeSingle sweeps the order, credits the fills,
       │          crosses with the peer, the solver pays for the rest
       │          → FlowClosed, FlowSettled, VaultSettled
       ├─ close:  vault.closeFlow()  curator any time; anyone after the flow's
       │          deadline or mandate expiry → FlowClosed
       └─ exit:   any shareholder's exit closes the flow first, then pays pro rata
```

Who signs what:

| Step | Signature | Spends the nonce |
|---|---|---|
| Rest the order | Curator's EIP-712 `FlowIntent` over the same 17 fields as `Intent` | Yes |
| Settle the remainder | Curator's plain `Intent` over the same struct; its `FlowIntent` digest must equal the open flow's id | No (already spent) |
| Revoke the resume | `closeFlow()`; `cancelNonce` cannot, because the nonce was spent at open | — |

With no flow open, `execute` and `executeSingle` behave and emit exactly as before.

## When an order fills

A swap is offered to the resting orders only when all of these hold, checked in `VennorHook.fill`:

- the hook marked the reference in this block with liquidity behind it (the fill gate);
- the pool fee is below 100%, and the swapper's price limit is neither already crossed nor the minimum or maximum price;
- spot is no worse for the vault than the reference tick;
- on a hook-referenced pair, in-range liquidity is not zero.

Each order then fills only if it is on the opposite side to the swap, its deadline is live, the vault's allowance to the hook is not zero, and the rate after rounding is no worse than its limit. An order whose allowance is spent or whose deadline has passed is cleared. With two fillable orders, the one posted earlier fills first. When the gate is shut, for example because spot has moved past the reference, the swap goes to the pool unchanged; the gate reopens when the reference catches up.

## Settlement arithmetic

- Fills are credited from the vault's own measurements: `FlowClosed.sold` equals the sum of `OrderFilled.sold` in the flow's window.
- Peer crossing uses `sellAmount − flowSell`. The solver's quote covers the whole unmatched part, and the clearinghouse scales it to what flow left: `residualBuy = ceil(plan.residualBuy × residualSell / unmatched)`. A fully filled order settles with a zero residual.
- Minimum output: `flowBuy + matchedBuy + residualBuy ≥ minBuyAmount`. When either flow amount is non-zero, `matchedBuy + residualBuy` must also meet the pro rata share of `minBuyAmount`. This stops a solver taking the surplus flow earned.
- Charged cost: `max(loss, cost) + flowLoss`, where `flowLoss` values the fills at the reference at open. An honest fill never produces a non-zero `flowLoss`.

## What the contracts guarantee

- An in-kind exit pays pro rata on everything the vault holds, including wallet balances, position and claims, and closes an open flow. An exit of a share worth zero atoms of both tokens reverts `MinimumNotMet`.
- An ordinary public swap never reverts because of the hook, apart from `PoolNotOpen` and, on hook-referenced pairs, `LiquidityExhausted`. A fill that fails for any reason leaves the swap to the pool (`test_failedFillLeavesTheSwapToThePool`).
- Once trading is open, the swap path calls only the PoolManager. The one swap that opens trading reads both vaults, and through `openable()` their oracle.
- A swap filled by an order is never worse for the swapper than the same swap in a pool with no order (`test/Flow.t.sol`).
- On a hook-referenced pair the factory requires `fee ≥ 100` and each mandate's `maxSpotDeviation ≤ fee / 100 − 1` ticks: 29 at 0.30%, 4 at 0.05%, 0 at 0.01%. Inside that cap, a push, a rebalance and the return push in one block never leave the rebalancing vault worse than the same rebalance without the push, beyond one atom (fuzzed in `test/refute/` and `test/review3/`).
- On a hook-referenced pair, `openFlow` reverts `PoolNotOpen` unless the `FlowIntent`'s `validAfter` is later than the second trading opened. This refuses an intent that is valid at or before the opening. It does not prove when the intent was signed; see the limits.
- `postOrder` reverts until trading is open, so no order rests at the moment the creation price first meets the market. A flow opened soon after, before any swap has moved the price, can still rest at that price; see the limits.

## Measured on the final contracts

These are fixture and rehearsal figures, not public-network figures. The release benchmark on the final contracts (run `vennor-flow-release`) and the public Unichain Sepolia lifecycle have not run yet.

| What | Figure | Scope and source |
|---|---|---|
| Fork lifecycle | `approveOpen` ×2, activate ×2, opening swap, `openFlow`, three fills, `executeSingle`, two exits; every transaction status 1 | Loopback Anvil forked from Unichain Sepolia block 69,041,742; Universal Router 2.1.x. Report 22, "Final contracts", rehearsal table |
| Fill gas used, Universal Router | 168,498 at each of three limits: 1,000,000, forge's default of 246,428, and the raw `cast estimate` of 176,156. All three filled in full | Same fork. Report 22, "Final contracts", table rows "fill" |
| Least gas for a filled swap | 142,531 with one order resting against 129,317 with none: 13,214 more. 286 sampled limits from that least value to 1.5 times it: none reverted, none filled differently | Fork test, full fill, one order, buy-side claim seeded at open. Report 22, "Final contracts", fork-tests list |
| Settlement of the remainder | 733,312 gas used; `FlowSettled` equals the sum of the three fills | Same fork. Report 22, "Final contracts", row "settle executeSingle" |
| Fills through `PoolSwapTest` on a hook-referenced pair | Sent at their own estimate of 153,444; used 150,590; each carried one `OrderFilled` | Loopback Anvil, `--reference hook --flow-check`. Report 30, section 1, "What the record shows" |
| Resume of a flow on a hook-referenced pair | An estimate taken in the block of the last fill gave 905,691 and the resume reverted one block later. A fresh estimate of 907,055 sent with a 20% margin used 708,640 | Same rehearsal. Report 30, section 1, "Resume gas" and finding 1 |
| Runtime sizes (limit 24,576 bytes) | VaultDeployer 19,656 · StrategyVault 15,106 · ClearinghouseDeployer 12,441 · PairClearinghouse 11,455 · HookDeployer 9,561 · VennorHook 8,383 · VennorFactory 7,159 | `forge build --offline --sizes`, Solar 0.3.1, 1,500 runs; equal to report 30, section 4 |
| Test suites | forge 502 passed; sdk 72; agents 73; web 66 | Report 30, "Suite totals" |

The settlement figures above are from a source tree that was not yet committed. The flow benchmark scenario `flow-then-settle` exists as a dev candidate only; its figures will come from run `vennor-flow-release` (Task 14).

## Stated limits

These are the limits the design states. The ones found in review are each pinned by a `test_statedLimit_*` test in `test/refute/` or `test/review4/`; the factory-oracle and signing rules are operating rules that no contract can check.

### Ties to the outside market

- **The pool prices itself.** With the hook as reference, cost caps and the loss budget are measured against a price the pool itself sets. The curator's signed price band and `minBuyAmount` are the only ties to the outside market. The contract cannot check an outside price for the curator.
- **Pick-off.** A resting order can be picked off when the outside market jumps by more than the fee before the reference catches up. The loss is bounded by the order size times the jump, and by the signed band.
- **Held push.** The reference follows the pool at one tick per second. A push held for h seconds lets a rebalance or a flow install up to h ticks further from the market than the cap allows. The signed band and the intent's deadline bound it. On a hook-referenced pair, sign a band narrower than the fee and a deadline of seconds. The same-block guarantee above does not cover a push held across blocks.
- **Who opens a signed flow.** Whoever holds a signed `FlowIntent` chooses when it opens. Holding a push for n seconds opens it up to n ticks from the market, inside the signed band.
- **Tick-floor reference.** The reference is the price at the floor of its tick, and the vault compares whole ticks. A rebalance selling token0 while the honest price sits higher in that tick settles below it with no push at all, by up to one tick of the value sold.
- **One-wei push.** With the honest price exactly on a new range's lower edge and the old position out of range, a one-wei push costs the vault exactly one token1 atom and costs the pusher two.
- **External-oracle pairs.** There, `maxSpotDeviation` keeps its meaning as the per-rebalance displacement budget; the cap above applies only to hook-referenced pairs.

### Opening a hook-referenced pair

- **The other side chooses the opening moment.** While a curator's consent is live, the other side chooses when the frozen creation price meets the market, by becoming ready last. The loss grows with the square of the price drift inside the window. The window is at most an hour. Keep it to minutes and revoke with `approveOpen(0)` when the market moves.
- **A flow opened before the first price move rests at the creation price.** `openFlow` refuses a `FlowIntent` valid at or before the opening second. Until a swap first moves spot after the opening, the reference is still the creation price, and a flow opened then, signed before or after the opening, rests at it. Measured: −21 bps of the vault on a one-token0 order with the market 900 ticks away (`test/review4/Review4Opening.t.sol:61`). Rule for curators and agents: never sign a `FlowIntent` while the pool is closed, and centre its price band on the outside market, not on the pool, so the band refuses the frozen price.
- **A plain `Intent` signed before the opening** has the same exposure: its signed band and `minBuyAmount` are its only ties to the market.
- **A closed pool stays closed.** An Active vault that is not `openable()` (consent lapsed, paused, mandate expired, or on an external-oracle pair its oracle stale or out of bounds) keeps the pool closed until that changes or its last share exits. Mandate expiry does not release it. When both mandates share one expiry, a peer that expired in Setup cannot release the pool either. A curator who pauses in Setup holds the peer's swap fees closed until that vault's mandate expires. Everyone can exit in kind throughout.
- **Curators send transactions.** `approveOpen` is a call from the curator's address. A curator that can only sign, such as an ERC-1271 wallet with no way to call, can never open its vault.
- **Factory oracle (deployment rule).** A pair that wants the hook as its reference passes `oracle = 0`. The factory's own oracle must not be, read from, or forward to a VennorHook: a forwarder passes the factory's checks and skips both the displacement cap and the opening rule. No contract check can tell a forwarder apart.

### Swaps and gas

- **Swaps can revert on hook-referenced pairs.** A swap larger than the in-range liquidity reverts `LiquidityExhausted` instead of filling partially. When the outside market leaves both ranges, the pool price stays pinned at the range edge until a vault recentres.
- **Gapped ranges.** With non-overlapping ranges, a partial fill whose remainder ends exactly at a range edge facing the gap reverts `LiquidityExhausted`, where the same swap with no order crosses the gap (`test/FlowGappedRanges.t.sol`).
- **No gas floor.** A gas estimate taken while the order rests includes the fill, and a swap sent at that estimate fills. A swap whose gas limit was fixed when no fill was due, and that lands when one is due, needs the fill's extra gas and reverts without it. That happens when an order is posted in between, and when the fill gate reopens. On the final contracts, a fully filled swap through the Universal Router needed 13,214 more gas than with no order (table above). On external-oracle pairs, a swap that takes the pool's whole liquidity needs the fill's gas on top of a long tick walk.
- **Resting orders cost strangers gas.** While an order rests and cannot fill (its limit not reached, or a remainder too small to clear its limit after rounding), every swap in the opposite direction pays extra gas to read it. The order clears at settlement, at close or at its deadline.
- **Fills are not in `Swap` volume.** A full fill emits the PoolManager's `Swap` event with zero amounts, so volume indexed from `Swap` events misses fills. `OrderFilled` and the two ERC-6909 `Transfer` events carry them.
- **Quotes include the fill.** A minimum output derived from such a quote, sent with a gas limit that is not a fresh estimate of the same calldata, can fail the router's minimum-output check.
- **Send a resume with a gas margin.** A resume's gas depends on the block it lands in. One sent at a bare estimate from the previous block reverted in the rehearsal; with a 20% margin it passed (table above).

### Settlement

- **Paired resume.** In `execute`, a fill landing on either vault's order between a solver's simulation and inclusion changes which leg carries a residual. The plan can then revert `InvalidFill` or clear a residual below the rate the solver priced. The signed minimums still hold in aggregate. Settle flow legs singly with `executeSingle`, which scales correctly, and retry a paired resume.
- **Revoking a resume.** `closeFlow` revokes the curator's resume signature. `cancelNonce` does not, because the flow's nonce was spent at `openFlow`.
- **Rebalance interval.** `openFlow` waits out `minRebalanceInterval` after a settlement. Opening and closing a flow do not restart it. Each flow needs its own signed `FlowIntent`.
- **Order size.** `maxIdleBps` caps the order: escrowed claims count as idle.

### Accounting and exit

- **Any exit closes the flow.** An exit by any shareholder closes an open flow.
- **Gifted claims.** Buy-token claims that anyone mints to a vault while its flow is open count as bought and are paid to shareholders. A gift large enough to break `maxIdleBps` blocks the resume, but not the close or the exit.
- **Zero-atom exit.** An exit of a share worth zero atoms of both tokens reverts `MinimumNotMet`, with or without a flow.
- **The seeded atom.** A vault's first flow in each direction seeds one atom of the token it buys as an ERC-6909 claim, so the first fill costs the same as later ones. That atom stays with the vault after settlement and exit. It is never counted as bought or paid out.
- **Fee on filled volume.** The whole pool fee on filled volume goes to the filling vault. The peer earns no LP fee and no protocol fee is taken on that volume.

## Reproduce

From the implementation root, with the pinned tools on PATH:

```sh
export PATH="$PWD/tooling:$PATH"
forge test --offline --match-path 'test/Flow*.t.sol'
forge test --offline --match-test 'test_statedLimit_'
python3 scripts/rehearse_deployment.py --reference hook --flow-check --output /tmp/vennor-flow/seeded-pair.json --flow-output /tmp/vennor-flow/flow-rehearsal.json
```

The rehearsal deploys a hook-referenced pair on a loopback Anvil, opens trading, rests and fills two flows with public swaps, resumes the first with the curator's `Intent` signature and closes the second. It writes the record the table above cites. The fork test `script/fork/UnichainFlowLifecycle.t.sol` runs the same stages against the canonical PoolManager on a fixed Unichain Sepolia block through `python3 scripts/rehearse_fork.py`; it pauses gas metering around the off-chain hook salt search, which otherwise exceeds the forked block's 60,000,000 gas limit.
