# Vennor demo subgraph

The subgraph indexes the demo runner and demo clearinghouse on chain 1301. It stores caller history and exact settlement facts. The workspace still verifies the canonical transaction receipt before displaying the fills.

## Local checks

Build the two contracts with the repository’s pinned Foundry toolchain. Then run these commands from `subgraph/`.

```sh
bun install --frozen-lockfile
bun run prepare:manifest
bun run prepare:manifest --check
bun run codegen
bun run build
bun run test:scripts
bun run test:mappings
```

The hosted probes passed on Goldsky with manifest spec `1.3.0`, mapping API `0.0.9`, and manifest network `unichain-sepolia`. Goldsky reports the chain as `unichain-testnet`. The runner probe returned log 27 and the ordering probe returned `23, 25, 26, 27` in invocation order at the known rebalance. Their deployment CIDs are `QmZaTRozdCnhhULyRsytN3NDV23oQyp6aq4zbpWNQ6dT9p` and `QmZk1ATpSq29EuveX2of8Ddoz6zxPchioenNBKJYDW2X9m`.

## Workspace configuration

Set `VENNOR_SUBGRAPH_URL` to the reviewed GraphQL endpoint and `VENNOR_SUBGRAPH_DEPLOYMENT` to its deployment CID together. Set `VENNOR_SUBGRAPH_AUTHORIZATION` only for endpoints that require an Authorization header. Unsetting the URL restores Blockscout history on the next GitHub-linked deployment.

Goldsky version `vennor-demo/1.0.0` has deployment CID `QmZNJediPE2PUY3nG9qg3ZcAMBQtPxc59p3shFj7jaRrqA` and manifest hash `0xdfbc1b7652a012beac448ea9c2236abd11036fd257243f786a500d831ae83dc3`. It passed canonical receipt parity for [the real demo run](https://unichain-sepolia.blockscout.com/tx/0xf9d315bcca73909c39f70fbd594f82af7f1df60b79d8084a9bc460d76600db88) at block 69,473,992.

```sh
bun run check:parity "$VENNOR_SUBGRAPH_URL" "$VENNOR_SUBGRAPH_DEPLOYMENT"
```
