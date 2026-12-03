# Public Unichain Sepolia demo

## Dedicated workspace rebalance demo

The `/workspace/run` route uses a separate pair whose curator is `WorkspaceRebalancer`. Both vaults trade a fixed lot of 0.1 tokens at a 1:1 VDA/VDB test rate. Each successful rebalance reverses the direction for the next call. The trading pair shown under “Onchain pair” remains available through the five-role `/workspace` route.

| Contract | Address |
| --- | --- |
| Demo runner | [`0xb3A4cd20f9457D7dB4309Ef1Fc1fff94C9E9ccB3`](https://unichain-sepolia.blockscout.com/address/0xb3A4cd20f9457D7dB4309Ef1Fc1fff94C9E9ccB3) |
| Demo clearinghouse | [`0xA020CA9bd75b00dB22334deC47ec1E433c45E311`](https://unichain-sepolia.blockscout.com/address/0xA020CA9bd75b00dB22334deC47ec1E433c45E311) |

Anyone can call `rebalance()` after the installer activates the pair. The caller pays only testnet gas. The funded demo vaults supply both tokens, and the runner authorizes the two intents only during that call. Public swaps stay closed on this demo pool. The web app checks the runner runtime hash `0x3c59caf34e0056348f9f68353987a374b1185161ad2439aa90a407d996de2834` before submitting. The compiled runtime includes the installer address as an immutable value. [Runner source](../src/demo/WorkspaceRebalancer.sol) · [Staging script](../script/StageWorkspace.s.sol)

A custom local deployment enables this route by supplying `VENNOR_WORKSPACE_RUN` as described in the deployment environment table. Without a demo manifest, the workspace hides the run link and the run route renders the not-found page. [Deployment configuration](DEPLOYMENT.md#web-app-deployment)

## Original deployment

On 29 November 2026 the operator deployed source `acea1def9d3c03bb40928bdfd817c7a65b76c5a9` using Solar 0.3.1, Cancun and chain ID 1301. Ten successful transactions at blocks 69,084,160–69,084,189 deployed eleven instances and seeded the two vaults. The existing canonical PoolManager is `0x00b036b58a818b1bc34d502d3fe730db729e62ac`. [Atomic seed receipt](https://unichain-sepolia.blockscout.com/tx/0x14a99d859df239f1e1be874890d48cdfca92f6ef559e97d7626ca3bdb27bf6ee) · [All receipts, constructor arguments, runtime hashes and verification responses](../evidence/unichain-sepolia.json) · [Deployment script](../script/DeployUnichainDemo.s.sol)

Each vault received 100 VDA and 100 VDB. These are fixed-supply demo tokens with 18 decimals. The oracle supplies a synthetic fixed 1:1 price. The payer `0xdadada4e8038641212262fd94e816d4a57cdc751` controls both curator roles and received one full share in each vault. Block-pinned reads confirmed both share supplies, receiver balances and the sealed hook. The seven-stage settlement and exit demonstration runs separately on Anvil. [Local lifecycle](../deployments/31337/solar/lifecycle.json) That local record has been regenerated on the current contracts from an uncommitted tree; the clean record follows the owner’s commit.

This deployment predates the flow route: its hook has the earlier permission mask `0x2a00` and cannot rest orders or serve as a price reference.

## Flow route on Unichain Sepolia

On 1 December 2026, the operator deployed the hook-referenced flow pair from merged revision `e11e7a528147007ee652f955b7132092607a4164`. Twelve successful transactions in blocks 69,290,706–69,290,744 deployed eleven contracts. Both vaults received 100 VDA and 100 VDB. [Seed transaction](https://unichain-sepolia.blockscout.com/tx/0x6c86da62d020d6507c9d36c3a0da25b5753cb5266c7fc45cc471d3e986de208b) · [Addresses, constructor arguments, runtime hashes and mined receipts](../deployments/1301/flow-pair.json)

| Contract | Address |
| --- | --- |
| Factory | [`0x69e12776bE3d6347cC910AbcAB38c44CaF7502F7`](https://unichain-sepolia.blockscout.com/address/0x69e12776bE3d6347cC910AbcAB38c44CaF7502F7) |
| Hook and price reference | [`0x9e929181cBbEc28CACb3718B2196F552Da392Ac8`](https://unichain-sepolia.blockscout.com/address/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8) |
| Clearinghouse | [`0xdc5B2eE33D278Ce5E6Fe796601ce818702f83c66`](https://unichain-sepolia.blockscout.com/address/0xdc5B2eE33D278Ce5E6Fe796601ce818702f83c66) |
| Vault A | [`0x25823B18694194dBf99a8de3783224d5471Fc844`](https://unichain-sepolia.blockscout.com/address/0x25823B18694194dBf99a8de3783224d5471Fc844) |
| Vault B | [`0xDc3FDf9E0c10Ca23619D5CFa49F88aF58e8A3A1F`](https://unichain-sepolia.blockscout.com/address/0xDc3FDf9E0c10Ca23619D5CFa49F88aF58e8A3A1F) |
| VDB, currency 0 | [`0x6a93184E31a28F75c051F1B88a85DE369371310D`](https://unichain-sepolia.blockscout.com/address/0x6a93184E31a28F75c051F1B88a85DE369371310D) · [Source](https://repo.sourcify.dev/1301/0x6a93184E31a28F75c051F1B88a85DE369371310D) |
| VDA, currency 1 | [`0xf6b6468D7989F261B690dc1dfB0023428d45D863`](https://unichain-sepolia.blockscout.com/address/0xf6b6468D7989F261B690dc1dfB0023428d45D863) · [Source](https://repo.sourcify.dev/1301/0xf6b6468D7989F261B690dc1dfB0023428d45D863) |

VDB and VDA are fixed-supply demo tokens with 18 decimals and no market price. The app never shows a fiat value for them.

At block 69,290,744 the hook registry was sealed, both vaults were in Setup, and trading was closed. The payer held all shares in both vaults. The mandate sets the deposit cutoff at 17:08:31 UTC on 1 December 2026. Activation and an opening swap are required for trading. The full lifecycle, including fills, settlement and exits, passed on the pinned upstream fork. [Fork rehearsal from the deployed revision](../deployments/1301/flow-fork-e11e7a5.json)

## Get gas ETH

Every transaction needs Unichain Sepolia ETH, and the app cannot mint it. The workspace shows these links whenever the connected account holds less than 0.0005 ETH. A wallet with no ETH cannot send even a faucet claim, so start here.

- [Unichain faucet list](https://docs.unichain.org/docs/tools/faucets)
- [Alchemy faucet](https://www.alchemy.com/faucets/unichain-sepolia)
- [QuickNode faucet](https://faucet.quicknode.com/unichain)
- [Bridge from Sepolia](https://superbridge.app/unichain-sepolia)

Add the network to a wallet from the workspace, which uses chain ID 1301 and the public RPC `https://sepolia.unichain.org`. Then claim demo tokens with **Get test tokens**, which calls `drip()` on the pair's faucet contract. Each address can claim once per 24 hours. The faucet appears only when the deployed manifest lists a faucet address, so a deployment without one shows no claim button.

### Flow contract source verification

Sourcify verified all eleven contracts in Vennor’s Unichain Sepolia flow deployment, matching both the creation and runtime bytecode. The deployment used Solar 0.3.1 (`0.8.39+commit.a849fe3d.solar.0.3.1`). On 1 December 2026, Uniscan’s verifier rejected that compiler build. Reviewers can inspect the hook source on Sourcify and confirm its deployment in the public seed transaction. [Verified hook source](https://repo.sourcify.dev/1301/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8) · [Seed transaction](https://sepolia.uniscan.xyz/tx/0x6c86da62d020d6507c9d36c3a0da25b5753cb5266c7fc45cc471d3e986de208b)

| Compiler string sent to Uniscan | Contracts submitted | Verifier response excerpt |
| --- | --- | --- |
| `v0.8.39+commit.a849fe3d.solar.0.3.1` | All eleven | `Invalid Or Not supported solc version` |
| `0.8.39+commit.a849fe3d.solar.0.3.1` | Flow hook only | `Invalid compiler version.` |

Uniscan’s source lookup returned no published source for any of the eleven addresses. Blockscout showed partial matches for the hook, clearinghouse and both vaults. Its verification service returned an error for the other seven. [Hook on Uniscan](https://sepolia.uniscan.xyz/address/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8#code) · [Supported compiler versions](https://etherscan.io/solcversions) · [Per-contract results](../deployments/1301/flow-pair.json)

## Operator runbook

The public pair is in Setup, trading is closed and its deposit window has closed. Only the payer key can mint the demo tokens. A stranger cannot complete the LP, trader or solver flows until the operator brings a pair to life. The app reads every capability from `/api/pair` and the manifest, so each action appears once the chain allows it and shows the reason until then. Choose one path.

1. **Redeploy (recommended).** Deploy a new pair with `script/DeployUnichainDemo.s.sol`. Use a dedicated curator key, separate from the payer, for both vaults. Seed 10,000 VDB and 10,000 VDA per vault, open the trading pair with a 365-day expiry, create a second cohort pair with a long deposit window, and deploy a `DemoFaucet` funded with both tokens. Write the trading and cohort manifests with their `faucet` and `keeper` fields. Add the cohort manifest to `.vercelignore`, set `VENNOR_COHORT_DEPLOYMENT` if it is not bundled, update `deployments/1301`, then replace the addresses in this file. Activate both vaults after their opening consents with `script/DemoLifecycle.s.sol` and make one opening swap.
2. **Operate in place.** Use `script/DemoLifecycle.s.sol` on the current pair to activate it and make an opening swap, then deploy and fund a `DemoFaucet`. The current mandate expires on 31 December 2026 and its deposit window cannot reopen, so the LP flow stays closed.
3. **Nothing on chain.** The app shows the pair as it is. Every action that needs a live pair says why it is unavailable and links to the recorded replay.

The faucet pays a fixed amount of each token per address every 24 hours. It can also forward a small amount of ETH to a caller with a low balance. Keep that forward at zero unless you fund it. The ETH links above are what unblock a visitor with an empty wallet.

### Solver relay limits

The relay limits each client in code. Add a Vercel Firewall rule for a cap that holds across instances. In the project's Firewall settings create a rate-limit rule that matches the path `/api/solver-rfqs` (including sub-paths), keys on IP address, allows a modest per-minute budget (for example 60 requests) and answers 429 above it. Check the project's plan for the rate-limit feature before relying on it.

### Verify before promoting

Run the web checks with `cd web && bun run typecheck && bun test`. Then, on a Vercel preview with the production environment, use a fresh key that holds only gas ETH to claim from the faucet, approve Permit2 and swap until the receipt contains an `OrderFilled` log. Record each transaction link in this file as public proof. A solver quote and award, or a cohort deposit and withdrawal, count only if the live pair allows them.

## RPC behaviour measured for the flow capture

Read-only probes of `https://sepolia.unichain.org`, measured on 30 November 2026 at block 69,227,060:

- `eth_call` with `{ blockHash, requireCanonical: true }` is supported; an unknown hash is rejected with code -32001.
- `eth_getLogs` accepts a range of at most 1,000 blocks (`toBlock - fromBlock <= 1000`); a larger range is rejected with code -32602, “block range greater than 1000 max”. `readFlow` pages at 1,000.
- `safe` trails `latest` by 608 blocks, about 10 minutes; `finalized` by 1,738 blocks, about 29 minutes. The planned capture step (`sdk/scripts/flow-lifecycle.ts`, not yet written) must therefore pin each read to the receipt’s own block hash and recheck that hash when the record is verified, rather than wait for `safe`.
- Block time 1 s; block gas limit 60,000,000. A call with block overrides was accepted, but whether the override took effect was not tested.

## Source verification for the earlier deployment

This table covers the first, superseded deployment of 29 November 2026. It is kept as a record of that build. The flow pair above is the one the app uses, until the operator runbook below replaces it.

Sourcify reports `match` for every instance with compiler `0.8.39+commit.a849fe3d.solar.0.3.1`. The compiler settings use `bytecode_hash = "none"`. Independent checks also reproduced the creation code and compared deployed runtime bytes after accounting for immutable constructor values. Etherscan V2 rejected the Solar compiler version. Blockscout publishes source and ABI for seven instances and labels each a partial match via Sourcify. The factory, hook and both vaults still show unverified on Blockscout. Sourcify provides source for all eleven.

| Contract | Blockscout address | Sourcify |
|---|---|---|
| Demo token VDA | [`0x2be520b9845189e4d20dc29cc973ef038d0e0f8d`](https://unichain-sepolia.blockscout.com/address/0x2be520b9845189e4d20dc29cc973ef038d0e0f8d) | [match](https://repo.sourcify.dev/1301/0x2be520b9845189e4d20dc29cc973ef038d0e0f8d) |
| Demo token VDB | [`0x7cc56307197124244afe5fc5463ba93fd7a55c67`](https://unichain-sepolia.blockscout.com/address/0x7cc56307197124244afe5fc5463ba93fd7a55c67) | [match](https://repo.sourcify.dev/1301/0x7cc56307197124244afe5fc5463ba93fd7a55c67) |
| VennorDemoOracle | [`0xc53714c8b8676b484ce9be36ba854714a5609c2a`](https://unichain-sepolia.blockscout.com/address/0xc53714c8b8676b484ce9be36ba854714a5609c2a) | [match](https://repo.sourcify.dev/1301/0xc53714c8b8676b484ce9be36ba854714a5609c2a) |
| ClearinghouseDeployer | [`0x886017b8e512c66c85465ff050d1e5691c370cc8`](https://unichain-sepolia.blockscout.com/address/0x886017b8e512c66c85465ff050d1e5691c370cc8) | [match](https://repo.sourcify.dev/1301/0x886017b8e512c66c85465ff050d1e5691c370cc8) |
| HookDeployer | [`0x9ece0da21b39e0da76573f05af32ed455b262d28`](https://unichain-sepolia.blockscout.com/address/0x9ece0da21b39e0da76573f05af32ed455b262d28) | [match](https://repo.sourcify.dev/1301/0x9ece0da21b39e0da76573f05af32ed455b262d28) |
| VaultDeployer | [`0xeb1636759ab2255577014fccf6e5b60060dbfa98`](https://unichain-sepolia.blockscout.com/address/0xeb1636759ab2255577014fccf6e5b60060dbfa98) | [match](https://repo.sourcify.dev/1301/0xeb1636759ab2255577014fccf6e5b60060dbfa98) |
| VennorFactory | [`0x856d2a47ed2b4016d997a3fd311b729051fce72a`](https://unichain-sepolia.blockscout.com/address/0x856d2a47ed2b4016d997a3fd311b729051fce72a) | [match](https://repo.sourcify.dev/1301/0x856d2a47ed2b4016d997a3fd311b729051fce72a) |
| PairClearinghouse | [`0x6879d599418cf3010f01381f8ad9c9737af5221e`](https://unichain-sepolia.blockscout.com/address/0x6879d599418cf3010f01381f8ad9c9737af5221e) | [match](https://repo.sourcify.dev/1301/0x6879d599418cf3010f01381f8ad9c9737af5221e) |
| VennorHook | [`0xb298efd7e34550440cec9f69463f979d98642a00`](https://unichain-sepolia.blockscout.com/address/0xb298efd7e34550440cec9f69463f979d98642a00) | [match](https://repo.sourcify.dev/1301/0xb298efd7e34550440cec9f69463f979d98642a00) |
| StrategyVault A | [`0x83e1143399bab6f15c5470f64877e22b1619671b`](https://unichain-sepolia.blockscout.com/address/0x83e1143399bab6f15c5470f64877e22b1619671b) | [match](https://repo.sourcify.dev/1301/0x83e1143399bab6f15c5470f64877e22b1619671b) |
| StrategyVault B | [`0x1a109e161862b45bdbdb6af4316355565e08f658`](https://unichain-sepolia.blockscout.com/address/0x1a109e161862b45bdbdb6af4316355565e08f658) | [match](https://repo.sourcify.dev/1301/0x1a109e161862b45bdbdb6af4316355565e08f658) |

## Read-only replay

With Cast on PATH, these commands inspect the public seed and deployed hook. The JSON record includes each transaction hash, block hash and address for independent lookup.

```sh
rpc=https://sepolia.unichain.org
cast receipt 0x14a99d859df239f1e1be874890d48cdfca92f6ef559e97d7626ca3bdb27bf6ee --rpc-url "$rpc"
cast call 0xb298efd7e34550440cec9f69463f979d98642a00 "isSealed()(bool)" --block 69084189 --rpc-url "$rpc"
```
