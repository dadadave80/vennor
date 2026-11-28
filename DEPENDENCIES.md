# Reproducible dependencies

The prototype targets Solidity 0.8.26 and the Cancun EVM.

| Component | Pin |
|---|---|
| Uniswap v4 core | `d153b048868a60c2403a3ef5b2301bb247884d46` |
| OpenZeppelin Uniswap Hooks (vendored BaseHook) | `e59fe72c110c3862eec9b332530dce49ca506bbb` |
| forge-std (v4 submodule) | `1de6eecf821de7fe2c908cc48d3ab3dced20717f` |
| OpenZeppelin contracts (v4 submodule) | `dbb6104ce834628e473d2173bbc9d47f81a9eec3` |
| Solmate (v4 submodule) | `4b47a19038b798b4a33d9749d25e570443520647` |
| Foundry | `v1.10.1`, commit `7c15a1dd0ca75f2b4d6d7961ac55aacbe5cf6378` |
| Bun | `1.4.5` |
| SDK Ethereum client (viem) | `2.58.8` |
| Workspace TypeScript | `7.0.2` |

The official Uniswap v4 template pins this BaseHook revision. Vennor includes the original BaseHook.sol and MIT license under `src/vendor/openzeppelin-uniswap-hooks/`. Its v4 imports resolve to the core checkout listed above. [Template dependency tree](https://github.com/Uniswap/v4-template/tree/1fbf95547791f0821a170b88c750cb2e04e6818b/lib) · [Pinned BaseHook source](https://github.com/OpenZeppelin/uniswap-hooks/blob/e59fe72c110c3862eec9b332530dce49ca506bbb/src/base/BaseHook.sol)

The SDK pins viem for its bigint-aware ABI codec, EIP-712 hashing and typed RPC reads. Its output is checked against Foundry-generated Vennor vectors. The root Bun lockfile fixes the transitive dependency versions for both SDK and web.

Foundry Linux amd64 archive SHA-256: `577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc`.
Bun Linux x64 archive SHA-256: `94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb`.
Both binary downloads were checked against the hashes published in their official GitHub releases.

Bootstrap source dependencies:

```sh
git clone https://github.com/Uniswap/v4-core.git lib/v4-core
git -C lib/v4-core checkout d153b048868a60c2403a3ef5b2301bb247884d46
git -C lib/v4-core submodule update --init --recursive
```

Uniswap v4 core retains its upstream license. OpenZeppelin, forge-std and Solmate retain their respective licenses. Mandate source is an independent implementation; no Umia source is copied.
