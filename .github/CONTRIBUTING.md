# Contributing to Vennor

Bug reports, tests, documentation fixes, and protocol improvements are welcome. For an ordinary bug, open an issue with the component, observed behavior, and expected result. If the issue could put funds, signing authority, or private data at risk, use the private reporting channel. [Open an issue](https://github.com/dadadave80/vennor/issues/new) · [Security policy](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Make a change

1. Start from current `main` on a descriptive branch such as `fix/vault-withdrawal-rounding` or `docs/solver-walkthrough`. Use the project’s pinned versions of Foundry, Solar, and Bun. [Dependency pins](../DEPENDENCIES.md)
2. Keep the change focused. For a behavior change, add or update a test that demonstrates the expected result. For a bug fix, show the case that failed before the change.
3. Run the checks for the component you changed. The README lists the Foundry, Python, SDK, Agents, and Web commands. Shared SDK changes also affect the agents and web app. [Test commands](../README.md#run-locally)

### Solidity changes

Use a leading underscore for every function input (`_vault`) and a trailing underscore for every named return (`priceWad_`). Give each return value a name. Private state variables use plain names. Keep protocol structs and enums in `VennorTypes.sol` and use NatSpec to document each type and its fields or enum values. [Protocol types](../src/VennorTypes.sol)

If a change affects an exported contract ABI, rebuild the contracts, regenerate the SDK ABI, and commit the updated `sdk/src/abi.ts` alongside the contract. Run these commands from the repository root.

```sh
forge build --offline --sizes
python3 script/export_sdk_abi.py
python3 script/export_sdk_abi.py --check
```

## Open a pull request

Target `main`. Explain the behavior before and after the change, how you checked it, and any effect on LPs, curators, traders, or solvers. A screenshot is useful for a visible UI change. If you include transaction evidence, label it as a local run, a fork rehearsal, or a public testnet transaction so reviewers can verify it against the right chain.
