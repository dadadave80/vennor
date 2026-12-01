# Can public swap flow fill a rebalance?

In 30 days of Uniswap v3 history on Ethereum mainnet, a rebalance's trade almost never had an opposite trade from another manager close in time: within 60 minutes, at most 5.87% of leg USD in any of the three pools could net against a different manager's opposite leg. Public swaps in the same pool moved enough of the sold token to cover 99.9% of leg USD within 5 minutes in the deep 0.05% USDC/WETH pool, but only 32.2% to 37.6% within 5 minutes and 71.8% to 88.8% within 60 minutes in the two 0.3% pools, and these are upper bounds that ignore price limits.

| Pool | Legs (USD) | Peer netting, 5 min | Peer netting, 60 min | Swap-flow coverage, 1 min | 5 min | 30 min | 60 min | Median time to full cover | Cost paid on same-pool legs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| USDC/WETH 0.05% | 141 ($804,057) | 0.00% | 0.01% | 87.9% | 99.9% | 100.0% | 100.0% | 24 s | 6.5 bps (83 legs, $763,170) |
| WETH/USDT 0.3% | 414 ($728,689) | 0.02% | 3.39% | 16.1% | 37.6% | 82.1% | 88.8% | 642 s | 30.2 bps (16 legs, $23,608) |
| USDC/WETH 0.3% | 102 ($251,667) | 0.00% | 5.87% | 16.2% | 32.2% | 57.7% | 71.8% | 492 s | 31.0 bps (25 legs, $82,287) |

Scope: blocks 26,314,000 to 26,530,000 (2026-10-31 to 2026-11-30, 30.09 days). 975 rebalances by 115 managers, 657 legs worth $1,784,413. A *leg* is the trade inside a rebalance. *Peer netting* is the share of leg USD that nets against an opposite leg of a different manager in the same pool within the window. *Swap-flow coverage* is the USD-weighted share of each leg's sold amount matched by later public swaps in the same pool that take that token out of the pool. *Cost paid* is the notional-weighted cost against the pool's own mid before the swap, for legs swapped in the study pool. The numbers are in [web/public/flow-coverage.json](../web/public/flow-coverage.json).

## What this does and does not show

It shows:

- Waiting for another manager's opposite rebalance would rarely work in these pools. Even if any two rebalance transactions may net, including two from the same manager, the 60-minute share is at most 7.87%.
- The legs are small next to pool volume. Leg USD is 0.026% of swap volume in the 0.05% pool, and 0.108% and 0.103% in the 0.3% pools.
- Managers paid at least the pool fee on legs swapped in their own pool. Legs routed through other Uniswap v3 pools are measured against the USDC/WETH 0.05% mid instead: a notional-weighted 36.8, 4.0 and 7.4 bps, with medians of 0.8, -3.7 and 3.0 bps, and some legs below zero in every pool. For WETH/USDT legs that reference counts USDT as 1 dollar.

It does not show:

- **What a resting order would have filled.** Coverage counts opposite-direction swap volume and ignores each swap's price limit and the order's own limit, so it is an upper bound.
- **Anything special about rebalance moments.** Placebo windows, the same measure over the minutes before each leg, show similar coverage. At 30 minutes they are 100.0%, 74.7% and 79.4% against 100.0%, 82.1% and 57.7% after the leg, and the placebo is higher in 4 of the 12 pool and window cells. The result reflects how much flow these pools carry in general.
- **Adverse selection.** A resting order can be picked off when the market moves through its price. That cost is not measured.
- **Exact amounts for every leg.** 330 of 657 legs (42.7% of leg USD, 87.7% in WETH/USDT 0.3%) are inferred from position changes because the trade ran on another venue, not observed as swaps.
- **Vaults like this project's.** Most legs come from position-automation contracts (437 legs, $1,338,519) and individual users of the position manager (198 legs, $433,265). Vaults that own their pool position directly made 222 rebalances in these pools but only 22 legs worth $12,630.
- **Uniswap v4.** This is Uniswap v3 history on Ethereum mainnet, used as a proxy for v4 pools. Other chains and periods were not measured. In this one month 506 of 657 legs sold WETH.
- **Savings.** The study measures coverage and the cost managers paid. It does not measure what a resting order would have saved them.

## Reproduce

From the repository root, offline:

```sh
python3 -B research/flow-coverage/verify.py
python3 -B -m unittest discover -s research/flow-coverage -p 'test_*.py' -v
python3 -B research/flow-coverage/export_web.py --check
```

`research/flow-coverage/run.sh` rebuilds everything from public RPC endpoints, with no API keys. Method, data, outputs and the full list of limitations: [research/flow-coverage/README.md](../research/flow-coverage/README.md).
