# Uniswap v4 scaffold deployment evidence

The selected environment is an isolated Anvil chain, ID 31337, with Cancun rules and genesis timestamp 1800000000. It runs the pinned canonical PoolManager and newly deployed test tokens. An independent Forge simulation uses the deployed PoolManager and tokens at Unichain Sepolia block 69041742. Neither environment requires a funded wallet. Public deployment and production oracle selection remain owner decisions.

## Scaffold entry points

Run `bash scripts/bootstrap.sh` from the repository root after cloning. It installs the template’s three locked submodules and the nested dependencies used by the Foundry remappings. The template’s [Counter example](../src/Counter.sol) and [position-manager tests](../test/utils/libraries/EasyPosm.t.sol) use its local PoolManager, router and Permit2 fixtures. Run `forge test --match-contract '^(CounterTest|EasyPosmTest|FactoryTest)$'` to exercise those fixtures and the Vennor factory.

Vennor uses the template’s [00_DeployHook entry point](../script/00_DeployHook.s.sol). The rehearsal calls `stage(bytes)` to deploy the three helpers and factory, then `mine(address,address,bytes)` to select a configuration salt. The script uses the template’s HookMiner to compute the CREATE2 address from the factory-bound hook helper and Vennor’s derived component salt. It checks the factory’s prediction and verifies the deployed pair after seeding.

The final Forge call uses `run()`. Its input, `VENNOR_DEPLOYMENT_PACKET`, is hex-encoded `abi.encode(bytes encodedEnvironment, bytes32 stagedFactoryRuntimeHash, bytes encodedConfigAndSeeds)`. The template selects the signing wallet or explicit sender as payer. The [rehearsal](../scripts/rehearse_deployment.py) prepares this packet and runs the complete sequence on a fresh local node. The payer approves exact token amounts and the factory creates the hook and seeds both vaults in one transaction.

The [Counter deployer](../script/00_DeployCounter.s.sol) and numbered liquidity and swap tutorials use [ExampleBaseScript](../script/base/ExampleBaseScript.sol) for their fixture addresses. The [previous Vennor Forge target](../script/DeployVennor.s.sol) still exposes its staged interface.

## Mined local deployment

[Seed manifest and deployment receipts](../deployments/31337/template-deploy/seeded-pair.json) · [Lifecycle receipts and block-pinned balances](../deployments/31337/template-deploy/lifecycle.json) · [Deployment source](../script/00_DeployHook.s.sol)

The manifest identifies the payer, factory, three factory-bound helper deployers, hook, clearinghouse, two vaults, curators, share receivers, EIP-712 domain, pool key, creation and runtime hashes. Its source revision and per-file hashes identify the build in this repository. The deployer checks build identity before spending seed allowances. The SDK checks deployed bytecode hashes over the local RPC. The independent replay checks compiled creation code and reconciles the saved events and balances. Local transactions have receipt hashes in the files and no public explorer.

The fixture sorts the two local token addresses before assigning decimals. Currency 0 has 18 decimals and currency 1 has 6. The controlled oracle quotes 2,000 units of currency 1 per currency 0, or 2000000000 in atomic WAD. The payer mints test assets and approves the factory. Anvil controls time for activation and cooldown. Test-only curator keys authorize the paired and standalone settlements. The capture verifies signature recovery against original calldata before removing signature bytes from the exported settlement inputs. The artifact retains digests, transaction hashes, receipts and balance changes.

From the implementation root, use the versions in [DEPENDENCIES.md](../DEPENDENCIES.md). Put pinned Anvil and Cast on PATH or set VENNOR_ANVIL and VENNOR_CAST to their executable paths.

```sh
bun install --frozen-lockfile
forge build --offline
bun sdk/scripts/verify-lifecycle.ts deployments/31337/template-deploy/seeded-pair.json deployments/31337/template-deploy/lifecycle.json
python3 scripts/rehearse_deployment.py --sdk-check --lifecycle-check --output /tmp/vennor-replay/seeded-pair.json
bun sdk/scripts/verify-lifecycle.ts /tmp/vennor-replay/seeded-pair.json /tmp/vennor-replay/lifecycle.json
```

The second replay starts its own node and terminates it after the two full in-kind exits. Each run has its own block hashes and manifest digest. To reproduce the archived build, check out the sourceRevision from the manifest and pass absolute paths to the archived JSON files.

## Public upstream fork

[Fork input](../deployments/1301/fork-input.json) · [Recorded Forge result](../deployments/1301/template-deploy/fork-result.json) · [Fork lifecycle source](../script/fork/UnichainLifecycle.t.sol)

The fixed upstream block hash is `0x48f75e0856e38a488519da02765b1bd630d8af11ef8c05c7588a68c312012523`. The runner checks the RPC header before and after simulation. The harness checks chain ID, block height, deployed code hashes, USDC implementation, decimals and address ordering, then uses the pinned v4 ABI to initialize and operate a fresh pool. This demonstrates compatibility for the exercised calls. [Official network information](https://developers.uniswap.org/docs/unichain/technical-information/network-information) · [Official deployment addresses](https://developers.uniswap.org/docs/unichain/technical-information/contract-addresses) · [Upstream block](https://sepolia.uniscan.xyz/block/69041742) · [Pinned v4 source](https://github.com/Uniswap/v4-core/tree/a7cf038cd568801a79a9b4cf92cd5b52c95c8585)

| Deployed dependency | Explorer | Decimals |
| --- | --- | --- |
| PoolManager | [0x00b036…62ac](https://sepolia.uniscan.xyz/address/0x00b036b58a818b1bc34d502d3fe730db729e62ac#code) | — |
| USDC, currency 0 | [Proxy](https://sepolia.uniscan.xyz/address/0x31d0220469e10c4e71834a79b1f276d740d3768f#code) · [Implementation at anchor](https://sepolia.uniscan.xyz/address/0x67ce6da63b1181557493a4a3d17b2cfbfa7d54a1#code) | 6 |
| WETH, currency 1 | [0x4200…0006](https://sepolia.uniscan.xyz/address/0x4200000000000000000000000000000000000006#code) | 18 |

The fork credits the test caller with 100,000 USDC and 50 WETH using balance-slot overrides, leaving upstream token supplies intact. It deploys a controlled reference and Vennor contracts in the simulation. Each vault receives 40,000 USDC and 20 WETH. A fixed human price of 2,000 USDC per WETH gives 500000000000000000000000000 WETH atoms per USDC atom scaled by 1e18. The harness sets observation timestamps, advances time by 11, 61 and 61 seconds, signs with test curators, and impersonates each local LP for its withdrawal. The rounding tolerance allows one atom of each currency, worth 500000001 WETH wei together at the fixture price. The test checks the loss in each asset after both activations and all three settlement legs. Its logs identify simulated contracts and settlement IDs. There are no public Vennor transaction receipts for this run.

```sh
python3 scripts/rehearse_fork.py --output /tmp/vennor-replay/fork-result.json
```

Fork reproduction requires historical state at the pinned block from the documented RPC. Both oracle fixtures expose operator-controlled price, tick and timestamp through IReferenceOracle. Their readings provide controlled settlement inputs. Production feed identity, freshness, sequencer behavior and stablecoin conversion require separate evaluation.
