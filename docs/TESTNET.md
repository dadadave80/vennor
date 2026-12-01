# Public Unichain Sepolia demo

On 29 November 2026 the operator deployed source `acea1def9d3c03bb40928bdfd817c7a65b76c5a9` using Solar 0.3.1, Cancun and chain ID 1301. Ten successful transactions at blocks 69,084,160–69,084,189 deployed eleven instances and seeded the two vaults. The existing canonical PoolManager is `0x00b036b58a818b1bc34d502d3fe730db729e62ac`. [Atomic seed receipt](https://unichain-sepolia.blockscout.com/tx/0x14a99d859df239f1e1be874890d48cdfca92f6ef559e97d7626ca3bdb27bf6ee) · [All receipts, constructor arguments, runtime hashes and verification responses](../evidence/unichain-sepolia.json) · [Deployment script](../script/DeployUnichainDemo.s.sol)

Each vault received 100 VDA and 100 VDB. These are fixed-supply demo tokens with 18 decimals. The oracle supplies a synthetic fixed 1:1 price. The payer `0xdadada4e8038641212262fd94e816d4a57cdc751` controls both curator roles and received one full share in each vault. Block-pinned reads confirmed both share supplies, receiver balances and the sealed hook. The seven-stage settlement and exit demonstration runs separately on Anvil. [Local lifecycle](../deployments/31337/solar/lifecycle.json) That local record has been regenerated on the current contracts from an uncommitted tree; the clean record follows the owner’s commit.

This deployment predates the flow route: its hook has the earlier permission mask `0x2a00` and cannot rest orders or serve as a price reference.

## Flow route on Unichain Sepolia

Not broadcast yet. The owner deploys with `script/DeployUnichainDemo.s.sol`, then sends the stages of `script/DemoLifecycle.s.sol` (activate, the opening swap, open a flow, fills, settle, exit) with a keystore account. The addresses and transaction links go here, with the captured records `deployments/1301/flow-pair.json` and `deployments/1301/flow-lifecycle.json`. The same stages have been rehearsed against a loopback Anvil fork of this network; see [the flow route](flow-route.md#measured-on-the-final-contracts).

## RPC behaviour measured for the flow capture

Read-only probes of `https://sepolia.unichain.org`, measured on 30 November 2026 at block 69,227,060:

- `eth_call` with `{ blockHash, requireCanonical: true }` is supported; an unknown hash is rejected with code -32001.
- `eth_getLogs` accepts a range of at most 1,000 blocks (`toBlock - fromBlock <= 1000`); a larger range is rejected with code -32602, “block range greater than 1000 max”. `readFlow` pages at 1,000.
- `safe` trails `latest` by 608 blocks, about 10 minutes; `finalized` by 1,738 blocks, about 29 minutes. The planned capture step (`sdk/scripts/flow-lifecycle.ts`, not yet written) must therefore pin each read to the receipt’s own block hash and recheck that hash when the record is verified, rather than wait for `safe`.
- Block time 1 s; block gas limit 60,000,000. A call with block overrides was accepted, but whether the override took effect was not tested.

## Source verification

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
