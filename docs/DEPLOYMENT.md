# Uniswap v4 scaffold deployment evidence

The reproducible local environment is an isolated Anvil chain, ID 31337, with Cancun rules and genesis timestamp 1800000000. It runs the pinned canonical PoolManager and newly deployed test tokens. An independent Forge simulation uses the deployed PoolManager and tokens at Unichain Sepolia block 69041742. Neither environment requires a funded wallet. The public demo uses separate test tokens and a fixed-price oracle. [Public receipts and verified source](TESTNET.md)

## Web app deployment

The web app deploys through the linked GitHub repository when a reviewed change reaches `main`. The Vercel Next.js root directory is `web`, with files outside that directory enabled. [Routes and environment variables](../web/README.md#environment-variables)

Set these in the Vercel project. All are optional, and the defaults serve the bundled public pair.

| Variable | Set it to |
| --- | --- |
| `VENNOR_WORKSPACE_RUN` | For a custom `VENNOR_WEB_DEPLOYMENT`, an absolute path to a JSON file containing the demo pair’s `runner`, `clearinghouse` and `runtimeHash`. Without it the demo link is hidden and `/workspace/run` renders the not-found page. With the bundled public deployment, the app uses the dedicated Sepolia demo pair |
| `VENNOR_READ_RPC_URL` | A dedicated Unichain Sepolia RPC with canonical block-hash reads. Server only. The public RPC rate-limits concurrent `/api/pair` calls |
| `NEXT_PUBLIC_UNICHAIN_SEPOLIA_RPC_URL` | A second key restricted to the site origin, or leave unset. It ships to every visitor, so never reuse the server key |
| `NEXT_PUBLIC_MAINNET_RPC_URL` | An Ethereum mainnet RPC for ENS lookups, with the same exposure caveat |
| `NEXT_PUBLIC_SITE_URL` | The canonical origin, when it is not `https://usevennor.vercel.app` |
| `VENNOR_WEB_DEPLOYMENT` | A manifest path that replaces the bundled pair. Leave unset on the public site |
| `VENNOR_COHORT_DEPLOYMENT` | The cohort pair manifest path, when the operator runs one |
| `BLOB_READ_WRITE_TOKEN` | Created by attaching a private Blob store. Enables the shared solver relay |

`VERCEL` and `VERCEL_ENV` are set by the platform. Only `production` is indexed. `VENNOR_SOLVER_DB` and `VENNOR_RECEIPT_SERVICE` are for local and self-hosted runs and have no effect on Vercel.

Vercel uploads only what `.vercelignore` allows. The file is a whitelist: it excludes everything, then re-includes `web`, `sdk/src`, `deployments/1301/flow-workspace.json` and a few recordings. The web app must never import from `agents/src`, which is excluded, and a new manifest or data file the app imports must be re-included there. A file that is missing from the whitelist breaks the Vercel build without any local symptom, so run the production build after editing it.

## Scaffold entry points

Run `bash script/bootstrap.sh` from the repository root after cloning. It installs the template’s three locked submodules and the nested dependencies used by the Foundry remappings. The template’s [position-manager tests](../test/utils/libraries/EasyPosm.t.sol) use its local PoolManager, router and Permit2 fixtures. Run `forge test --match-contract '^(EasyPosmTest|FactoryTest)$'` to exercise those fixtures and the Vennor factory.

To run the Counter tutorial, use a separate checkout of Uniswap’s template at `1fbf955`. Follow its Foundry and Anvil setup. [Upstream setup](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/README.md#requirements)

After deploying Counter, set its address and both token addresses in the template’s `BaseScript.sol` before creating the pool. [Deploy Counter](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/00_DeployHook.s.sol) · [Create a pool and seed liquidity](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/01_CreatePoolAndAddLiquidity.s.sol) · [Add liquidity](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/02_AddLiquidity.s.sol) · [Swap](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/03_Swap.s.sol). The template also includes the [liquidity helpers](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/base/LiquidityHelpers.sol) and a [local v4 deployment script](https://github.com/Uniswap/v4-template/blob/1fbf95547791f0821a170b88c750cb2e04e6818b/script/testing/00_DeployV4.s.sol).

Vennor’s [DeployVennor script](../script/DeployVennor.s.sol) inherits the local [BaseScript](../script/base/BaseScript.sol). After staging the factory, its Foundry entry point selects the payer, mines the permissioned hook address, checks the prediction and broadcasts approvals followed by one factory call. That call creates the hook and both vaults, seals the registry and seeds both vaults. The script verifies the returned addresses, receiver shares and remaining allowances. The commands below exercise that deployment.

The rehearsal calls `stage(bytes)` to deploy the three helpers and factory. It then calls `run(Environment, bytes32, PairConfig, Seed[2])` with the staged factory runtime hash, reviewed pair terms and both seed deposits. The [rehearsal runner](../script/rehearse_deployment.py) supplies those tuples to Forge using `--sig`. The Foundry script obtains the payer through the inherited wallet selector when the call starts. Its salt search starts at `PairConfig.salt`. A repeat with the same terms and payer stops at the occupied hook before approving funds. Check the staged factory and existing receipts before retrying an interrupted broadcast.

The original Counter example uses the template’s default CREATE2 deployer. Vennor uses the factory-bound hook deployer because the pair ID commits to the payer, both seed receivers and amounts, the config and build. The Solidity script checks the winning candidate with the template’s HookMiner and the factory’s own prediction. Vennor supplies the reviewed manager and assets from its deployment environment.

## Mined local deployment

[Seed manifest and deployment receipts](../deployments/31337/solar/seeded-pair.json) · [Lifecycle receipts and block-pinned balances](../deployments/31337/solar/lifecycle.json) · [Deployment source](../script/DeployVennor.s.sol)

Both records were regenerated on the current contracts, with the flow route, from source `10bf14d` plus uncommitted changes, so they record `sourceDirty: true`. The verifier below rejects them with “Evidence mismatch: clean source revision” until they are regenerated after the owner’s commit. The regenerated run mined sixteen transactions through the seed at block 16, activations at blocks 23 and 25, the paired settlement at 27, the standalone at 30 and the two exits at 31 and 32. It uses the external test oracle; `--reference hook --flow-check` rehearses a hook-referenced pair and its flows instead. [Flow route](flow-route.md#reproduce)

The manifest identifies the payer, factory, three factory-bound helper deployers, hook, clearinghouse, two vaults, curators, share receivers, EIP-712 domain, pool key, creation and runtime hashes. Its source revision and per-file hashes identify the build in this repository. The deployer checks build identity before spending seed allowances. The SDK checks deployed bytecode hashes over the local RPC. The independent replay checks compiled creation code and reconciles the saved events and balances. Local transactions have receipt hashes in the files and no public explorer.

The fixture sorts the two local token addresses before assigning decimals. Currency 0 has 18 decimals and currency 1 has 6. The controlled oracle quotes 2,000 units of currency 1 per currency 0, or 2000000000 in atomic WAD. The payer mints test assets and approves the factory. Anvil controls time for activation and cooldown. Test-only curator keys authorize the paired and standalone settlements. The capture verifies signature recovery against original calldata before removing signature bytes from the exported settlement inputs. The artifact retains digests, transaction hashes, receipts and balance changes.

From the implementation root, use the versions in [DEPENDENCIES.md](../DEPENDENCIES.md). Put pinned Anvil and Cast on PATH or set VENNOR_ANVIL and VENNOR_CAST to their executable paths.

```sh
bun install --frozen-lockfile
forge build --offline
bun sdk/scripts/verify-lifecycle.ts deployments/31337/solar/seeded-pair.json deployments/31337/solar/lifecycle.json
python3 script/rehearse_deployment.py --sdk-check --lifecycle-check --output /tmp/vennor-replay/seeded-pair.json
bun sdk/scripts/verify-lifecycle.ts /tmp/vennor-replay/seeded-pair.json /tmp/vennor-replay/lifecycle.json
```

The second replay starts its own node and terminates it after the two full in-kind exits. Each run has its own block hashes and manifest digest. To reproduce the archived build, check out the sourceRevision from the manifest and pass absolute paths to the archived JSON files.

## Public upstream fork

[Fork input](../deployments/1301/fork-input.json) · [Recorded Forge result](../deployments/1301/solar/fork-result.json) · [Fork lifecycle source](../script/fork/UnichainLifecycle.t.sol)

The fixed upstream block hash is `0x48f75e0856e38a488519da02765b1bd630d8af11ef8c05c7588a68c312012523`. The runner checks the RPC header before and after simulation. The harness checks chain ID, block height, deployed code hashes, USDC implementation, decimals and address ordering, then uses the pinned v4 ABI to initialize and operate a fresh pool. This demonstrates compatibility for the exercised calls. [Official network information](https://developers.uniswap.org/docs/unichain/technical-information/network-information) · [Official deployment addresses](https://developers.uniswap.org/docs/unichain/technical-information/contract-addresses) · [Upstream block](https://unichain-sepolia.blockscout.com/block/69041742) · [Pinned v4 source](https://github.com/Uniswap/v4-core/tree/a7cf038cd568801a79a9b4cf92cd5b52c95c8585)

| Deployed dependency | Explorer | Decimals |
| --- | --- | --- |
| PoolManager | [0x00b036…62ac](https://unichain-sepolia.blockscout.com/address/0x00b036b58a818b1bc34d502d3fe730db729e62ac) | — |
| USDC, currency 0 | [Proxy](https://unichain-sepolia.blockscout.com/address/0x31d0220469e10c4e71834a79b1f276d740d3768f) · [Implementation at anchor](https://unichain-sepolia.blockscout.com/address/0x67ce6da63b1181557493a4a3d17b2cfbfa7d54a1) | 6 |
| WETH, currency 1 | [0x4200…0006](https://unichain-sepolia.blockscout.com/address/0x4200000000000000000000000000000000000006) | 18 |

The fork credits the test caller with 100,000 USDC and 50 WETH using balance-slot overrides, leaving upstream token supplies intact. It deploys a controlled reference and Vennor contracts in the simulation. Each vault receives 40,000 USDC and 20 WETH. A fixed human price of 2,000 USDC per WETH gives 500000000000000000000000000 WETH atoms per USDC atom scaled by 1e18. The harness sets observation timestamps, advances time by 11, 61 and 61 seconds, signs with test curators, and impersonates each local LP for its withdrawal. The rounding tolerance allows one atom of each currency, worth 500000001 WETH wei together at the fixture price. The test checks the loss in each asset after both activations and all three settlement legs. Its logs identify simulated contracts and settlement IDs. There are no public Vennor transaction receipts for this run.

```sh
python3 script/rehearse_fork.py --output /tmp/vennor-replay/fork-result.json
```

Fork reproduction requires historical state at the pinned block from the documented RPC. Both oracle fixtures expose operator-controlled price, tick and timestamp through IReferenceOracle. Their readings provide controlled settlement inputs. Production feed identity, freshness, sequencer behavior and stablecoin conversion require separate evaluation.
