# Review one rebalance

**Decision for a 15–20 minute peer review.** Take the role of the operator selling WETH. Decide whether this instruction could wait for an opposite order, and where you would send it alone. You can answer with ranges or a redacted example. We need the constraints you would actually use. This is a shadow evaluation with synthetic requests and a controlled reference price.

## The request

At 00:00:30 UTC on the simulated 1 November clock, A is ready to sell 1 WETH. Two seconds later B is ready to buy WETH with 1,600 USDC. Both replace their range in the same v4 pool at ticks −201000 to −199800. Each vault opens with 20 WETH and 40,000 USDC. The model waits at most ten seconds from each request’s own readiness. Both instructions expire 120 seconds after readiness. For this diagnostic only, each price band is pinned to 2,000 USDC/WETH. [Request tape](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/pinned-price/all-requests.json) · [Assumptions](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/pinned-price/study-config.json)

| Input or outcome | Vault A · opposed-base | Vault B · opposed-quote |
|---|---:|---:|
| Exact input | 1 WETH | 1,600 USDC |
| Minimum gross output | 1,960 USDC | 0.784 WETH |
| Explicit fee cap / action cost cap | 1 / 20 USDC | 1 / 20 USDC |
| Paired gross output | 1,998.80 USDC | 0.8 WETH |
| Independent full-input RFQ gross output | 1,994 USDC | 0.7976 WETH |
| Wait for pair selection | 2 seconds | 0 seconds |
| Paired gain after modeled costs, versus independent RFQ | 4.77 USDC | 4.77 USDC |
| Paired gain after modeled costs, versus simultaneous cross-disabled batch | 4.79 USDC | 4.79 USDC |

In the paired branch, the two vaults exchange 0.8 WETH for 1,600 USDC. The solver buys A’s remaining 0.2 WETH for 398.80 USDC. Each vault gains 4.80 USDC in marked assets over its independent full-input quote. Modeled operator-paid network charges are 0.23 USDC per paired leg, 0.20 per standalone leg and 0.22 per cross-disabled leg. The two alternatives answer different questions: the standalone RFQ represents a route available to one vault, while the simultaneous batch isolates crossing. Inspect evaluation `synthetic-hour-v1-fixed-price-diagnostic-0001` to replace either comparator. [Per-vault comparison and branch references](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/pinned-price/study.json)

**When waiting buys nothing.** In the original frozen hour, zero of seven eligible economic requests matched under the ten-second limit. Five settled standalone, and the event tape retains cancellations, revisions and the request still open at cutoff. Only after pinning both opposing price bands did two of the seven roots match. The sensitivity run with a one-second wait lost even that pair. Ready time, tolerable delay, availability of firm quotes, operator-paid gas, private routing advantages, concentrated-liquidity fees and future counterparties all need independent inputs. [Frozen hour](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md) · [Diagnostic and sensitivity](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/pinned-price/report.md)

**What executed.** The separate mined Anvil run, regenerated on the current contracts from source `10bf14d` with uncommitted changes and awaiting a clean record after the owner’s commit, records a paired settlement, a subsequent standalone settlement by A and two full LP withdrawals. The paired transaction reduced A’s remaining action budget by 0.600001 USDC and B’s by 0.000001 USDC. A’s subsequent standalone action used 3.000001 USDC. B’s budget stayed constant through that action. These are measured budget debits on the local fixture. The table above compares modeled alternatives on a separate request tape. [Local receipts and block-pinned balances](../deployments/31337/solar/lifecycle.json) · [Independent replay instructions](DEPLOYMENT.md)

## Four questions

1. Starting when the instruction is ready, how long would you wait before taking your independent route, and what event would make you stop sooner?
2. Which price source, freshness, minimum net output and all-in cost bound would you enforce for this vault, including who pays gas and explicit fees?
3. At that deadline, what would your actual execution path be, and which redacted quote, fee or internal routing advantage would make our standalone comparison representative?
4. What data, authority boundary and pass/fail result would you require to replay one of your own examples offline?

A reviewer may confirm one leg, reject the scenario, or decline further evaluation. The counterpart retains its synthetic label unless another independently operated request is supplied. Permission to name, quote or publish is recorded separately. [Review record and permissions](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/operator-reviews/README.md)
