# Mandate reference reproduction

On 28 November 2026 a separate clean checkout reproduced all four archived scenario records, including the per-vault amounts and call gas, and the historical source-tree digest. The [run manifest](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/reproductions/mandate-478ece3/evidence/run.json) binds these results to the actual local import commit. The archive in the supplied handoff remains the complete historical source package.

| Identity | Value |
| --- | --- |
| Original source package SHA-256 | `e92b228d7c4d031800e0528a061c0f918102af4d4e8701accbc31e659d740014` |
| Historical delivery revision | `573984bbd2d9ee70a960b581b0686e106c7fe7c1` |
| Historical executed revision | `fdc8e84dbc5cad28089090ff873e6c719aa772b8` |
| Local imported source revision | `478ece34ee1507a0a7e11215a131f2b6dc68a83b` |
| Reproduced source-tree digest | `e1ebdf71a10094c6269f7410be982e60bc9c0076e1c7bbcf06faa386c3ac3797` |

The new repository starts at the import commit and does not contain the original Git history. The import retained source, test, tool, UI and evidence bytes. The archive's top-level `docs/` directory was excluded as a unit to keep its historical plans and specification out of this worktree. For references to those documents in historical reports, open the original archive. All eight handoff file checksums passed.

## Reproduce the run

Clone this repository into a separate directory and check out the import revision. Install the versions in [the dependency list at that revision](https://github.com/dadadave80/vennor/blob/478ece34ee1507a0a7e11215a131f2b6dc68a83b/DEPENDENCIES.md), with the pinned Forge and a Python 3 executable named `python` on `PATH`. From that checkout run the following commands.

```sh
bash scripts/bootstrap.sh
bash scripts/verify.sh
cd web
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

The reproduction used Darwin arm64, Forge 1.10.1 (`7c15a1dd0ca75f2b4d6d7961ac55aacbe5cf6378`), solc 0.8.26, Cancun, Python 3.11.18 and Bun 1.4.5. The Darwin arm64 Foundry release archive had SHA-256 `c9b7a341c64bc707d61b020f22370060640a904c6e84324881b3f9fb434b9f88`. The host default Forge was 1.10.0. The reproduction placed 1.10.1 first on PATH and checked all recursive upstream revisions.

The final run started with the scenario files, source hashes, Forge/Python results, size output and manifest removed from the isolated checkout. All were regenerated. It passed 64 Solidity tests and 43 Python tests, including 77 shared crossing vectors and two Solidity fuzz properties at 512 runs each. The UI passed typecheck, six Bun tests and a production build. [Raw verification records](https://github.com/dadadave80/vennor/tree/be20f7828282b8d44e39c2177782644e1b205ffa/reproductions/mandate-478ece3/evidence) and [command outputs](https://github.com/dadadave80/vennor/tree/be20f7828282b8d44e39c2177782644e1b205ffa/reproductions/mandate-478ece3/logs) are stored separately from the archive's historical records.

The archived UI browser receipt was reused by the historical assembler, which verifies its source hashes. The reproduced UI checks cover typechecking, unit tests and the production build. The historical suite has no stateful invariant entry point, no standalone settlement and no public deployment. The four matched scenarios used controlled assets, a controlled oracle and synthetic solver quotes.

## Implementation decisions, 28 November 2026

- Initialized an isolated implementation repository below the handoff directory. This keeps the delivered archive and planning documents outside the implementation worktree.
- Preserved the historical source and delivery identities separately. Fresh baseline evidence names the actual local Git revision and compiler toolchain.
- Kept Solidity at 0.8.26 with Cancun and the pinned canonical v4 core for this reproduction. Using the historical compiler and Forge version allows the bytecode-sensitive benchmark and gas comparison to be checked directly.
- Bound each typed CREATE2 helper to the predicted factory address and passed the factory explicitly as the child bootstrapper or hook initializer. The pinned vault helper fits under EIP-170, so this deployment uses three helpers. The full verification run checks all seven deployable artifacts against both EIP-170 and EIP-3860, including constructor arguments.
