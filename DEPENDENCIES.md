# Reproducible dependencies

Current builds, deployments and CI use Solar 0.3.1 targeting Cancun. Install the Solar binary bundled with Foundry v1.10.1 on PATH. The archived submission at `2341e4b` uses solc 0.8.26 and its original receipts. Each compiler has its own SDK signing fixture because bytecode determines the hook address and pool ID.

| Component | Pin |
|---|---|
| Uniswap v4 core | `a7cf038cd568801a79a9b4cf92cd5b52c95c8585` |
| Uniswap v4 template | `1fbf95547791f0821a170b88c750cb2e04e6818b` |
| forge-std (template) | `8bbcf6e3f8f62f419e5429a0bd89331c85c37824` |
| Hookmate | `33408fbc15e083eb0bc4205fa37cb6ba0a926f44` |
| Uniswap v4 periphery | `eeb3eff28dd5f5f17aa94180fa3610ff59b0e1c8` |
| OpenZeppelin Uniswap Hooks | `e59fe72c110c3862eec9b332530dce49ca506bbb` |
| forge-std (v4 submodule) | `1de6eecf821de7fe2c908cc48d3ab3dced20717f` |
| OpenZeppelin contracts (v4 submodule) | `dbb6104ce834628e473d2173bbc9d47f81a9eec3` |
| Solmate (v4 submodule) | `4b47a19038b798b4a33d9749d25e570443520647` |
| Solar | `0.3.1`, commit `a849fe3d14dd46c133efeba197b4838f07c107b5` |
| Foundry | `v1.10.1`, commit `7c15a1dd0ca75f2b4d6d7961ac55aacbe5cf6378` |
| Bun | `1.4.5` |
| SDK Ethereum client (viem) | `2.58.8` |
| Workspace TypeScript | `7.0.2` |

The root Foundry project uses the official scaffold's three gitlinks, lockfile, remappings, Counter example, test utilities and deployment base script. Both v4-core import aliases resolve to the same checkout under Uniswap Hooks. The previous release's core pin (`d153b048`) and this scaffold pin have identical Solidity sources and nested dependency pins. Vennor uses the pinned Solar compiler, optimizer and existing filesystem permissions for evidence. The default profile also permits the template snapshot directory. Vennor’s scripts and tests run with Foundry FFI disabled. [Uniswap template revision](https://github.com/Uniswap/v4-template/tree/1fbf95547791f0821a170b88c750cb2e04e6818b)

The release uses 1,500 optimizer runs. In the sampled Solar builds at `63afa74`, this saved 2,164 call gas on a crossed settlement and 993 on a standalone settlement compared with 200 runs. [Optimizer measurements](https://github.com/dadadave80/vennor/blob/3624341424e6be21f282b48049d54088f8617171/reports/optimizer-runs.md)

The SDK pins viem for its bigint-aware ABI codec, EIP-712 hashing and typed RPC reads. Its output is checked against Foundry-generated Vennor vectors. The root Bun lockfile fixes the transitive dependency versions for both SDK and web.

Foundry Linux amd64 archive SHA-256: `577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc`.
Bun Linux x64 archive SHA-256: `94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb`.
Both binary downloads were checked against the hashes published in their official GitHub releases.

From a Git checkout, initialize the pinned dependencies with `bash scripts/bootstrap.sh`. The script fetches the three template submodules, the canonical core with its dependencies, and the periphery and Permit2 interfaces used by the scaffold tests and scripts.

The imported template has its own [MIT license](LICENSE.v4-template). Each dependency retains its upstream license. Vennor retains its [project license](LICENSE).
