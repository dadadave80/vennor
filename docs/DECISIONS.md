# Vennor implementation decisions

## 28 November 2026

- Initialized an isolated implementation repository below the handoff directory. This keeps the delivered archive and planning documents outside the implementation worktree.
- Preserved the historical source and delivery identities separately. Fresh baseline evidence names the actual local Git revision and compiler toolchain. See [the reproduction record](BASELINE.md).
- Kept Solidity at 0.8.26 with Cancun and the pinned canonical v4 core for this reproduction. Using the historical compiler and Forge version allows the bytecode-sensitive benchmark and gas comparison to be checked directly.

- Bound each typed CREATE2 helper to the predicted factory address and passed the factory explicitly as the child bootstrapper or hook initializer. The pinned vault helper fits under EIP-170, so this deployment uses three helpers. The full verification run checks all seven deployable artifacts against both EIP-170 and EIP-3860, including constructor arguments.
