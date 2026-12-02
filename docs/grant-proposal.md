# Grant proposal · Reproducing coordinated Uniswap v4 rebalances

**Hold the Open Grants application.** As of 28 November 2026, David Dada’s team has verified the software internally. The public Open Grants criteria require actual use by multiple independent teams for a toolkit or SDK. Vennor has zero verified independent team integrations. The Foundation commissions standalone research by invitation and routes hook audit support through its Security Fund. The tooling request remains unpriced. [Current eligibility criteria](https://uniswap.notion.site/UF-Open-Grants-Eligibility-Criteria-3275073cd08a80b599a9f5b9687b158b)

When two LP managers need opposite inventory, each must decide whether waiting for the other will leave its LPs better off than executing immediately. A solver can estimate the benefit of the pair while overlooking the cost borne by one vault. We propose an eight-week public study and integration release for Uniswap v4 builders. It would let a manager reproduce a decision from the information available at the time, check its own asset outcome, and see where coordination fails.

## Evidence already delivered

The existing SDK, bounded clients, RFQ fallback, indexer, connected application, synthetic study, Foundry benchmarks, local receipts and fork rehearsal are completed inputs with **$0 requested for their development**. On Anvil, three curator authorizations covered the paired and standalone settlements, and each LP redeemed its own vault to zero supply. A simulation at Unichain Sepolia block 69,041,742 exercised both routes against the deployed PoolManager and token contracts using a controlled oracle. A separate synthetic hour yielded zero matches across seven eligible requests. The grant would test whether these interfaces and comparisons survive independent use. [Deployment and replay](DEPLOYMENT.md) · [Synthetic study](https://github.com/dadadave80/vennor/blob/be20f7828282b8d44e39c2177782644e1b205ffa/research/results/report.md) · [Measured controls](../evidence/runs/vennor-solar-release/release.md)

## Future public outputs

Weeks begin on an agreed grant start date. Proposed owners are roles awaiting confirmation. Each milestone produces an artifact a grant reviewer can inspect.

| Period and owner | New public deliverable | Acceptance and KPI |
| --- | --- | --- |
| Weeks 1–2 · research lead | Publish a versioned operator-data specification supplement and a preregistered compatibility and latency method. Define eligible request roots, revisions, decision cutoff, waiting rules, contemporaneous alternatives, cost payer and consent. | One tagged method and data dictionary, with worked examples for unavailable quotes and cancelled requests. Freeze the denominator and reporting rules before inspecting contributed outcomes. |
| Weeks 3–4 · integration engineer | Release an external integrator example that imports the existing SDK from a separate project, plus a portable replay bundle and clean-machine instructions. | A second environment reproduces the published bundle. Record versions, hashes, expected outputs and discrepancies. Track independent reproduction separately from team runs. |
| Weeks 5–6 · external reviewer and engineer | Commission a scoped independent review of signing, factory/helper binding, native callbacks, budget reconciliation and exits. Publish permitted findings, remediation and retest outcomes. | One agreed scope, one reviewer report and a disposition for every finding. Identify unresolved risk and record who retested each fix. Reviewer availability and publishable terms are prerequisites. |
| Weeks 7–8 · research lead | Release an opt-in compatibility/latency evaluation, de-identified inputs where permitted, and a conclusion on where pairing merits integration. | Report all eligible requests, matched count and notional, time to inclusion, per-vault outcomes and missing counterfactuals by provenance. Targets are three conversations across two organizations and one sandbox evaluation. Publish actual participation and a synthetic-only conclusion if contributions are unavailable. |

A reviewer can accept a well-evidenced negative result. Trace publication requires separate attribution and data permissions. A consenting operator reviewing one leg counts as one reviewed leg. Proposed reporting follows monthly milestone check-ins and a quarterly KPI review if applicable. [Operator packet](operator-evaluation.md) · [Foundation grantee toolkit](https://www.uniswapfoundation.org/grantee-toolkit)

## Budget basis and quotes

**US$32,000 is the unapproved, program-wide scenario from the handoff.** These ceilings describe possible future work across funding routes. No project-specific supplier quote or approved labor rate is on file. The applicant must replace each allowance with confirmed quantities and rates, deduct overlapping support and submit the resulting total.

| Future expense | Scenario ceiling, USD | Cost basis to confirm |
| --- | ---: | --- |
| Engineering and integration | 18,000 | External-client integration, portable reproduction, remediation and retest. Obtain hours by milestone and an agreed rate. |
| Independent security review | 8,000 | Placeholder for the specific review and retest scope. Obtain a dated written quote, scope exclusions, availability and publication terms. Deduct any security subsidy. |
| Research | 3,000 | Prospective study design, permitted trace normalization, evaluation and analysis. Confirm researcher hours and rate. |
| Documentation | 2,000 | External adoption guide, reproducibility notes and public findings from this grant. Confirm author hours and rate. |
| Infrastructure | 1,000 | Future archival RPC, CI and artifact retention. Estimate actual usage, deduct free allowances and remove amounts covered by existing accounts. |
| **Provisional total** | **32,000** | **Final request and milestone payments await applicant and funder agreement.** |

The following allocation maps the scenario to its deliverables. Figures are USD estimates. Only qualifying, incremental tooling costs could enter a future Ecosystem application once independently used. Remove standalone research, audit, completed work and any separately funded share. Obtain actual rates and cost allocations before setting any request.

| Proposed milestone | Engineering | Review | Research | Docs | Infrastructure | Scenario total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 · method and data specification | 2,000 | 0 | 1,000 | 500 | 0 | 3,500 |
| 2 · integrator and reproduction release | 10,000 | 0 | 0 | 500 | 500 | 11,000 |
| 3 · independent review and remediation | 4,000 | 8,000 | 0 | 0 | 0 | 12,000 |
| 4 · opt-in evaluation and public conclusion | 2,000 | 0 | 2,000 | 1,000 | 500 | 5,500 |

One published infrastructure price provides a scale check. On 28 November 2026 Cloudflare listed R2 Standard storage at $0.015 per GB-month with a monthly 10 GB-month free allowance. At an illustrative 20 GB held for each of two months and the whole free allowance available, storage alone would cost $0.30 before operations or tax. RPC history and CI have separate usage and pricing. This public tariff provides no basis for claiming a $1,000 invoice or a security-review quote. Record supplier, scope, date, expiry and net payable amount when actual quotes arrive. [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Intake and decision status

The Foundation’s build page still links a retired HubSpot form. Its notice points to the replacement Open Grants application. The published Ecosystem category covers reusable liquidity tools and SDKs. The eligibility criteria require credible evidence of use by multiple independent teams. A peer interview, permission to analyse a trace, a promise to integrate or our own controlled runs do not establish that use. Document the independent teams’ actual integration artifacts, with permission, before offering a tooling application. Keep standalone research on an invited track and price any audit separately through UFSF, subject to its own selection. There is no invitation, subsidy or confirmed grant amount on file. [Funding routes](https://www.uniswapfoundation.org/build) · [Intake migration notice](https://share.hsforms.com/1fxQjPQTgTYmPwlYxxKlSGQsdca9) · [Eligibility criteria](https://uniswap.notion.site/UF-Open-Grants-Eligibility-Criteria-3275073cd08a80b599a9f5b9687b158b) · [UFSF application](https://areta.fillout.com/ufsf-projects)

The current form requests project and team identity, contact email and Telegram, website, project X account, codebase, launch stage, beneficiaries, Uniswap contribution, metrics, milestones, itemized amount and prior grants. The team can describe the nonfinancial support it would value: an introduction to an independent v4 integrator willing to test the replay bundle. A deck or overview is optional. Supply applicant-approved profiles and discoverable shipped work, confirm legal details and availability privately, then recheck the form before filing. Prior grants, credits and subsidies paying for a deliverable reduce its proposed request. The Foundation describes diligence, KYC, milestone-based payments and periodic reporting. No submission, award, vendor engagement or operator commitment is recorded. [Replacement application](https://uniswap.notion.site/bdb023b007ec444f8616d38b554163fa) · [Funding FAQ](https://www.uniswapfoundation.org/faqs) · [Grantee toolkit](https://www.uniswapfoundation.org/grantee-toolkit)
