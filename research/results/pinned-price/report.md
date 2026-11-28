# Vennor causal replay — fixed-price diagnostic

After the original hour produced no match, the two opposed synthetic requests were given singleton price bands at the same mark. All other requests, costs and times were held fixed. Treat the result as a controlled diagnostic, separately from the frozen holdout.

## Population and coverage

| Source | Decisions | Eligible roots | Matched roots | Count coverage (%) | Notional coverage (%) |
|---|---:|---:|---:|---:|---:|
| synthetic | 11 | 7 | 2 | 28.571429 | 65.04065 |
| inferred-history | 0 | 0 | 0 | unavailable | unavailable |
| operator-supplied | 0 | 0 | 0 | unavailable | unavailable |
| operator-authorized-agent | 0 | 0 | 0 | unavailable | unavailable |

Proposal versions total 9. The tape includes 1 authorization revision, 1 hold and 1 decision with insufficient data. Cancelled eligible roots remain in both denominators. Each root uses its first eligible mark. Both sides contribute to gross flow.

| Flow | WETH | USDC | Gross value in USDC |
|---|---:|---:|---:|
| Requested | 1.41 | 2,100 | 4,920 |
| Matched | 0.8 | 1,600 | 3,200 |
| Executed externally | 0.5 | 500 | 1,500 |

## Per-vault execution economics

A positive gain means the selected route left more marked entitlement after operator-borne costs than the named alternative. Network and delay assumptions are in quote-token atoms. The independent comparator can retain current routing advantages. The controlled batch isolates crossing at the same time. Each comparison has its own opening-state and route evidence.

| Request | Mode | Alternative | Wait (ms) | Gain (USDC) | Unknown components |
|---|---|---|---:|---:|---|
| opposed-base | paired | cross-disabled-batch | 2000 | 4.79 | — |
| opposed-quote | paired | cross-disabled-batch | 0 | 4.79 | — |
| opposed-base | paired | single-rfq | 2000 | 4.77 | — |
| opposed-quote | paired | single-rfq | 0 | 4.77 | — |
| revised-v2 | single | single-rfq | 10000 | 0 | — |
| parallel-base-a | single | single-rfq | 1000 | 0 | — |
| parallel-base-b | single | single-rfq | 10000 | unavailable | intervening-vault-state-before-branch |

### Independent gain distribution

| Vault | Priced / compared | Minimum USDC | Median USDC | Maximum USDC |
|---|---:|---:|---:|---:|
| 0xA2E46dF6F2928E6BC7ABaCBa0aA359Acd935A5ad | 2 / 2 | 0 | 2.385 | 4.77 |
| 0xA63279Ce8852124a2424E01b3774eefCE1ee130e | 2 / 3 | 0 | 2.385 | 4.77 |

## Queue outcomes and timing

Unmatched eligible roots numbered 5 of 7. At the window boundary 1 remained open. Recorded lifecycle counts include revisions.

| Event | Count |
|---|---:|
| cancelled | 1 |
| eligible | 8 |
| incompatible | 4 |
| pair-selected | 2 |
| quote-requested | 8 |
| quoted | 5 |
| settled | 5 |
| single-selected | 3 |
| stale-epoch | 1 |
| submitted | 5 |
| superseded | 1 |

1 distinct request pairs met the structural compatibility rules. 1 passed both vaults’ economic checks.

| Recorded reason | Occurrences |
|---|---:|
| authorization-revised | 1 |
| model-routing-turn | 8 |
| modelled-pair-selected | 2 |
| modelled-quoted | 5 |
| modelled-settled | 5 |
| modelled-single-selected | 3 |
| modelled-submitted | 5 |
| no-counterpart-at-wait-limit | 2 |
| operator-cancellation | 1 |
| same-direction | 2 |
| stale-epoch | 1 |

Expired eligible roots numbered 0 of 7. The open roots at cutoff were open.

| Unexecuted request version | Last event | Reason |
|---|---|---|
| withdrawn | cancelled | operator-cancellation |
| revised | superseded | authorization-revised |
| stale | stale-epoch | stale-epoch |
| open | quote-requested | open at cutoff |

