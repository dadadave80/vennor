# ![Vennor. Independent strategies. Coordinated liquidity.](docs/vennor-banner.png)

[![Uniswap v4 hook](https://img.shields.io/badge/Uniswap-v4%20hook-cbd4e7?labelColor=192038)](src/VennorHook.sol) [![Testnet: Unichain Sepolia](https://img.shields.io/badge/Testnet-Unichain%20Sepolia-cbd4e7?labelColor=192038)](docs/TESTNET.md#flow-route-on-unichain-sepolia) [![License: MIT](https://img.shields.io/badge/License-MIT-cbd4e7?labelColor=192038)](LICENSE)

Two liquidity managers can choose different ranges in the same Uniswap v4 pool. When one needs to sell an asset to rebalance, a trader using the pool or the other manager’s vault may already want to buy it. Vennor’s hook lets public swaps fill that order. The clearinghouse can then match inventory between the vaults, and a solver supplies what remains. Each curator signs for their own vault, which enforces its own limits.

**[Try selling now or waiting for public swaps](https://usevennor.vercel.app/)** · [Follow a testnet rebalance](https://usevennor.vercel.app/rebalance) · [Watch two solvers bid](https://usevennor.vercel.app/replay/solver) · [Inspect the testnet vaults](https://usevennor.vercel.app/workspace)

## Inside one rebalance

In the solver demo, a curator wants to sell **3 VDB** to move a vault into a new price range. They sign for a minimum of **2.97 VDA**. The recording follows that order on a fork of Unichain Sepolia.

| Role | What happens |
| --- | --- |
| Curator | Posts the signed order. The vault sets aside the 3 VDB. Its peer keeps control of its own position. |
| Trader | Makes a regular pool swap. The hook fills part of the order and the vault receives **0.25 VDA**. |
| Solver | Two test wallets bid **2.735** and **2.75 VDA** for the remainder. The curator selects the higher bid and that solver pays it at settlement. |
| Liquidity provider | Can trace **3.00 VDA** received against the **2.97 VDA** minimum. Vault shares can be redeemed for a proportional share of both assets. |

The replay works without a wallet. Its receipt identifies the public fill and the winning solver’s payment. For a live walkthrough with four funded accounts, use the disposable fork rehearsal. [Recorded bids and receipt](web/public/recordings/external-solver.json) · [Wallet rehearsal](web/README.md#rehearse-the-wallet-demo) · [Solver integration guide](https://usevennor.vercel.app/solver-integration.md)

## Why coordinated liquidity matters

Peer vaults alone are a limited source of buyers. Across three Ethereum mainnet Uniswap v3 pools and 30 days of rebalance history, at most **5.87%** of rebalance trade value in any one pool could have been matched with an opposing trade from another manager within an hour. Ordinary swaps offered more potential counterparties. Depending on the pool, their five-minute volume could cover **32.2%–99.9%** of rebalance trade value. That upper bound ignores price limits. This finding motivated resting a rebalance in the swap path. [Study, data and limitations](docs/flow-coverage.md)

When two vaults *do* want opposite trades, matching them can reduce how much inventory a solver needs. In the controlled WETH/USDC benchmark, one vault sold **1 WETH** and its peer bought **0.8 WETH**. Matching reduced gross external inventory from **1.8 to 0.2 WETH-equivalent**. The two vaults paid **9.60 mock USDC** less in total under the synthetic quote rule, at a cost of **3,619** additional clearinghouse call gas. With both vaults selling, nothing crossed. [Compare both routes](https://usevennor.vercel.app/replay) · [Benchmark inputs and results](web/public/evidence.json)

## Public deployment

The Unichain Sepolia flow pair uses the canonical v4 PoolManager. Twelve mined transactions deployed eleven contracts and seeded **each vault with 100 VDA and 100 VDB**. Both vaults activated on 3 December 2026. Vault A’s first public rebalance sold 2 VDA across a public swap and a solver settlement for a total of 2.000925219723831807 VDB. [Order and receipts](docs/TESTNET.md#completed-public-rebalance) The workspace reads the current trading gate and vault balances without a wallet. Sourcify matched the creation and runtime bytecode of all eleven contracts.

[Verified hook source](https://repo.sourcify.dev/1301/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8) · [Addresses and explorer links](docs/TESTNET.md#flow-route-on-unichain-sepolia) · [Mined transaction receipts](deployments/1301/flow-pair.json)

## How the hook fits UHI11’s Curated Liquidity theme

| Component | What it controls |
| --- | --- |
| [StrategyVault](src/StrategyVault.sol) | Owns one native LP position. Each curator chooses a replacement range, minimum output and cost ceiling within the vault’s immutable mandate. Each LP holds shares in that vault. |
| [VennorHook](src/VennorHook.sol) | Admits liquidity changes from the two registered vaults. Its `beforeSwap` callback can fill a resting order from an opposite-direction swap. A pair can use the hook’s rate-limited tick as its price reference. |
| [PairClearinghouse](src/PairClearinghouse.sol) | Verifies curator signatures, credits public fills, crosses eligible inventory and settles the remainder inside one PoolManager unlock. Either vault can also settle independently. |

This testnet reference supports two fixed vaults, one static-fee pool and one range per vault. On a hook-priced pair, the curator’s signed price band and minimum output tie the order to their outside-market view. A resting order can be picked off when that market moves. The management budget limits execution spending. LPs still bear market and impermanent loss. An independent security review and a production price-reference assessment remain open. [Flow mechanics and limits](docs/flow-route.md#stated-limits)

## Run locally

Install **Bun 1.4.5** and run the following from the repository root. The app defaults to the public testnet pair and includes both recordings.

```sh
bun install --frozen-lockfile
(cd web && bun run dev)
```

Open [localhost:3000](http://localhost:3000). To run the Foundry suite, install **Foundry v1.10.1** with **Solar 0.3.1** on your path. Python checks require **Python 3.10+**. [Pinned dependencies](DEPENDENCIES.md)

```sh
bash script/bootstrap.sh
forge build --offline --sizes
python3 script/export_sdk_abi.py --check
forge test --offline
python3 -m unittest discover -s model/tests
python3 -m unittest discover -s script/tests
(cd sdk && bun run typecheck && bun run test)
(cd agents && bun run typecheck && bun run test)
(cd web && bun run typecheck && bun run test && bun run build)
```

The [PR workflow](.github/workflows/test.yml) runs the suites affected by the change. A UI change runs Web, shared SDK source runs SDK, Agents and Web, and a README, `docs/` or editor-settings change skips all five suites. Files published under `web/public/` run Web. Start the workflow manually to run the full suite.

## Developer reference

- **Present the demo.** The timed script covers the four roles, the two-solver recording and a controlled comparison with crossing disabled. [Presenter’s guide](docs/demo-script.md)
- **Integrate a solver.** Read the deployed addresses, ABIs and EIP-712 signing types, then implement the invitation, bid and award exchange. [Protocol discovery](https://usevennor.vercel.app/api/solver-protocol) · [Typed SDK](sdk/src/index.ts)
- **Automate a strategy.** The range-recentering and inventory-target clients use each vault’s own policy and curator approval. [Strategy clients](agents/README.md) · [Indexed receipts](agents/README.md#local-receipt-service)
- **Reproduce the measurements.** Compare the independent Python model, the fork lifecycle and the upstream Mandate reference. [Model](model/README.md) · [Deployment and replay](docs/DEPLOYMENT.md) · [Source provenance](docs/BASELINE.md)

<details>
<summary>Contract integration details</summary>

### Lifecycle and authorization

The factory seeds both vaults in one `createPair` transaction. Each curator gives opening consent, both vaults leave Setup and the first eligible swap opens trading. Only the two registered vaults can add or remove liquidity. Each LP position belongs to its vault, even if both choose identical ticks.

A curator signs a `FlowIntent` to rest inventory, then signs the plain `Intent` to authorize settlement. A standalone fill uses `executeSingle`. A paired fill uses `execute` and reverts atomically if either vault rejects its result. A shareholder can redeem in kind while management is paused or a flow is open. Redemption closes any open flow and includes its escrowed claims. [Lifecycle and signature rules](docs/flow-route.md#lifecycle)

### Units, fees and cost limits

`priceWad` is token1 atomic units per token0 atomic unit multiplied by `10^18`. With 18-decimal WETH as token0 and 6-decimal USDC as token1, 2,000 USDC per WETH is `2_000_000_000`. Resolve token ordering and decimals from the deployment before signing.

`minBuyAmount` covers gross acquired output. Any explicit solver fee is a separate token1 payment bounded by `maxExplicitFeeQuote`. Report both amounts. The vault enforces the signed per-action maximum, its immutable cost limit and its remaining allowance. Gains and donations do not refill that allowance. [Settlement arithmetic](docs/flow-route.md#settlement-arithmetic) · [SDK unit conversions](sdk/src/units.ts)

</details>

## Community

[Contributing guide](.github/CONTRIBUTING.md) · [Code of conduct](.github/CODE_OF_CONDUCT.md) · [Report a security issue privately](.github/SECURITY.md)

Vennor retains the Mandate project’s MIT license. Dependencies carry their upstream licenses. [License](LICENSE) · [Dependency notices](DEPENDENCIES.md)
