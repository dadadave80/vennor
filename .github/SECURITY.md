# Reporting a Vennor security issue

Email David Dada privately with the subject `Vennor security`. Keep sensitive details out of issues, pull requests, and demo recordings. If the details need an encrypted channel, use the first email to arrange one. [daveproxy80@gmail.com](mailto:daveproxy80@gmail.com?subject=Vennor%20security)

## What to include

- Identify the affected component and Git revision. For a deployed contract, include the chain ID and contract address. A public transaction hash or block number can help distinguish a testnet observation from a local fork.
- Describe the expected behavior, what you observed, and who could be affected. For example, specify whether the issue affects an LP’s ability to withdraw, a curator’s signed limits, or a solver’s settlement.
- Share any relevant redacted logs or a failing local test you already have. Keep private keys, seed phrases, access tokens, and executable settlement signatures out of the report. A report is welcome even if some details are missing.

## Scope and follow-up

Reports are welcome for the contracts, SDK, strategy agents, web app, and the documented Unichain Sepolia deployment. Start with `main` for source issues. The deployment record identifies the exact revision and addresses used on chain. [Testnet deployment](../docs/TESTNET.md#flow-route-on-unichain-sepolia) · [Known flow-route limits](../docs/flow-route.md#stated-limits)

Use a local chain or disposable fork with accounts you control if you need to check an observation. The maintainer will assess the report and coordinate any fix and disclosure with you. Please keep sensitive details private while that review is underway.
