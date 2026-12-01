# Flow coverage study

When a liquidity manager rebalances a Uniswap position it usually trades one token for the other. That trade is the rebalance's *leg*. This study asks two questions about those legs, using 30 days of chain history:

1. **Peer netting.** How much leg value could have been netted against an opposite leg from a different manager's rebalance in the same pool, close in time?
2. **Swap-flow coverage.** How much public swap flow in the same pool, in the minutes after a leg, took the sold token out of the pool, so that a resting order for the leg could have been filled by it? How long until that flow reached the full amount, and what did the managers pay on their legs?

It is the evidence for filling a vault's rebalance from public swap flow through the hook. A one-page summary is in [docs/flow-coverage.md](../../docs/flow-coverage.md). The headline numbers are exported for the web app as [web/public/flow-coverage.json](../../web/public/flow-coverage.json).

## Data

- **Chain:** Ethereum mainnet (chain id 1), Uniswap v3.
- **Blocks:** 26,314,000 to 26,530,000. The first and last pool logs in that range are at 2026-10-31 16:41:23 UTC and 2026-11-30 18:50:11 UTC, 30.09 days apart.
- **Pools:**

  | Key | Pair | Fee | Address |
  |---|---|---:|---|
  | `usdc-weth-500` | USDC/WETH | 0.05% | `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640` |
  | `weth-usdt-3000` | WETH/USDT | 0.3% | `0x4e68ccd3e89f51c3074ca5072bbac773960dfa36` |
  | `usdc-weth-3000` | USDC/WETH | 0.3% | `0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8` |

- **Source:** event logs and transaction receipts from the public RPC endpoints listed in `config.json` (`logsRpc` and `batchRpc`). No API keys. The scripts use the Python standard library only.
- **Windows:** 1, 5, 30 and 60 minutes.
- **Pinned inputs:** `config.json` fixes the block range, pools, endpoints and windows. It also pins the Uniswap v3 position manager, the ERC-4337 entry points, one user-routed strategy contract, one excluded options contract, manager aliases with the evidence for each, and the event topics from other venues that count as swap evidence. The pool choice, aliases and event topics came from one-off discovery scripts that are not part of this package. Every number depends only on `config.json` and the fetched data.

## Method

1. `fetch.py` downloads every log the three pools emitted in the block range, then the receipt of every candidate transaction: one in which a single position owner both burns and mints liquidity in the pool. Responses are cached under `raw/` and never fetched again.
2. **Rebalance.** In one transaction, one pool-level owner burns liquidity before it mints liquidity, and the minted tick ranges differ from the burned ones. Removing and re-adding the same range (deposits, withdrawals, compounding) and minting before burning are not rebalances.
3. **Leg.** The trade inside a rebalance, from one of three sources:
   - `same_pool`: the transaction's Uniswap v3 swaps are all in the study pool. Amounts are exact.
   - `v3_route`: some swaps went through other Uniswap v3 pools. Amounts are exact.
   - `implied`: the trade ran on another venue, shown by a swap-like event from `config.json`. The bought amount is what the position gained. The sold amount is estimated at the study pool's mid.

   Every leg must pass an inventory test: the sold token left the position, at least 90% of the amount sold.
4. **USD value.** The stablecoin amount, or the WETH amount times the pool mid left by the last swap before the transaction. USDC and USDT count as 1 dollar.
5. **Manager.** For a vault that owns its pool position directly, the vault. For positions held through the Uniswap v3 position manager, the contract the transaction called (an automation contract), or the sender when a user called the position manager directly. Pinned aliases, and proxies that share one implementation, are merged into one manager.
6. **Peer netting within W.** Pair opposite-direction legs in the same pool from different managers whose block times are at most W apart. Net the closest pairs first, each dollar once. The share is the netted USD on both legs over all leg USD. `summary.json` also has an upper bound that lets any two rebalance transactions net, and a version across all three pools.
7. **Swap-flow coverage within W.** The public tape is every pool swap that is not in a candidate transaction and not sent by or to a contract that owns a pool position directly. For a leg that sold token X, add up the X the pool paid out to tape swaps after the leg and up to W minutes later. Coverage is that amount over the amount sold, capped at 1, weighted by leg USD. `tables.txt` also shows coverage net of the leg's own swap, a placebo over the W minutes before the leg, an all-or-nothing version (one swap at least as large as the leg), and a version where each unit of flow fills only one leg.
8. **Time to full cover.** Seconds from the rebalance block until that public flow adds up to the amount sold.
9. **Cost paid**, on exact legs only: 1 minus value received over value given. `same_pool` legs use their own pool's mid before the swap. `v3_route` legs use the USDC/WETH 0.05% pool mid before the transaction.

## Results

975 rebalances by 115 managers produced 657 legs worth $1,784,413. Netting against a different manager's opposite leg is almost absent. Public swap flow covers the legs within minutes in the 0.05% pool and more slowly in the 0.3% pools. The full tables are in [derived/tables.txt](derived/tables.txt) and the one-page summary is in [docs/flow-coverage.md](../../docs/flow-coverage.md).

## Reproduce

From the repository root, offline, on the committed files:

```sh
python3 -B research/flow-coverage/verify.py
python3 -B -m unittest discover -s research/flow-coverage -p 'test_*.py' -v
python3 -B research/flow-coverage/export_web.py --check
```

