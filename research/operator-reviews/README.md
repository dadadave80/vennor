# Operator review register

**28 November 2026.** Zero invitations sent, zero independent reviews received, zero operator-authorized agents and zero publishable names or quotes. The [draft invitations](../../docs/outreach-drafts.md) describe candidate fit. Each team’s response status is **unsent**. The [review packet](../../docs/operator-evaluation.md) is available for a read-only shadow evaluation.

## Recording a response

An authorized invitation and its outcome belong in the contact history. Record the date, channel, message version, participant alias, response and any agreed next step. Keep an unanswered invitation open or mark it unanswered on the observation date. Record an explicit decline as given. Create an operator review only if the participant actually reviews material.

Use the SDK’s `OperatorReviewRecord` and run `validateOperatorReviewRecord` before including an authorized record. Follow its exact types and required fields. [Record definition](../../sdk/src/types.ts) · [Validator](../../sdk/src/records.ts)

| Field | Evidence to retain |
|---|---|
| `schema`, `reviewId`, `participantRef`, `reviewedAt` | Use `vennor.operator-review.v1`, a unique ID, an alias and the actual UTC review time. Record the participant’s role in their consented feedback. |
| `provenance`, `authorityEvidence` | Mark a human operator `external-operator`, an independently operator-authorized agent `authorized-operator-automation`, or a project participant `project-team`. For an external agent, require an artifact proving the scope and operator control. Use null for absent authority evidence. |
| `reviewedEvaluationIds`, `confirmedFieldPaths` | List only the evaluations seen and fields actually confirmed. Link the exact source dataset and case version. Keep inferred and unknown fields labeled. |
| `feedback`, `furtherEvaluation` | Point to the consented artifact using `pathOrUri` and SHA-256. Preserve the exact response, objections, examples and next step in the permitted destination. Use `yes`, `no`, `conditional` or `unanswered` for willingness to continue. |
| `permissionToName`, `permissionToQuote` | Default each to false. Retain separate affirmative permission for a particular attribution and exact quotation. Record any scope, expiry or logo permission separately. |

Keep identifiable raw replies, private strategies, signatures and authority artifacts in the agreed restricted location. Publish a redacted record only within the operator’s disclosure scope and with Dave’s approval. Permission for private analysis grants no trading authority. An independently operated strategy agent can contribute an operator leg with documented authorization. Team-run self-play remains internal evidence. One confirmed operator leg paired with a synthetic counterpart establishes a reviewed workflow. Two-sided demand requires two independent compatible requests.
