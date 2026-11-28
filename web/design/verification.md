# Design and verification ledger

## Selected concept

The generated `concept.png` is the visual reference for the complete pending-evidence desktop screen. It was selected within the authorized build, without a separate design-approval pause. All data and controls are implemented as semantic HTML. No raster asset stands in for the interface.

## Design system

- Canvas `#f7f7f2`; surface `#ffffff`; forest ink `#143f33`; sage border `#bdc9ba`; active stage `#e1ead8`; Vault B accent `#be5b2e`.
- Locally bundled DM Sans Variable, with Arial fallback; main heading 44px desktop/34px small mobile; section headings 28px; body 16px; metadata 12–14px.
- One main panel plus unboxed provenance rail; paired vault columns; open metadata and gate rows. No dashboard card grid or generated metric widgets.
- Three navigation views, one actual-scenario select, stage selectors, comparison selectors, expandable/filterable checks and receipt/reload actions.
- Minimal outline arrows/refresh icon, matching text color; no external brand art.

## Allowed primary-screen copy

Mandate; Transition; Comparison; Guarantees; Evidence pending (replaced by the loaded evidence source); Independent mandates. One atomic transition.; Inspect how two vaults coordinate liquidity while keeping their own limits and exit rights.; 2 independent vaults; 1 static-fee pool; WETH / USDC fixture; Local evidence; The transition; Scenario; Opposing inventory (pending fallback only); Vault A; Vault B; Before; After; WETH; USDC; LP range; Remove ranges; Cross + residual; Restore ranges; The solver supplies unmatched inventory.; Run provenance; Environment; Source revision; Generated; Pending; No execution result loaded.; Download receipt; Checks that matter; Independent vault bounds; Atomic rollback; In-kind exit; Gross matching is not yield. Model assumptions and execution evidence are labeled separately.

Actual labels, values, limitations and test identifiers from the generated evidence are permitted additions; the UI cannot fabricate them.

## Intentional functional extensions

- A small reload control is necessary because the evidence generator can update its file while the page stays open.
- The token-pair metadata explicitly says fixture; native tests use exact-transfer mock assets and a controlled oracle.
- Once evidence loads, rows show per-vault charged cost, remaining allowance and epoch; these are necessary to inspect the user's independent protections.
- Comparison and Guarantees views preserve the same typography, palette and panel/row system. They are required by the requested workflow.
- Loaded records carry source-specific status, limitations and test references; these replace pending placeholders.
- On phones the two vault columns stack and the provenance rail follows the main panel.

## Completed verification

Production build, standalone TypeScript check and six evidence-integrity unit tests pass. Sixteen browser interaction/integrity checks pass against the actual four-scenario manifest. The missing-file and invalid-schema states were exercised separately with local test interception; they did not alter the real evidence file.

The connected Browser plugin was unavailable and the cloud browser could not reach the local server. Verification therefore used repository-local Playwright with a pinned `@sparticuz/chromium` 158.0.0 package in an isolated scratch directory. The server and browser ran in the same test process namespace. No cloud-browser restriction or network policy was modified. The npm-distributed browser was used after the standard Playwright binary download was unavailable.

Desktop viewport: **1487 × 1058**, the concept's native dimensions. Mobile viewport: **390 × 844**. Screenshots capture the full document. Both pending and recorded mobile states have document/body width exactly 390px. No page errors occurred; the actual record produced no browser console errors. The single 404 in the missing-file test is expected.

The selected concept and latest implementation screenshots were inspected with `view_image`. Transition, Comparison and Guarantees desktop views and the recorded mobile layout were visually reviewed. The implementation was verified against the selected design, with the required functional extensions below. No material clipping, overflow or interaction mismatch remains in the inspected views.

## Fidelity ledger

| Comparison point | Concept / intended behavior | Rendered evidence and outcome |
| --- | --- | --- |
| Main copy and navigation | Exact heading, subtitle and three views. | Preserved; the selected view changes correctly. Motion-complete screenshots avoid capturing an old tab's fading underline. |
| Palette and hierarchy | Off-white canvas, forest typography, sage rules, terracotta Vault B. | Preserved in all desktop views and mobile; no gradients, stock art or added promotional badges. |
| Main layout | One paired-vault panel plus a provenance rail, followed by check rows. | Preserved. Actual data adds expenditure/epoch and settlement rows, extending the loaded page vertically without clipping. |
| Typography and numeric content | Clear editorial heading and deliberate UI typography. | Locally bundled DM Sans; compact data labels accommodate 18/6-decimal evidence. Exact atomic values remain in tooltips and the downloaded receipt. |
| Controls and states | Scenario selection, stage selection, comparison and checks. | All four actual scenarios selectable; stage text updates; check filters and expanded test references work. |
| Honest comparison | Related runs only; gross quantity distinct from yield; gas scope explicit. | Opposing fixture shows 88.9% gross reduction, same-direction 0%; unrelated pairing is unconfirmed; EVM call gas is labeled with its excluded costs. |
| Responsive behavior | Readable small-screen continuation. | Vaults stack, provenance follows the main panel, the header wraps intentionally, and actual data causes no horizontal overflow at 390px. |
| Source and receipt | Pending when absent, actual record when present. | Invalid schema cannot display a receipt; dirty source state and tree digest are shown; downloaded JSON exactly matches the source file. |

Above-the-fold copy review: the heading, subtitle, brand and view labels match the selected concept. `fixture`, reload, dirty-tree/digest metadata and loaded result labels are intentional additions required for accurate provenance. There are no invented users, returns, transactions, connected wallets or public-deployment claims.

The loaded data is denser than the pending concept because it exposes independent bounds and cost accounting; the component system and information order are retained. Comparison and Guarantees are functional extensions in the same design system. These are the remaining intentional differences, not unfinished placeholder content.

## Evidence location

The machine-readable summary is `evidence/ui-verification.json` at the repository root. Browser screenshots and the local QA runner are internal scratch artifacts outside the source deliverable, as requested. They are not runtime dependencies. The UI consumes only `web/public/evidence.json`.
