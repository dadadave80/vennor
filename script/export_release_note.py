#!/usr/bin/env python3
"""Write the Markdown release note from the same verified run as the offline report."""

import argparse
import hashlib
import os
from pathlib import Path

if __package__:
    from .export_review import FLOW, ROOT, amount, comparison_reasons, load_manifest, quote_notional, write_atomic
else:
    from export_review import FLOW, ROOT, amount, comparison_reasons, load_manifest, quote_notional, write_atomic


def release_note(data, raw, manifest, output):
    label = "Historical schema 1" if data["schemaVersion"] == 1 else "Verified run " + data["runId"]
    assets = data["assets"]
    unit0, unit1 = (f"{a['symbol']} ({a['decimals']} decimals)" for a in assets)
    lines = [
        "# Vennor execution report",
        "",
        label,
        "",
        f"Generated {data['generatedAt']}.",
        f"Source revision `{data['sourceRevision']}` and tree SHA-256 `{data['sourceTreeDigest']}`.",
        f"Manifest SHA-256 `{hashlib.sha256(raw.encode()).hexdigest()}`.",
        "",
        f"Asset order is {unit0}, then {unit1}. The reference is token1 atoms per token0 atom scaled by 10¹⁸.",
        "",
        "## Measured local scenarios",
        "",
        "| Case | Vault | Matched token0 | External base equivalent | Vault charged cost (token1) | EVM call gas |",
        "|---|---|---:|---:|---:|---:|",
    ]
    for s in data["scenarios"]:
        for j, v in enumerate(s["vaults"]):
            m = amount(s["matched0"], assets[0]["decimals"]) if not j else "—"
            x = amount(s["externalBaseEquivalent0"], assets[0]["decimals"]) if not j else "—"
            lines.append(
                f"| {s['label']} | {v['name']} | {m} | {x} | {amount(v['chargedCostQuote'], assets[1]['decimals'])} | {int(s['gasUsed']):,} |"
                if not j
                else f"| {s['label']} | {v['name']} | — | — | {amount(v['chargedCostQuote'], assets[1]['decimals'])} | — |"
            )
    lines += ["", "## Controlled comparisons", ""]
    for enabled in (s for s in data["scenarios"] if s["crossingEnabled"]):
        disabled = next(
            (
                s
                for s in data["scenarios"]
                if not s["crossingEnabled"] and s.get("comparisonGroup") == enabled.get("comparisonGroup")
            ),
            None,
        )
        if not disabled or comparison_reasons(enabled, disabled):
            lines.append(f"- {enabled['label']} has no comparable crossing-disabled measurement.")
            continue
        saved = quote_notional(disabled) - quote_notional(enabled)
        delta = int(enabled["gasUsed"]) - int(disabled["gasUsed"])
        lines.append(
            f"- {enabled['label']} reduced external reference notional by {amount(saved, assets[1]['decimals'])} {assets[1]['symbol']}. The call gas difference was {delta:+,}."
        )
    flow = next((s for s in data["scenarios"] if s["id"] == FLOW), None)
    if flow:
        sell = 0 if flow["sellToken0A"] else 1
        lines.append(
            f"- {flow['label']}: the resting order sold {amount(flow['flowSellA'], assets[sell]['decimals'])} {assets[sell]['symbol']} "
            f"to public swaps for {amount(flow['flowBuyA'], assets[1 - sell]['decimals'])} {assets[1 - sell]['symbol']}; "
            f"the solver settled the remaining {amount(flow['residualSellA'], assets[sell]['decimals'])} {assets[sell]['symbol']}."
        )
    lines += [
        "",
        "## Verification",
        "",
        f"{data['summary']['solidityTestsPassed']} Solidity tests and {data['summary']['pythonTestsPassed']} Python tests passed.",
        "",
        "| Gate | Recorded result |",
        "|---|---|",
    ]
    lines += [f"| {g['id']} · {g['label']} | {g['status']} |" for g in data["gates"]]
    if data.get("invariants"):
        campaign = data["invariants"]
        lines += [
            "",
            "## Stateful invariant campaign",
            "",
            f"{campaign['runs']} runs at depth {campaign['depth']} produced {campaign['calls']} calls and {campaign['reverts']} unexpected reverts.",
            "",
            "| Action | Attempts | Completed |",
            "|---|---:|---:|",
        ]
        lines.extend(
            f"| {name} | {v['attempts']} | {v['successes']} |" for name, v in campaign["actions"].items()
        )
    lines += [
        "",
        "## Measurement limits",
        "",
        *["- " + s for s in data["limitations"]],
        "",
        f"[Download the run manifest]({os.path.relpath(manifest.resolve(), output.resolve().parent)})",
        "",
    ]
    return "\n".join(lines)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--manifest", type=Path, default=ROOT / "evidence/run.json")
    p.add_argument("--output", type=Path, default=ROOT / "out/reports/Vennor_Execution_Report.md")
    args = p.parse_args()
    raw, data = load_manifest(args.manifest)
    write_atomic(args.output, release_note(data, raw, args.manifest, args.output).encode())
    print(args.output)


if __name__ == "__main__":
    main()
