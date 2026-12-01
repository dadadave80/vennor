"""Generate or verify the frozen causal replay. Run at the repository root."""

import argparse
from collections import defaultdict
from copy import deepcopy
from datetime import datetime, timedelta
from decimal import Decimal, localcontext
from fractions import Fraction
from hashlib import sha256
from pathlib import Path
import subprocess
from statistics import median
from tempfile import NamedTemporaryFile

from model.controls import build_controls
from model.dataset import canonical, strict_json_loads
from model.replay import build_replay

ROOT = Path(__file__).resolve().parent.parent
RESULTS = "research/results/"
CONFIG = "research/study-config.json"


def references(obj):
    if isinstance(obj, dict):
        if set(obj) == {"pathOrUri", "sha256"}:
            yield obj
        else:
            for value in obj.values():
                yield from references(value)
    elif isinstance(obj, list):
        for value in obj:
            yield from references(value)


def verify_refs(obj, pending):
    for ref in references(obj):
        path = ref["pathOrUri"]
        file = (ROOT / path).resolve()
        if ROOT not in file.parents:
            raise ValueError(f"Artifact outside repository: {path}")
        data = pending[path] if path in pending else file.read_bytes()
        if sha256(data).hexdigest() != ref["sha256"]:
            raise ValueError(f"Artifact hash mismatch: {path}")


def frac(r):
    return Fraction(int(r["numerator"]), int(r["denominator"]))


def show(r, unit=1):
    if r is None:
        return "unavailable"
    f = frac(r) if isinstance(r, dict) else Fraction(r)
    with localcontext() as ctx:
        ctx.prec = 90
        return f"{Decimal(f.numerator) / Decimal(f.denominator * unit):,.6f}".rstrip("0").rstrip(".") or "0"


def metrics(study, artifacts):
    coverage = artifacts[study["summary"]["pathOrUri"]]
    # The study summary owns the population. Economic totals use one independent alternative per execution.
    populations = coverage.get("coverage", coverage)["byInput"]
    all_legs = [c for e in study["evaluations"] for c in e["comparisons"]]
    legs = [c for c in all_legs if c["baseline"] != "cross-disabled-batch"]
    gains = [frac(c["netGainQuote"]) for c in legs if c["netGainQuote"] is not None]
    expected = sum(len(e["requestIds"]) for e in study["evaluations"] if e["selectedMode"] != "not-executed")
    paired = [
        c["netGainQuote"]
        for e in study["evaluations"]
        if e["selectedMode"] == "paired"
        for c in e["comparisons"]
        if c["baseline"] != "cross-disabled-batch"
    ]
    pair_count = sum(e["selectedMode"] == "paired" for e in study["evaluations"])
    paired_gain = (
        sum(map(frac, paired), Fraction())
        if pair_count and len(paired) == 2 * pair_count and all(paired)
        else None
    )
    return (
        populations,
        legs,
        dict(
            pairedIndependentGainQuoteAtoms=(
                {"numerator": str(paired_gain.numerator), "denominator": str(paired_gain.denominator)}
                if paired_gain is not None
                else None
            ),
            pairs=pair_count,
            independentLegs=expected,
            missing=expected - len(gains),
            independentGainQuoteAtoms=(
                dict(numerator=str(sum(gains).numerator), denominator=str(sum(gains).denominator))
                if gains and len(gains) == expected
                else None
            ),
            losingLegs=sum(x < 0 for x in gains),
        ),
    )