`verify.py` checks the sha1 of the committed derived files against `derived/SHA1SUMS.txt`. It then rebuilds these figures from the CSVs and compares them with `summary.json`: rebalance and leg counts, managers, leg USD by side and by source, the coverage variants, time-to-cover quantiles and cost by leg source. It does not recompute peer netting. When `derived/pool_swaps.csv.gz` is present it also recomputes per-leg coverage and same-pool cost by brute force from the swap tape. Without that file it says so and skips that step.

`export_web.py` rewrites `web/public/flow-coverage.json` from `summary.json` and `config.json`. With `--check` it only compares.

Full rebuild, which needs the network the first time:

```sh
research/flow-coverage/run.sh
```

`run.sh` runs `fetch.py`, `analyze.py` and `verify.py`. `fetch.py` fills `raw/` with about 40 MB of cached responses. With `raw/` cached, `analyze.py` runs in seconds. A rebuild from the original cache reproduced the four committed derived files byte for byte. Pool tokens and proxy slots are read at the latest block, so if a manager's proxy is upgraded later, a fresh fetch can group managers differently and `verify.py` will report a hash mismatch.

## Files

| Path | Contents |
|---|---|
| `config.json` | Pinned inputs: chain, block range, endpoints, pools, windows, position manager, entry points, aliases, excluded owner, swap-evidence event topics. |
| `fetch.py` | Downloads and caches logs and receipts under `raw/`. |
| `analyze.py` | Builds everything in `derived/` from `raw/`. Its docstring has the exact definitions. |
| `verify.py` | The checks described above. |
| `run.sh` | `fetch.py`, `analyze.py`, `verify.py` in order. |
| `export_web.py` | Writes `web/public/flow-coverage.json`. |
| `test_export.py` | Pins the headline values of `summary.json` and the web export. |
| `derived/summary.json` | Every aggregate, per pool and for all pools: rebalances by leg source, managers by class and by name, leg counts and USD, coverage variants per window, time-to-cover quantiles, peer netting per window, cross-pool peer netting, cost by leg source, a check of the implied-leg method on exact legs, pool swap volume and the time window. |
| `derived/tables.txt` | Markdown tables generated from `summary.json`. |
| `derived/legs.csv` | One row per leg: pool, transaction, block, time, owner, manager and class, leg source, side, amounts, USD, mid, new tick range, cost, per-window coverage (`cov`, `covNet`, `covPre`, `aon`) and time to full cover (`ttf`). |
| `derived/rebalances.csv` | One row per candidate (transaction, owner) pair, with `kind` set to `rebalance`, `same_ranges`, `mint_before_burn` or `excluded_owner`, and the same leg fields for rebalances. |
| `derived/SHA1SUMS.txt` | sha1 of the four files above. |

Not committed, and ignored by git: `raw/` (the fetch cache) and `derived/pool_swaps.csv.gz` (every swap of the three pools, written by `analyze.py`). The gzip file stores a timestamp, so its bytes change on every run and `SHA1SUMS.txt` does not list it.

## Limitations

- **Upper bound.** Coverage counts opposite-direction swap volume in the same pool. It ignores each swap's price limit and the order's own limit, so it is an upper bound on what a resting order would have filled.
- **Placebo.** Placebo windows, the same measure over the W minutes before each leg, show similar coverage. At 30 minutes the placebo is 100.0%, 74.7% and 79.4% against 100.0%, 82.1% and 57.7% after the leg (pools in the order of the table above). The placebo is higher than the measured coverage in 4 of the 12 pool and window cells. The result reflects how much flow these pools carry in general, not something special about rebalance moments.
- **Adverse selection.** A resting order fills when takers trade through its price, so it can be picked off when the market moves. That cost is not measured.
- **Inferred legs.** 330 of 657 legs, 42.7% of leg USD, are `implied`: inferred from position changes because the trade ran on another venue, not observed as swaps. In WETH/USDT 0.3% they are 87.7% of leg USD. On exact legs, where both can be computed, the implied bought amount is a median 0.996 of the true amount, with a 10th percentile of 0.971.
- **Who rebalances.** Most legs come from position-automation contracts (437 legs, $1,338,519) and individual users of the position manager (198 legs, $433,265). Vaults that own their pool position directly, the design closest to this project's vaults, made 222 rebalances in these pools but only 22 legs worth $12,630.
- **Proxy.** This is Uniswap v3 history on Ethereum mainnet, used as a proxy for Uniswap v4 pools. Uniswap v4, other chains and other periods were not measured.
- **One month.** 506 of 657 legs sold WETH. One leg of $93,390 is 37.1% of leg USD in USDC/WETH 0.3%.
- **Manager grouping** is inferred from aliases and shared proxy code. One automation contract can serve many owners, so the any-two-transactions peer figures are the upper bound.
- **Missed rebalances.** A rebalance split across two transactions (close, then reopen) is not detected.
- **Back-run allowance.** The net-of-own-leg variant subtracts the leg's own size for same-pool legs. That allowance is a rough guess.
- **Independent checks.** `verify.py` recomputes per-leg coverage and same-pool cost from the swap tape. Placebo, all-or-nothing, peer netting and time to full cover come from `analyze.py` alone. `verify.py` checks that `summary.json` agrees with `legs.csv` for placebo, all-or-nothing and time to full cover, and does not recompute peer netting.
- **No savings estimate.** The study measures coverage and the cost managers paid. It does not measure what a resting order would have saved them.