| From request readiness | Timed legs | Median ms | P95 ms |
|---|---:|---:|---:|
| Selected | 5 | 2,000 | 10000 |
| Submitted | 5 | 2,000 | 10000 |
| Included / settled | 5 | 2,000 | 10000 |
| Pair selected | 2 | 1,000 | 2000 |

The synthetic clock places submission and inclusion at selection. These delays measure queue waiting only. Percentiles use nearest rank for P95.

## Assumption sensitivity

| Run | Pairs | Priced / compared independent legs | Paired legs gain (USDC) | All executed legs gain (USDC) | Losing priced legs |
|---|---:|---:|---:|---:|---:|
| fixed-price | 1 | 4 / 5 | 9.54 | unavailable | 0 |
| short-wait | 0 | 6 / 6 | unavailable | 0 | 0 |
| narrow-spread | 1 | 4 / 5 | 1.54 | unavailable | 0 |
| high-paired-network | 0 | 3 / 5 | unavailable | unavailable | 0 |
| unknown-network | 0 | 3 / 5 | unavailable | unavailable | 0 |
| sponsored-network | 1 | 4 / 5 | 9.6 | unavailable | 0 |

Each network assumption is charged per participating vault. The sponsored case assigns it to the sponsor. The 1-second wait, 5-basis-point spread and 6-USDC paired network charge each change only the indicated parameter.

A finite wait limits the time available to find an opposite request. Pairing also requires compatible price bands, sufficient solver funding and enough spread avoided on each leg to cover its allocated overhead. A null gain has missing or incomparable inputs. It contributes no numeric claim.

## Separate controls

The preserved local Foundry run used synthetic residual quotes. Call gas excludes intrinsic and calldata costs. Its exact rows and the seven separately reproduced Python toy CPMM scenarios are recorded in controls.json.

| Controlled group | External base avoided (WETH) | Charged cost avoided (USDC) | Additional call gas |
|---|---:|---:|---:|
| weth-usdc-1-vs-0.8-v1 | 1.6 | 9.6 | 5365 |
| same-direction-1-plus-0.5-v1 | 0 | 0 | 69 |

| Separate toy CPMM scenario | Independent order | Total gain (USDC) | Worst leg (USDC) |
|---|---|---:|---:|
| deep_full_cross | 0 → 1 | 110.740201 | 35.479821 |
| deep_full_cross | 1 → 0 | 110.7402 | 35.479821 |
| partial_opposite | 0 → 1 | 28.167908 | 4.642023 |
| partial_opposite | 1 → 0 | 28.18456 | 11.595879 |
| same_direction | 0 → 1 | -8.8 | -4.6 |
| same_direction | 1 → 0 | -8.8 | -4.6 |
| tiny_full_cross | 0 → 1 | -5.142 | -2.571005 |
| tiny_full_cross | 1 → 0 | -5.141999 | -2.571004 |
| delay_overwhelms_savings | 0 → 1 | -85.259799 | -62.520179 |
| delay_overwhelms_savings | 1 → 0 | -85.2598 | -62.520179 |
| asymmetric_solver_charge | 0 → 1 | 32.740201 | -43.520179 |
| asymmetric_solver_charge | 1 → 0 | 32.7402 | -3.739621 |
| thin_pool_order_risk | 0 → 1 | 121.065592 | -1,742.116531 |
| thin_pool_order_risk | 1 → 0 | 121.065591 | -1,742.116531 |

The asymmetric solver-charge control illustrates why the per-vault test matters. In its first order the two vaults together gain USDC while one vault loses USDC. The per-vault constraint rejects that allocation.

Native liquidity is represented by constant-product reserves. Actual concentrated-range fee accrual, block inclusion, private routing advantages and production transaction costs require independent observations. The initial world assumes active seeded vaults. Seeded deployment identities and mandate terms were borrowed for the synthetic clock. The simulation excludes real activation history. No historical or operator gain is estimated.

Reproduce from the repository root with `python3 -m model.study --check`. Exact rational amounts, root counts, lifecycles and source digests accompany this report.

[Study envelope](study.json) · [Event timeline](lifecycle.json) · [Source and output hashes](../digests.json) · [Preserved controls](../controls.json)