def economic_report(study, artifacts, scenarios, controls, diagnostic=False):
    populations, legs, _ = metrics(study, artifacts)
    lines = [
        "# Vennor causal replay",
        "",
        "One synthetic hour tests whether compatible requests can pay for crossing. The replay uses a frozen request tape. Independent operators supplied zero decisions. The model covers execution at a fixed mark of 2,000 USDC/WETH. It does not estimate strategy returns, organic matching frequency or realized savings.",
        "",
        "## Population and coverage",
        "",
        "| Source | Decisions | Eligible roots | Matched roots | Count coverage (%) | Notional coverage (%) |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    if diagnostic:
        lines[0] += " — fixed-price diagnostic"
        lines[2] = (
            "After the original hour produced no match, the two opposed synthetic requests were given "
            "singleton price bands at the same mark. All other requests, costs and times were held fixed. "
            "Treat the result as a controlled diagnostic, separately from the frozen holdout."
        )
    for label, row in populations.items():
        lines.append(
            f"| {label} | {row['decisions']} | {row['eligibleRoots']} | {row['matchedRoots']} | {show(100 * frac(row['countCoverage']) if row['countCoverage'] else None)} | {show(100 * frac(row['notionalCoverage']) if row['notionalCoverage'] else None)} |"
        )
    s = populations["synthetic"]
    lines += [
        "",
        f"Proposal versions total {s['observedRequestVersions']}. The tape includes {s['revisions']} authorization revision, {s['holds']} hold and {s['insufficientData']} decision with insufficient data. Cancelled eligible roots remain in both denominators. Each root uses its first eligible mark. Both sides contribute to gross flow.",
        "",
        "| Flow | WETH | USDC | Gross value in USDC |",
        "|---|---:|---:|---:|",
    ]
    for label, amounts, value in [
        ("Requested", "requestedTokenAtoms", "requestedQuoteAtoms"),
        ("Matched", "matchedTokenAtoms", "matchedQuoteAtoms"),
        ("Executed externally", "externallyExecutedTokenAtoms", "externallyExecutedQuoteAtoms"),
    ]:
        a, b = map(int, s[amounts]) if s[amounts] is not None else (None, None)
        lines.append(f"| {label} | {show(a, 10**18)} | {show(b, 10**6)} | {show(s[value], 10**6)} |")
    lines += [
        "",
        "## Per-vault execution economics",
        "",
        "A positive gain means the selected route left more marked entitlement after operator-borne costs than the named alternative. Network and delay assumptions are in quote-token atoms. The independent comparator can retain current routing advantages. The controlled batch isolates crossing at the same time. Each comparison has its own opening-state and route evidence.",
        "",
        "| Request | Mode | Alternative | Wait (ms) | Gain (USDC) | Unknown components |",
        "|---|---|---|---:|---:|---|",
    ]
    for e in study["evaluations"]:
        if e["selectedMode"] != "not-executed":
            missing = set(e["requestIds"]) - {
                c["requestId"] for c in e["comparisons"] if c["baseline"] != "cross-disabled-batch"
            }
            for rid in sorted(missing):
                lines.append(
                    f"| {rid} | {e['selectedMode']} | independent | unavailable | unavailable | No feasible comparator |"
                )
        for c in e["comparisons"]:
            lines.append(
                f"| {c['requestId']} | {e['selectedMode']} | {c['baseline']} | {c['elapsedWaitMs']} | {show(c['netGainQuote'], 10**6)} | {', '.join(c['missingComponents']) or '—'} |"
            )
    lines += [
        "",
        "### Independent gain distribution",
        "",
        "| Vault | Priced / compared | Minimum USDC | Median USDC | Maximum USDC |",
        "|---|---:|---:|---:|---:|",
    ]
    by_vault = defaultdict(list)
    for c in legs:
        by_vault[c["vault"]].append(c["netGainQuote"])
    for vault, values in by_vault.items():
        priced = sorted(frac(v) for v in values if v is not None)
        stats = (min(priced), median(priced), max(priced)) if priced else (None,) * 3
        lines.append(
            f"| {vault} | {len(priced)} / {len(values)} | " + " | ".join(show(n, 10**6) for n in stats) + " |"
        )
    lines += [
        "",
        "## Queue outcomes and timing",
        "",
        f"Unmatched eligible roots numbered {s['eligibleRoots'] - s['matchedRoots'] if s['matchedRoots'] is not None else 'unavailable'} of {s['eligibleRoots']}. At the window boundary {s['stillOpenRoots']} remained open. Recorded lifecycle counts include revisions.",
        "",
        "| Event | Count |",
        "|---|---:|",
    ]
    lines += [f"| {name} | {v} |" for name, v in s["lifecycleCounts"].items()]
    lines.append(
        f"\n{s['structurallyCompatiblePairs']} distinct request pairs met the structural compatibility rules. {s['economicallyAcceptedPairs']} passed both vaults’ economic checks."
    )
    lines += ["", "| Recorded reason | Occurrences |", "|---|---:|"] + [
        f"| {name} | {v} |" for name, v in s["reasonCounts"].items()
    ]
    events = artifacts[study["lifecycleDataset"]["pathOrUri"]]
    raw = artifacts[study["allRequestsDataset"]["pathOrUri"]]
    ready = {
        d["requestId"]: datetime.fromisoformat(d["readyAt"].replace("Z", "+00:00"))
        for d in raw
        if d.get("readyAt")
    }
    by_request = defaultdict(list)
    for event in events:
        by_request[event["requestId"]].append(event)
    eligible_roots = {
        d["rootRequestId"]
        for d in raw
        if d.get("intent") and any(ev["kind"] == "eligible" for ev in by_request[d["requestId"]])
    }
    expired = {
        d["rootRequestId"]
        for d in raw
        if d.get("intent") and any(ev["kind"] == "expired" for ev in by_request[d["requestId"]])
    }
    lines += [
        "",
        f"Expired eligible roots numbered {len(expired & eligible_roots)} of {len(eligible_roots)}. "
        f"The open roots at cutoff were {', '.join(s['censoredRootIds']) or 'none'}.",
        "",
        "| Unexecuted request version | Last event | Reason |",
        "|---|---|---|",
    ]
    for e in study["evaluations"]:
        if e["selectedMode"] == "not-executed":
            rid = e["requestIds"][0]
            ev = by_request[rid][-1] if by_request[rid] else {}
            why = "open at cutoff" if rid in s["censoredRootIds"] else ev.get("reasonCode") or "unavailable"
            lines.append(f"| {rid} | {ev.get('kind', 'unavailable')} | {why} |")
    lines += ["", "| From request readiness | Timed legs | Median ms | P95 ms |", "|---|---:|---:|---:|"]
    for label, kinds in [
        ("Selected", {"single-selected", "pair-selected"}),
        ("Submitted", {"submitted"}),
        ("Included / settled", {"settled"}),
        ("Pair selected", {"pair-selected"}),
    ]:
        times = []
        for event in events:
            if event["kind"] in kinds and event["requestId"] in ready:
                delta = datetime.fromisoformat(event["at"].replace("Z", "+00:00")) - ready[event["requestId"]]
                times.append(delta // timedelta(milliseconds=1))
        times.sort()
        lines.append(
            f"| {label} | {len(times)} | {show(median(times)) if times else 'unavailable'} | {times[(95 * len(times) + 99) // 100 - 1] if times else 'unavailable'} |"
        )
    lines += [
        "",
        "The synthetic clock places submission and inclusion at selection. These delays measure queue waiting only. Percentiles use nearest rank for P95.",
    ]
    lines += [
        "",
        "## Assumption sensitivity",
        "",
        "| Run | Pairs | Priced / compared independent legs | Paired legs gain (USDC) | All executed legs gain (USDC) | Losing priced legs |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name, r in scenarios.items():
        lines.append(
            f"| {name} | {r['pairs']} | {r['independentLegs'] - r['missing']} / {r['independentLegs']} | {show(r['pairedIndependentGainQuoteAtoms'], 10**6)} | {show(r['independentGainQuoteAtoms'], 10**6)} | {r['losingLegs']} |"
        )
    lines += [
        "",
        "Each network assumption is charged per participating vault. The sponsored case assigns it to the sponsor. The 1-second wait, 5-basis-point spread and 6-USDC paired network charge each change only the indicated parameter.",
        "",
        "A finite wait limits the time available to find an opposite request. Pairing also requires compatible price bands, sufficient solver funding and enough spread avoided on each leg to cover its allocated overhead. A null gain has missing or incomparable inputs. It contributes no numeric claim.",
        "",
        "## Separate controls",
        "",
        "The preserved local Foundry run used synthetic residual quotes. Call gas excludes intrinsic and calldata costs. Its exact rows and the seven separately reproduced Python toy CPMM scenarios are recorded in controls.json.",
        "",
        "| Controlled group | External base avoided (WETH) | Charged cost avoided (USDC) | Additional call gas |",
        "|---|---:|---:|---:|",
    ]
    for r in controls["historical"]["comparisons"]:
        lines.append(
            f"| {r['group']} | {show(int(r['inventoryAvoidedBaseAtoms']), 10**18)} | {show(int(r['chargedCostDeltaQuoteAtoms']), 10**6)} | {r['extraCallGas']} |"
        )
    lines += [
        "",
        "| Separate toy CPMM scenario | Independent order | Total gain (USDC) | Worst leg (USDC) |",
        "|---|---|---:|---:|",
    ]
    for control in controls["synthetic"]["scenarios"]:
        for r in control["runs"]:
            order = " → ".join(map(str, r["order"]))
            lines.append(
                f"| {control['name']} | {order} | {show(r['totalGainQuoteAtoms'], 10**6)} | {show(min(map(frac, r['gainsQuoteAtoms'])), 10**6)} |"
            )
    lines += [
        "",
        "The asymmetric solver-charge control illustrates why the per-vault test matters. In its first order the two vaults together gain USDC while one vault loses USDC. The per-vault constraint rejects that allocation.",
        "",
        "Native liquidity is represented by constant-product reserves. Actual concentrated-range fee accrual, block inclusion, private routing advantages and production transaction costs require independent observations. The initial world assumes active seeded vaults. Seeded deployment identities and mandate terms were borrowed for the synthetic clock. The simulation excludes real activation history. No historical or operator gain is estimated.",
        "",
        "Reproduce from the repository root with `python3 -m model.study --check`. Exact rational amounts, root counts, lifecycles and source digests accompany this report.",
        "",
    ]
    root = "../" if diagnostic else ""
    lines.append(
        f"[Study envelope](study.json) · [Event timeline](lifecycle.json) · [Source and output hashes]({root}digests.json) · [Preserved controls]({root}controls.json)\n"
    )
    return "\n".join(lines)


def generate():
    # Freeze revision 4a7f4a6 pins the config, which transitively pins every raw source.
    verify_refs(
        {"pathOrUri": CONFIG, "sha256": "b1d426046c6955647cc5937c9d202d35d6a386ada18b815c588fa80caff18c49"},
        {},
    )
    cfg = strict_json_loads((ROOT / CONFIG).read_text())
    verify_refs(cfg["sourceManifest"], {})
    sources = strict_json_loads((ROOT / cfg["sourceManifest"]["pathOrUri"]).read_text())
    verify_refs(sources, {})
    records = strict_json_loads((ROOT / sources["raw"]["pathOrUri"]).read_text())
    verify_refs(records, {})
    controls = build_controls()
    output = {RESULTS + "controls.json": controls}
    reports = {}
    diagnostic_rule = "research/data/pinned-price-rule.json"
    rule_bytes = (ROOT / diagnostic_rule).read_bytes()
    rule = strict_json_loads(rule_bytes)
    diagnostic_source = {"pathOrUri": diagnostic_rule, "sha256": sha256(rule_bytes).hexdigest()}
    validation = []
    for diagnostic in (False, True):
        tape, settings = deepcopy(records), deepcopy(cfg)
        prefix = RESULTS + ("pinned-price/" if diagnostic else "")
        if diagnostic:
            settings["studyId"] += "-fixed-price-diagnostic"
            settings["holdout"] = {"selection": rule["classification"]}
            settings["diagnosticRule"] = diagnostic_source
            for row in tape:
                if row.get("requestId") in rule["requestIds"] and row.get("intent"):
                    for field in ("minPriceWad", "maxPriceWad"):
                        row["intent"][field] = rule[field]
                        row["fieldProvenance"]["intent." + field] = {
                            "basis": "synthetic",
                            "artifact": diagnostic_source,
                            "availableAt": row["availableAt"],
                        }
        study, artifacts = build_replay(tape, settings, output_prefix=prefix)
        _, _, base = metrics(study, artifacts)
        sensitivity = {"fixed-price" if diagnostic else "frozen": base}
        for label, changes in cfg["sensitivity"].items():
            cfg_variant = deepcopy(settings)
            for k, v in changes.items():
                if k == "pairedNetwork":
                    cfg_variant["model"]["costs"]["paired"]["network"] = v
                else:
                    cfg_variant["model"][k] = v
            variant, blobs = build_replay(tape, cfg_variant, output_prefix=prefix)
            sensitivity[label] = metrics(variant, blobs)[2]
            validation.append(
                {"study": variant, "lifecycle": blobs[variant["lifecycleDataset"]["pathOrUri"]]}
            )
        validation.append({"study": study, "lifecycle": artifacts[study["lifecycleDataset"]["pathOrUri"]]})
        output.update({**artifacts, prefix + "study.json": study, prefix + "sensitivity.json": sensitivity})
        reports[prefix + "report.md"] = economic_report(
            study, artifacts, sensitivity, controls, diagnostic
        ).encode()
    subprocess.run(
        ["bun", str(ROOT / "research/verify-study.ts")], input=canonical(validation), text=True, check=True
    )
    if any(not k.startswith(RESULTS) or ".." in Path(k).parts for k in output):
        raise ValueError("Invalid study output path")
    encoded = {k: canonical(v).encode() for k, v in output.items()}
    for obj in output.values():
        verify_refs(obj, encoded)
    encoded.update(reports)
    encoded[RESULTS + "report.md"] += (
        "\n[Fixed-price diagnostic and sensitivity results](pinned-price/report.md)\n"
    ).encode()
    sources_used = [
        "model/" + n
        for n in (
            "study.py",
            "dataset.py",
            "replay.py",
            "controls.py",
            "comparison.py",
            "reference.py",
            "economics.py",
            "benchmarks.py",
            "validate_records.ts",
            "intent-digests.ts",
        )
    ]
    sources_used += [
        CONFIG,
        diagnostic_rule,
        "research/verify-study.ts",
        "sdk/src/records.ts",
        "sdk/src/hookPermissions.ts",
        "sdk/src/intent.ts",
        "sdk/src/validation.ts",
        "sdk/src/abi.ts",
        "bun.lock",
    ]

    def binding(path, data):
        return {"pathOrUri": path, "sha256": sha256(data).hexdigest()}

    bindings = {
        "configurationFreezeRevision": "4a7f4a639a1725594a473f74bc7bbc8c0f7ef14f",
        "sourceManifest": cfg["sourceManifest"],
        "sources": [binding(p, (ROOT / p).read_bytes()) for p in sources_used],
        "outputs": [binding(p, b) for p, b in sorted(encoded.items())],
    }
    encoded[RESULTS + "digests.json"] = canonical(bindings).encode()
    return encoded


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify committed output byte for byte")
    args = parser.parse_args()
    files = generate()
    for k, data in files.items():
        p = ROOT / k
        if args.check:
            if not p.exists() or p.read_bytes() != data:
                raise SystemExit(f"Stale or missing output: {k}")
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=p.parent, delete=False) as temp:
                temp.write(data)
            Path(temp.name).replace(p)
    unexpected = {str(p.relative_to(ROOT)) for p in (ROOT / RESULTS).rglob("*") if p.is_file()} - files.keys()
    if unexpected:
        raise SystemExit(f"Unexpected study outputs: {sorted(unexpected)}")
    print(f"{'Verified' if args.check else 'Generated'} {len(files)} reproducible artifacts")


if __name__ == "__main__":
    main()
