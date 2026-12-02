#!/usr/bin/env python3
"""Export the verified manifest as a portable, offline HTML review report.

Only the Python standard library is used. Numbers are rendered with integer
arithmetic; monetary values never pass through a floating-point conversion.
The original manifest is embedded verbatim as a JSON string for download.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import tempfile
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP, localcontext
from pathlib import Path, PurePosixPath
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
ARCHIVED_EVIDENCE_REVISION = "3624341424e6be21f282b48049d54088f8617171"
LEGACY_MANIFEST_SHA256 = "54cd3130af3c5a722064e9701632a6fd2fa62faf1cae421cfcf6fe47b1b6ad76"
WAD = 10**18
FLOW = "flow-then-settle"
SINGLE = {"standalone", FLOW}


def esc(value: object) -> str:
    return html.escape(str(value), quote=True)


def integer(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError(f"{label} must be an unsigned integer or decimal integer string")
    if not re.fullmatch(r"0|[1-9][0-9]*", str(value)):
        raise ValueError(f"{label} is not an unsigned decimal integer")
    return int(value)


def amount(value: int | str, decimals: int, signed: bool = False) -> str:
    number = int(value)
    prefix = "−" if number < 0 else "+" if signed and number > 0 else ""
    whole, fraction = divmod(abs(number), 10**decimals)
    tail = f"{fraction:0{decimals}d}".rstrip("0") if decimals else ""
    return prefix + f"{whole:,}" + ("." + tail if tail else "")


def percent(numerator: int, denominator: int) -> str:
    if denominator == 0:
        return "undefined"
    with localcontext() as context:
        context.prec = 120
        value = (Decimal(numerator) * 100 / Decimal(denominator)).quantize(
            Decimal("0.1"), rounding=ROUND_HALF_UP
        )
    return f"{value}%"


def validate(data: dict) -> None:
    if not isinstance(data, dict) or type(data.get("schemaVersion")) is not int or data["schemaVersion"] not in (1, 2):
        raise ValueError("A supported verification manifest is required")
    if data.get("project") != "Vennor":
        raise ValueError("A Vennor run manifest is required")
    assets = data.get("assets", [])
    if len(assets) != 2:
        raise ValueError("The report requires the two recorded assets")
    for asset in assets:
        if not isinstance(asset.get("symbol"), str):
            raise ValueError("Each asset must have a symbol")
        if not 0 <= integer(asset.get("decimals"), "asset.decimals") <= 36:
            raise ValueError("Unsupported asset decimal precision")
    tests = data.get("testResults")
    if not isinstance(tests, dict) or not tests:
        raise ValueError("Executed test results are required")
    successes = sum(item.get("status") == "Success" for item in tests.values())
    if integer(data["summary"]["solidityTestsPassed"], "summary.solidityTestsPassed") != successes:
        raise ValueError("Solidity summary does not match the recorded test outcomes")
    for key in ("pythonTestsPassed", "fuzzRuns", "crossFixtures"):
        integer(data["summary"][key], "summary." + key)
    execution = data.get("execution", {})
    for key in ("fork", "publicDeployment", "independentAudit"):
        if not isinstance(execution.get(key), bool):
            raise ValueError(f"The execution boundary {key} must be explicitly recorded")
    integer(execution.get("exitStatus"), "execution.exitStatus")
    if not re.fullmatch(r"[a-fA-F0-9]{64}", data.get("sourceTreeDigest", "")):
        raise ValueError("The tested source-tree SHA-256 digest is required")
    scenarios = data.get("scenarios", [])
    if not scenarios or len({s["id"] for s in scenarios}) != len(scenarios):
        raise ValueError("Nonempty, uniquely identified execution scenarios are required")
    if data["schemaVersion"] == 2:
        required={"crossed","crossing-disabled","same-direction-enabled","same-direction-disabled","standalone"}
        if not data.get("runId") or {s["id"] for s in scenarios} - {FLOW} != required:
            raise ValueError("Incomplete version 2 scenario set")
        for s in scenarios:
            if s.get("runId") != data["runId"] or s.get("executionMode") != ("single" if s["id"] in SINGLE else "paired"):
                raise ValueError("Scenario identity mismatch")
        flow = next((s for s in scenarios if s["id"] == FLOW), None)
        if flow is not None:
            for key in ("flowSellA", "flowBuyA", "flowLossAQuote"):
                integer(flow.get(key), f"{FLOW}.{key}")
            standalone = next(s for s in scenarios if s["id"] == "standalone")
            if any(flow.get(k) != standalone.get(k) for k in ("openingStateDigest", "objectiveDigests", "priceWad")):
                raise ValueError("Flow scenario does not share the standalone opening state and Intent")
    for scenario in scenarios:
        if not isinstance(scenario.get("success"), bool) or not isinstance(scenario.get("crossingEnabled"), bool):
            raise ValueError("Scenario execution and crossing flags must be booleans")
        for key in ("priceWad", "matched0", "matched1", "externalSold0", "externalSold1", "externalBaseEquivalent0", "gasUsed"):
            integer(scenario.get(key), f"{scenario['id']}.{key}")
        price = int(scenario["priceWad"])
        if price == 0:
            raise ValueError("A positive reference price is required")
        external = int(scenario["externalSold0"]) + int(scenario["externalSold1"]) * WAD // price
        if external != int(scenario["externalBaseEquivalent0"]):
            raise ValueError("Derived external base-equivalent amount is inconsistent")
        if len(scenario.get("vaults", [])) != (1 if scenario.get("executionMode")=="single" else 2):
            raise ValueError("Incorrect participating vault count")
        for index, vault in enumerate(scenario["vaults"]):
            for key in ("before0", "before1", "after0", "after1", "chargedCostQuote", "remainingBudgetQuote", "liquidity", "positionEpoch"):
                integer(vault.get(key), f"{scenario['id']}.{vault.get('name')}.{key}")
            for key in ("lower", "upper", "beforeLower", "beforeUpper"):
                if isinstance(vault.get(key), bool) or not isinstance(vault.get(key), int):
                    raise ValueError(f"Native position tick {key} must be recorded")
            for moment in ("before", "after"):
                for token in (0, 1):
                    flat = f"{moment}{'AB'[index]}{token}"
                    if flat in scenario and int(scenario[flat]) != int(vault[f"{moment}{token}"]):
                        raise ValueError("Flat and nested vault entitlements disagree")


def comparison_reasons(enabled: dict, disabled: dict) -> list[str]:
    reasons = []
    if not enabled["success"] or not disabled["success"]:
        reasons.append("both calls must have succeeded")
    for field in ("comparisonGroup", "priceWad", "grossRequestedBase0", "gasScope"):
        if not enabled.get(field) or enabled.get(field) != disabled.get(field):
            reasons.append(f"{field} differs or is missing")
    if enabled.get("runId") or disabled.get("runId"):
        for key in ("runId", "openingStateDigest", "objectiveDigests"):
            if not enabled.get(key) or enabled.get(key)!=disabled.get(key):
                reasons.append(f"{key} differs or is missing")
    fields = ("name", "before0", "before1", "lower", "upper", "beforeLower", "beforeUpper")
    for a, b in zip(enabled["vaults"], disabled["vaults"]):
        if any(a.get(field) != b.get(field) for field in fields):
            reasons.append(f"{a['name']} opening assets or range objectives differ")
    return reasons


def quote_notional(scenario: dict) -> int:
    return int(scenario["externalSold0"]) * int(scenario["priceWad"]) // WAD + int(scenario["externalSold1"])


class Report:
    def __init__(self, data: dict, raw: str, output: Path, manifest:Path|None=None):
        self.data = data
        self.raw = raw
        self.output = output
        self.manifest = manifest or ROOT/"evidence/run.json"
        self.assets = data["assets"]
        self.tests = data["testResults"]
        self.receipt_hash = hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def token(self, value: int | str, index: int, signed: bool = False) -> str:
        return amount(value, self.assets[index]["decimals"], signed)

    def path_link(self, source: str, label: str | None = None) -> str:
        path = PurePosixPath(source)
        # Manifest text must never turn a local source reference into executable
        # JavaScript, an external URL, or a path traversing out of the source tree.
        if path.is_absolute() or ".." in path.parts or ":" in source or "\\" in source:
            return esc(label if label is not None else source)
        file = ROOT / path
        if self.receipt_hash == LEGACY_MANIFEST_SHA256 and source.startswith("evidence/") and not file.is_file():
            href = f"https://github.com/dadadave80/vennor/blob/{ARCHIVED_EVIDENCE_REVISION}/{quote(source)}"
        else:
            href = quote(os.path.relpath(file, self.output.parent).replace(os.sep, "/"), safe="/.")
        return f'<a href="{esc(href)}">{esc(label if label is not None else source)}</a>'

    def local_link(self, file:Path, label:str)->str:
        path=os.path.relpath(file,self.output.parent).replace(os.sep,"/")
        return f'<a href="{esc(quote(path,safe="/."))}">{esc(label)}</a>'

    def test_link(self, name: str) -> str:
        record = self.tests.get(name)
        if not record:
            return f'<code>{esc(name)}</code>'
        source = record["suite"].rsplit(":", 1)[0]
        return self.path_link(source, name)

    def compare(self, enabled: dict, disabled: dict, number: int) -> str:
        reasons = comparison_reasons(enabled, disabled)
        is_match = int(enabled["matched0"]) > 0 or int(enabled["matched1"]) > 0
        title = ("Opposing inventory" if is_match else "Same-direction control"
                 if "same-direction" in enabled.get("comparisonGroup", "") else "No-match control")
        if reasons:
            return f'<article class="panel comparison"><h3>{esc(title)}</h3><p class="warning">Comparison withheld: {esc("; ".join(reasons))}.</p></article>'
        a, b = quote_notional(enabled), quote_notional(disabled)
        reduction = percent(b - a, b)
        gas_delta = int(enabled["gasUsed"]) - int(disabled["gasUsed"])
        reduction_label = ("less external reference notional" if a < b else
                           "change in external reference notional" if a == b else
                           "more external reference notional")
        result_class = "neutral" if a == b else "worse" if a > b else ""
        delta_text = amount(abs(gas_delta), 0) + (" more" if gas_delta > 0 else " fewer" if gas_delta < 0 else " additional")
        if gas_delta == 0:
            delta_text = "No additional"
        rows = []
        metrics = [
            ("External reference notional", a, b, 1),
            ("External base equivalent", int(enabled["externalBaseEquivalent0"]), int(disabled["externalBaseEquivalent0"]), 0),
        ]
        metrics.extend((f"{va['name']} charged cost", int(va["chargedCostQuote"]), int(vb["chargedCostQuote"]), 1)
                       for va, vb in zip(enabled["vaults"], disabled["vaults"]))
        for label, left, right, asset in metrics:
            unit = self.assets[asset]["symbol"]
            rows.append(f'<tr><th scope="row">{esc(label)}<span class="unit">{esc(unit)}</span></th>'
                        f'<td>{esc(self.token(left, asset))}</td><td>{esc(self.token(right, asset))}</td>'
                        f'<td>{esc(self.token(left-right, asset, True))}</td></tr>')
        rows.append(f'<tr><th scope="row">Measured call gas<span class="unit">gas units</span></th>'
                    f'<td>{int(enabled["gasUsed"]):,}</td><td>{int(disabled["gasUsed"]):,}</td>'
                    f'<td>{esc(amount(gas_delta, 0, True))}</td></tr>')
        bars = []
        maximum = max(a, b, 1)
        for label, value, style in (("Enabled", a, "enabled"), ("Disabled", b, "disabled")):
            width = value * 10_000 // maximum
            bars.append(f'<div class="bar-row"><span>{label}</span><div class="bar-track" aria-hidden="true">'
                        f'<span class="bar {style}" style="width:{width//100}.{width%100:02d}%"></span></div>'
                        f'<strong>{esc(self.token(value, 1))}</strong></div>')
        return f'''<article class="panel comparison" data-comparison="{number}">
          <div class="section-kicker">Comparison {number:02d}</div><h3>{esc(title)}</h3>
          <div class="comparison-result {result_class}"><strong>{esc(reduction if a <= b else percent(a-b, b))}</strong><span>{reduction_label}</span></div>
          <figure><figcaption>External reference notional · {esc(self.assets[1]['symbol'])}</figcaption>{''.join(bars)}</figure>
          <p class="gas-note">{esc(delta_text)} measured call gas units with matching enabled.</p>
          <div class="table-scroll" tabindex="0" aria-label="{esc(title)} comparison table">
            <table><thead><tr><th scope="col">Metric</th><th scope="col">Enabled</th><th scope="col">Disabled</th><th scope="col">Difference</th></tr></thead><tbody>{''.join(rows)}</tbody></table>
          </div>
          <p class="table-note">Difference = enabled − disabled. Group <code>{esc(enabled['comparisonGroup'])}</code>. Matching is the changed feature within the same batch structure.</p>
        </article>'''

    def flow_panel(self, flow: dict, standalone: dict, number: int) -> str:
        """The flow scenario against standalone: same opening state and Intent, part of the leg sold to public swaps first."""
        sell = 0 if flow["sellToken0A"] else 1
        metrics = [
            ("Sold to public swaps by the resting order", int(flow["flowSellA"]), 0, sell),
            ("Bought from public swaps", int(flow["flowBuyA"]), 0, 1 - sell),
            ("Residual sent to the solver", int(flow["residualSellA"]), int(standalone["residualSellA"]), sell),
            ("External reference notional", quote_notional(flow), quote_notional(standalone), 1),
            ("Vault A charged cost", int(flow["vaults"][0]["chargedCostQuote"]), int(standalone["vaults"][0]["chargedCostQuote"]), 1),
            ("Flow loss at the flow's price", int(flow["flowLossAQuote"]), 0, 1),
        ]
        rows = [f'<tr><th scope="row">{esc(label)}<span class="unit">{esc(self.assets[asset]["symbol"])}</span></th>'
                f'<td>{esc(self.token(left, asset))}</td><td>{esc(self.token(right, asset))}</td>'
                f'<td>{esc(self.token(left - right, asset, True))}</td></tr>' for label, left, right, asset in metrics]
        gas = int(flow["gasUsed"]) - int(standalone["gasUsed"])
        rows.append(f'<tr><th scope="row">Measured settlement call gas<span class="unit">gas units</span></th>'
                    f'<td>{int(flow["gasUsed"]):,}</td><td>{int(standalone["gasUsed"]):,}</td>'
                    f'<td>{esc(amount(gas, 0, True))}</td></tr>')
        return f'''<article class="panel comparison" data-comparison="{number}">
          <div class="section-kicker">Comparison {number:02d}</div><h3>Flow, then settlement</h3>
          <p class="gas-note">The same signed Intent and opening state as independent execution. Its resting order filled public swaps first; the solver settled what was left.</p>
          <div class="table-scroll" tabindex="0" aria-label="Flow comparison table">
            <table><thead><tr><th scope="col">Metric</th><th scope="col">Flow</th><th scope="col">Standalone</th><th scope="col">Difference</th></tr></thead><tbody>{''.join(rows)}</tbody></table>
          </div>
          <p class="table-note">Difference = flow − standalone. Gas covers the settlement call only; the opening and the filling swap are not included.</p>
        </article>'''

    def vault(self, vault: dict) -> str:
        rows = []
        for index in (0, 1):
            rows.append(f'<tr><th scope="row">{esc(self.assets[index]["symbol"])}</th>'
                        f'<td data-label="Before">{esc(self.token(vault[f"before{index}"], index))}</td>'
                        f'<td data-label="After">{esc(self.token(vault[f"after{index}"], index))}</td></tr>')
        return f'''<section class="vault" data-vault="{esc(vault['name'])}">
          <h4>{esc(vault['name'])}</h4>
          <div class="table-scroll" tabindex="0" aria-label="{esc(vault['name'])} exact token entitlement">
            <table class="assets"><caption>Exact total entitlement: native position + accrued fees + idle assets</caption>
            <thead><tr><th scope="col">Asset</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>{''.join(rows)}</tbody></table>
          </div>
          <dl class="vault-facts"><div><dt>Charged cost</dt><dd>{esc(self.token(vault['chargedCostQuote'], 1))} <span>{esc(self.assets[1]['symbol'])}</span></dd></div>
          <div><dt>Remaining rebalance budget</dt><dd>{esc(self.token(vault['remainingBudgetQuote'], 1))} <span>{esc(self.assets[1]['symbol'])}</span></dd></div>
          <div><dt>Range ticks</dt><dd class="ticks">[{vault['beforeLower']:,}, {vault['beforeUpper']:,}]<br><span>→</span> [{vault['lower']:,}, {vault['upper']:,}]</dd></div>
          <div><dt>New native liquidity</dt><dd class="wrap">{int(vault['liquidity']):,}</dd></div>
          <div><dt>Position epoch after</dt><dd>{int(vault['positionEpoch']):,}</dd></div></dl>
        </section>'''

    def scenario(self, scenario: dict, index: int) -> str:
        scenario_key = f"case-{index}"
        status = "Succeeded" if scenario["success"] else "Rejected"
        benchmark_name = scenario.get("test") or "testBenchmark" + "".join(x.title() for x in scenario["id"].split("-")) + "()"
        source = self.test_link(benchmark_name) if benchmark_name in self.tests else "See recorded test results below."
        identities = []
        for field, label in (("batchId", "Batch"), ("poolManager", "PoolManager"), ("poolId", "Pool ID"),
                             ("hook", "Hook"), ("clearinghouse", "Clearinghouse"), ("vaultA", "Vault A"),
                             ("vaultB", "Vault B"), ("token0", "Token 0 fixture"), ("token1", "Token 1 fixture")):
            if field in scenario:
                identities.append(f'<div><dt>{label}</dt><dd><code>{esc(scenario[field])}</code></dd></div>')
        return f'''<article class="panel scenario" id="{scenario_key}" data-scenario="{scenario_key}">
          <div class="scenario-header"><div><div class="section-kicker">Recorded case {index:02d}</div><h3>{esc(scenario['label'])}</h3></div><span class="badge {'good' if scenario['success'] else 'bad'}">{status}</span></div>
          <dl class="scenario-metrics"><div><dt>Internal exchange</dt><dd>{esc(self.token(scenario['matched0'], 0))} <span>{esc(self.assets[0]['symbol'])}</span><br>{esc(self.token(scenario['matched1'], 1))} <span>{esc(self.assets[1]['symbol'])}</span></dd></div>
          <div><dt>External reference notional</dt><dd>{esc(self.token(quote_notional(scenario), 1))} <span>{esc(self.assets[1]['symbol'])}</span></dd></div>
          <div><dt>Call execution gas</dt><dd>{int(scenario['gasUsed']):,}<span> gas units</span></dd></div></dl>
          <div class="vault-grid">{''.join(self.vault(vault) for vault in scenario['vaults'])}</div>
          {self.measured_fills(scenario)}<div class="scenario-source"><p>Benchmark source: {source}</p><details><summary>Recorded local contract identities</summary><dl class="identity">{''.join(identities)}</dl></details></div>
        </article>'''

    def gates(self) -> str:
        rows = []
        for gate in self.data["gates"]:
            names = [name for name in self.tests if name in gate.get("test","")] if self.data["schemaVersion"]==2 else re.findall(r"[A-Za-z_]\w*\([^)]*\)", gate.get("test", ""))
            support = ''.join(f'<li>{self.test_link(name)}</li>' for name in names)
            support_label = f'{len(names)} supporting {"test" if len(names)==1 else "tests"}'
            if not names and gate.get("test"):
                support = f'<li>{esc(gate["test"])}</li>' if self.data["schemaVersion"]==2 else f'<li>{self.path_link(gate["test"])}</li>'
                support_label = "Supporting verification artifact"
            status = gate.get("status", "pending")
            rows.append(f'<tr data-gate="{esc(gate["id"])}"><th scope="row"><span class="gate-id">{esc(gate["id"])}</span>{esc(gate["label"])}</th>'
                        f'<td><span class="badge {"good" if status == "pass" else "neutral"}">{esc(status)}</span></td>'
                        f'<td><details><summary>{esc(support_label)}</summary><ul class="test-links">{support}</ul><p class="muted">{esc(gate.get("detail", ""))}</p></details></td></tr>')
        return ''.join(rows)

    def test_rows(self) -> str:
        rows = []
        for name, result in sorted(self.tests.items()):
            source = result["suite"].rsplit(":", 1)[0]
            rows.append(f'<tr data-test-name="{esc(name)}"><th scope="row">{esc(name)}</th>'
                        f'<td>{esc(result["status"])}</td><td>{self.path_link(source)}</td></tr>')
        return ''.join(rows)

    def measured_fills(self, scenario:dict)->str:
        if self.data["schemaVersion"]!=2:
            return ""
        rows=[]
        for n,v in enumerate(scenario["vaults"]):
            k="AB"[n]
            cells=[scenario[name+k] for name in ("sold","matchedSell","matchedBuy","residualSell","residualBuy")]
            cells.append(scenario["explicitFee"+k+"Quote"])
            rows.append(f'<tr><th>{esc(v["name"])} · {esc(self.assets[0 if scenario["sellToken0"+k] else 1]["symbol"])} input</th>'+''.join(f"<td>{integer(x,'fill amount'):,}</td>" for x in cells)+"</tr>")
        return '<div class="table-scroll"><table><caption>Token atoms by leg</caption><thead><tr><th>Vault</th><th>Sold</th><th>Matched input</th><th>Matched output</th><th>Residual input</th><th>Residual output</th><th>Token1 fee</th></tr></thead><tbody>'+''.join(rows)+'</tbody></table></div>'

    def render(self) -> str:
        data = self.data
        summary = data["summary"]
        execution = data["execution"]
        tool_dir = "scripts" if execution.get("command") == "bash scripts/verify.sh" else "script"
        groups = defaultdict(list)
        for scenario in data["scenarios"]:
            groups[scenario.get("comparisonGroup", "ungrouped")].append(scenario)
        comparisons = []
        for members in groups.values():
            enabled = [s for s in members if s["crossingEnabled"]]
            disabled = [s for s in members if not s["crossingEnabled"]]
            if len(enabled) == len(disabled) == 1:
                comparisons.append(self.compare(enabled[0], disabled[0], len(comparisons) + 1))
        by_id = {s["id"]: s for s in data["scenarios"]}
        if data["schemaVersion"] == 2 and FLOW in by_id and "standalone" in by_id:
            comparisons.append(self.flow_panel(by_id[FLOW], by_id["standalone"], len(comparisons) + 1))
        gate_counts = Counter(gate.get("status", "pending") for gate in data["gates"])
        generated = datetime.fromisoformat(data["generatedAt"]).strftime("%d %B %Y · %H:%M UTC")
        stats = [
            (summary["solidityTestsPassed"], "Solidity tests passed", "Executed Foundry results"),
            (summary["pythonTestsPassed"], "Python tests passed", "Independent reference model"),
            (len(data["scenarios"]), "Recorded scenarios", "Measured native v4 calls"),
            (summary["crossFixtures"], "Crossing fixtures", "Integer arithmetic evidence"),
            (summary["fuzzRuns"], "Runs per fuzz property", "Configured in this verification run"),
        ]
        stat_html = ''.join(f'<div class="stat"><strong>{int(value):,}</strong><span>{esc(label)}</span><small>{esc(detail)}</small></div>' for value, label, detail in stats)
        options = ''.join(f'<option value="case-{i}">{esc(s["label"])}</option>' for i, s in enumerate(data["scenarios"], 1))
        limitations = ''.join(f'<li>{esc(item)}</li>' for item in data["limitations"])
        version = data["schemaVersion"]
        recording = "Historical schema 1" if version==1 else "Verified run " + data["runId"]
        if version==2:
            artifacts = "".join(f'<li>{self.local_link(self.manifest.parent / path,path)} <code>{esc(digest)}</code></li>' for path,digest in data["artifacts"].items())
        else:
            artifacts = ''.join(f'<li>{self.path_link(path)} <span>— {esc(name)}</span></li>' for name, path in data["artifacts"].items())
        status_note = ("The working tree differed from the commit when verification ran. The source-tree digest identifies the tested file content."
                       if data.get("sourceDirty") is True else
                       "The tested source files were clean relative to the recorded commit."
                       if data.get("sourceDirty") is False else
                       "Revision cleanliness was not recorded; use the source-tree digest and file hashes.")
        boundary_items = ''.join(f'<span>{esc(label)}: <strong>{"yes" if execution.get(field) else "no"}</strong></span>'
                                 for field, label in (("fork", "Fork"), ("publicDeployment", "Public deployment"), ("independentAudit", "Independent audit")))
        # JSON is a quoted string containing the exact original manifest. Escape
        # HTML delimiters so an injected </script> cannot terminate this element.
        receipt = json.dumps(self.raw, ensure_ascii=False).replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><meta name="description" content="Portable verification evidence for the Vennor Clearinghouse reference implementation.">
<title>Vennor · Verification Review</title><style>{CSS}</style></head><body>
<a class="skip-link" href="#main">Skip to evidence</a>
<header class="masthead"><a class="brand" href="#main"><span class="brand-mark" aria-hidden="true">V</span>VENNOR<span class="brand-sub">REVIEW RECORD</span></a><nav aria-label="Report sections"><a href="#comparison">Compare</a><a href="#entitlements">Entitlements</a><a href="#checks">Checks</a><a href="#provenance">Provenance</a></nav></header>
<main id="main"><section class="hero" aria-labelledby="report-title"><div class="eyebrow">{esc(recording)} <span>·</span> {esc(data['evidenceLevel'])} <span>·</span> {esc(generated)}</div>
<h1 id="report-title">Native execution.<br>Reviewable evidence.</h1><p class="hero-copy">Vennor Clearinghouse verification record: two independently owned vault positions, controlled inventory matching, and separate accounting for each vault.</p>
<p class="scope-banner">Local canonical PoolManager execution with test assets and controlled synthetic solver quotes. The measured comparisons below describe this recorded run.</p>
<div class="boundary-strip">{boundary_items}</div></section>
<section class="stats" aria-label="Executed verification counts">{stat_html}</section>
<section id="comparison" class="report-section"><div class="section-heading"><div><div class="section-kicker">01 / Controlled comparisons</div><h2>What crossing changed</h2></div><span class="section-tag">Exact costs · measured call gas</span></div>
<p class="section-intro">Each pair shares its recorded opening entitlements, reference quote, target ranges and comparison group. The tables expose each vault's charged cost; an aggregate result does not replace those checks.</p>
<div class="comparison-grid">{''.join(comparisons)}</div>
<p class="method-note">External reference notional = external token0 input × cached atomic reference price + external token1 input, with integer flooring. It is a reference valuation of inventory sent to the solver. Gas covers the clearinghouse call only; transaction intrinsic/calldata gas, deployment and fixture setup are excluded. No gas-to-currency conversion is applied.</p></section>
<section id="entitlements" class="report-section"><div class="section-heading"><div><div class="section-kicker">02 / Recorded positions and assets</div><h2>Follow each vault</h2></div></div>
<p class="section-intro">Amounts retain their recorded precision. Each participating vault has its own recorded range, liquidity, charged execution cost and remaining budget.</p>
<div class="scenario-controls"><label for="scenario-select">Review a scenario</label><select id="scenario-select"><option value="all">All {len(data['scenarios'])} recorded scenarios</option>{options}</select><span id="scenario-status" role="status" aria-live="polite"></span></div>
<noscript><p class="method-note">All recorded scenarios are shown below. Native disclosure controls and source links remain available without JavaScript.</p></noscript>
<div id="scenario-list">{''.join(self.scenario(s, i) for i, s in enumerate(data['scenarios'], 1))}</div></section>
<section id="checks" class="report-section"><div class="section-heading"><div><div class="section-kicker">03 / Supporting checks</div><h2>{gate_counts['pass']} mapped checks passed</h2></div><span class="section-tag">{len(data['gates'])} mappings recorded</span></div>
<p class="section-intro">These mappings are the subset explicitly supported by this manifest.</p>
<div class="panel table-scroll" tabindex="0" aria-label="Recorded gate evidence"><table class="gate-table"><thead><tr><th scope="col">Check</th><th scope="col">Status</th><th scope="col">Supporting source</th></tr></thead><tbody>{self.gates()}</tbody></table></div>
<details class="panel all-tests"><summary>All {len(self.tests)} recorded Solidity test outcomes</summary><div class="table-scroll" tabindex="0" aria-label="All executed Solidity tests"><table class="test-table"><thead><tr><th scope="col">Test</th><th scope="col">Result</th><th scope="col">Source file</th></tr></thead><tbody>{self.test_rows()}</tbody></table></div></details></section>
<section id="limits" class="report-section"><div class="section-kicker">04 / Evidence boundaries</div><h2>What this run establishes</h2><div class="panel limits"><ul>{limitations}</ul></div></section>
<section id="provenance" class="report-section"><div class="section-heading"><div><div class="section-kicker">05 / Reproduction and provenance</div><h2>Trace the result to its source</h2></div><button id="download-receipt" class="download" type="button">Download embedded JSON</button></div>
<div class="panel provenance"><p class="revision-note">{esc(status_note)}</p><dl class="identity">
<div><dt>Verification command</dt><dd><code>{esc(execution['command'])}</code></dd></div>
<div><dt>Exit status</dt><dd>{esc(execution['exitStatus'])}</dd></div>
<div><dt>Generated at</dt><dd><code>{esc(data['generatedAt'])}</code></dd></div>
<div><dt>Source revision</dt><dd><code>{esc(data['sourceRevision'])}</code></dd></div>
<div><dt>Source-tree SHA-256</dt><dd><code>{esc(data['sourceTreeDigest'])}</code></dd></div>
<div><dt>Embedded receipt SHA-256</dt><dd><code>{self.receipt_hash}</code></dd></div>
<div><dt>Canonical v4 core commit</dt><dd><code>{esc(execution['coreCommit'])}</code></dd></div>
<div><dt>Compiler / EVM</dt><dd>Solidity {esc(execution['solidity'])} · {esc(execution['evm'])}</dd></div>
<div><dt>Foundry build</dt><dd><pre>{esc(execution['foundry'])}</pre></dd></div></dl>
<h3>Review files</h3><ul class="artifact-links"><li>{self.local_link(self.manifest,'Run manifest')}</li>{artifacts}<li>{self.path_link('README.md')}</li></ul>
<p class="table-note">Source-file links are relative to this report inside the repository. The report's evidence, charts, tables and embedded receipt remain available as a standalone offline file.</p></div></section>
<footer><span>Vennor Clearinghouse · portable review record</span><span>Regenerate with <code>python3 {tool_dir}/export_review.py</code></span></footer>
</main><script id="embedded-manifest" type="application/json">{receipt}</script><script>{JAVASCRIPT}</script></body></html>'''


CSS = r'''
:root{--paper:#f5f5f0;--card:#fff;--ink:#182f32;--muted:#607173;--line:#dce3df;--teal:#176e61;--teal-soft:#eaf4ee;--gold:#785b26;--radius:17px}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}a{color:var(--teal);text-decoration-thickness:1px;text-underline-offset:3px}button,select{font:inherit}button,a,select,summary,[tabindex]{outline-offset:5px}button:focus-visible,a:focus-visible,select:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:3px solid #308bb5}code,pre,td,dd{font-variant-numeric:tabular-nums}code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.86em}code{overflow-wrap:anywhere}pre{white-space:pre-wrap;margin:0;overflow-wrap:anywhere}h1,h2,h3,h4,p,figure,dl{margin:0}h1{font-size:clamp(40px,5.8vw,70px);line-height:1.05;letter-spacing:-.055em;font-weight:650;margin:22px 0}h2{font-size:clamp(27px,3vw,36px);letter-spacing:-.035em;line-height:1.17;font-weight:650}h3{font-size:22px;letter-spacing:-.025em;font-weight:650;line-height:1.25}h4{font-size:18px;font-weight:650}main,.masthead{width:min(1200px,calc(100% - 80px));margin:auto}.masthead{display:flex;justify-content:space-between;align-items:center;gap:24px;padding:28px 0;border-bottom:1px solid var(--line)}.brand{display:flex;align-items:center;gap:11px;font-size:13px;letter-spacing:.11em;font-weight:750;color:var(--ink);text-decoration:none}.brand-mark{display:grid;place-items:center;background:var(--ink);color:#fff;width:33px;height:35px;border-radius:8px;font-size:18px;letter-spacing:-.08em}.brand-sub{color:var(--muted);font-weight:500;border-left:1px solid var(--line);padding-left:12px;font-size:10px}nav{display:flex;gap:23px;font-size:12px}nav a{color:var(--muted);text-decoration:none}.hero{padding:54px 0 29px;max-width:850px}.eyebrow,.section-kicker{font-size:10px;font-weight:700;letter-spacing:.13em;text-transform:uppercase;color:var(--teal)}.eyebrow span{padding:0 6px;color:#90a5a0}.hero-copy{font-size:18px;line-height:1.6;max-width:740px;color:#455c5d}.scope-banner{font-size:13px;margin-top:23px;padding:13px 16px;border-left:3px solid var(--teal);background:#e9efea;color:#345a51;max-width:770px}.boundary-strip{display:flex;gap:21px;flex-wrap:wrap;margin-top:15px;font-size:11px;color:var(--muted)}.boundary-strip strong{font-weight:600;color:var(--ink)}.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:0;border:1px solid var(--line);background:var(--card);border-radius:var(--radius);overflow:hidden}.stat{padding:24px 20px;border-right:1px solid var(--line)}.stat:last-child{border-right:0}.stat strong{display:block;font-size:35px;line-height:1;font-weight:600;letter-spacing:-.04em;margin-bottom:11px}.stat span{display:block;font-size:12px;font-weight:650}.stat small{display:block;color:var(--muted);font-size:10px;margin-top:4px}.report-section{padding-top:62px;scroll-margin-top:22px}.section-heading{display:flex;justify-content:space-between;align-items:end;gap:20px;margin-bottom:17px}.section-kicker{margin-bottom:10px}.section-tag{font-size:10px;border:1px solid var(--line);border-radius:30px;padding:6px 10px;white-space:nowrap;color:var(--muted)}.section-intro{max-width:900px;font-size:14px;color:var(--muted);margin:16px 0 23px}.panel{border:1px solid var(--line);background:var(--card);border-radius:var(--radius);min-width:0}.comparison-grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}.comparison{padding:26px}.comparison h3{margin-bottom:18px}.comparison-result{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:19px}.comparison-result strong{font-size:43px;letter-spacing:-.05em;line-height:1;font-weight:600;color:var(--teal)}.comparison-result span{font-size:12px;color:var(--muted)}figure{padding:17px;background:#f7f9f6;border-radius:11px}figcaption{font-size:11px;color:var(--muted);margin-bottom:15px}.bar-row{display:grid;grid-template-columns:58px minmax(35px,1fr) 68px;gap:11px;align-items:center;margin:9px 0;font-size:11px}.bar-row strong{text-align:right;font-size:12px;font-weight:600}.bar-track{height:10px;background:#e4e9e5;border-radius:8px;overflow:hidden}.bar{display:block;height:100%;border-radius:8px}.bar.enabled{background:var(--teal)}.bar.disabled{background:#8d9c99}.gas-note{font-size:12px;margin:15px 0;color:var(--gold)}.table-scroll{overflow-x:auto;overscroll-behavior-x:contain}.table-scroll:focus-visible{outline-offset:2px}table{width:100%;border-collapse:collapse;font-size:12px}thead th{font-size:10px;color:var(--muted);font-weight:600;border-bottom:1px solid var(--line);padding:11px 10px;text-align:right}thead th:first-child{text-align:left}tbody td,tbody th{padding:12px 10px;border-bottom:1px solid #eaf0ec}tbody tr:last-child td,tbody tr:last-child th{border-bottom:0}tbody th{text-align:left;font-weight:550}tbody td{text-align:right;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap;font-size:11px}.comparison table{min-width:430px}.comparison td,.comparison th{padding:11px 7px}.unit{display:block;font-size:9px;font-weight:400;color:var(--muted);margin-top:2px}.table-note{font-size:11px;color:var(--muted);line-height:1.65;margin-top:15px}.method-note{color:var(--muted);font-size:12px;line-height:1.7;margin-top:18px;max-width:1000px}.scenario-controls{display:none;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:20px}.js .scenario-controls{display:flex}.scenario-controls label{font-size:12px;font-weight:650}.scenario-controls select{padding:10px 35px 10px 12px;border:1px solid #becdc5;border-radius:9px;background:#fff;color:var(--ink);font-size:12px;max-width:100%}.scenario-controls [role=status]{font-size:11px;color:var(--muted)}.scenario{padding:26px;margin-bottom:21px}.scenario-header{display:flex;align-items:center;justify-content:space-between;gap:15px;margin-bottom:23px}.badge{display:inline-block;font-size:10px;font-weight:650;line-height:1.35;border-radius:30px;padding:6px 10px;white-space:nowrap}.badge.good{color:#135a4d;background:var(--teal-soft)}.badge.bad{color:#8c2834;background:#fbe9ed}.badge.neutral{color:#6b5936;background:#f5f0e2}.scenario-metrics{display:grid;grid-template-columns:1.15fr 1fr 1fr;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:17px 0;gap:20px;margin-bottom:24px}dt{font-size:11px;color:var(--muted);margin-bottom:5px}dd{margin:0;font-size:14px;font-weight:550}dd span{font-size:10px;color:var(--muted);font-weight:400}.vault-grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}.vault{border:1px solid var(--line);border-radius:11px;padding:18px;min-width:0}.vault h4{margin-bottom:12px}.assets{min-width:420px}.assets caption{text-align:left;font-size:10px;color:var(--muted);padding-bottom:10px;caption-side:top}.assets td,.assets th{padding:10px 6px}.assets td{font-size:10px}.assets th{font-size:10px}.vault-facts{display:grid;grid-template-columns:1fr 1fr;gap:19px;margin-top:20px}.vault-facts dd{font-size:13px}.vault-facts dd span{display:block;margin-top:2px}.vault-facts .ticks{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.6}.ticks span{display:inline}.scenario-source{border-top:1px solid var(--line);padding-top:15px;margin-top:22px;font-size:11px}.scenario-source p{overflow-wrap:anywhere;margin-bottom:11px}summary{cursor:pointer;color:var(--ink);font-size:12px;line-height:1.5}summary::marker{color:var(--teal)}details[open]>summary{margin-bottom:15px}.identity{display:grid;gap:16px;min-width:0}.identity>div{display:grid;grid-template-columns:200px minmax(0,1fr);gap:20px}.identity dd{font-size:12px;font-weight:400;min-width:0;overflow-wrap:anywhere}.identity code{font-size:12px}.identity dt{margin:0}.scenario-source .identity{padding:14px;background:#f7f9f6;border-radius:9px}.gate-table{min-width:650px}.gate-table th:first-child{width:42%}.gate-table th,.gate-table td{padding:16px 19px}.gate-table td{text-align:left;font-family:inherit;white-space:normal}.gate-id{display:block;font-size:10px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--teal);margin-bottom:4px}.test-links{padding-left:17px;margin:0}.test-links li{margin:7px 0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;overflow-wrap:anywhere}.muted{color:var(--muted);font-size:10px}.all-tests{margin-top:17px;padding:20px}.all-tests>summary{font-size:13px;font-weight:600}.test-table{min-width:700px}.test-table tbody th{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px}.test-table td{font-size:10px;text-align:left;white-space:normal;overflow-wrap:anywhere}.limits{margin-top:22px;padding:22px 26px}.limits ul{margin:0;padding-left:18px;columns:2;column-gap:55px}.limits li{font-size:13px;color:#435b59;line-height:1.7;margin:0 0 14px;break-inside:avoid;padding-left:4px}.limits li::marker{color:var(--teal)}.provenance{padding:26px}.revision-note{font-size:12px;background:#f0f3ed;padding:12px 15px;border-radius:9px;margin-bottom:24px;color:#4a5f50}.provenance h3{font-size:16px;margin-top:26px}.artifact-links{padding-left:18px;font-size:12px;line-height:2}.artifact-links span{font-size:11px;color:var(--muted)}.download{display:none;background:var(--ink);color:#fff;border:0;border-radius:9px;padding:11px 16px;font-size:12px;cursor:pointer;white-space:nowrap}.js .download{display:block}footer{display:flex;justify-content:space-between;gap:20px;border-top:1px solid var(--line);padding:25px 0 35px;margin-top:40px;font-size:10px;color:var(--muted)}.wrap{overflow-wrap:anywhere}.warning{color:#8b5829;font-size:13px;margin-top:14px}.skip-link{position:absolute;left:10px;top:-100px;background:#fff;z-index:10;padding:10px}.skip-link:focus{top:10px}[hidden]{display:none!important}
@media(max-width:1050px){main,.masthead{width:calc(100% - 48px)}.comparison-grid{grid-template-columns:1fr}.comparison{padding:24px}.comparison table{min-width:520px}.vault-grid{gap:16px}.vault{padding:15px}.stat{padding:20px 15px}.stat strong{font-size:30px}}
@media(max-width:760px){main,.masthead{width:calc(100% - 32px)}.masthead{align-items:flex-start;padding:19px 0;gap:17px;flex-direction:column}.brand-sub{font-size:9px}nav{gap:22px;width:100%;font-size:11px}.hero{padding-top:35px}.eyebrow{font-size:9px;letter-spacing:.09em;line-height:1.8}.hero-copy{font-size:16px}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.stat{padding:20px;border-bottom:1px solid var(--line)}.stat:nth-child(2n){border-right:0}.stat:last-child{grid-column:1/-1;border-bottom:0}.stat:last-child strong,.stat:last-child span{display:inline-block;margin-right:13px}.stat:last-child small{margin-top:3px}.report-section{padding-top:43px}.section-heading{align-items:flex-start;flex-direction:column;gap:12px}.section-tag{font-size:9px}.comparison,.scenario,.provenance{padding:19px}.comparison-result strong{font-size:38px}.scenario-header h3{font-size:19px}.scenario-metrics{grid-template-columns:1fr 1fr;gap:18px}.scenario-metrics>div:last-child{grid-column:1/-1}.vault-grid{grid-template-columns:1fr}.vault{padding:16px}.vault-facts{gap:17px}.scenario-controls{align-items:stretch;flex-direction:column;gap:9px}.scenario-controls select{width:100%}.identity>div{grid-template-columns:1fr;gap:3px}.limits{padding:20px}.limits ul{columns:1}.limits li:last-child{margin-bottom:0}footer{flex-direction:column;gap:8px}.boundary-strip{gap:8px 16px}.assets{min-width:385px}.assets td{font-size:9px}.bar-row{grid-template-columns:54px minmax(30px,1fr) 65px;gap:8px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
.comparison-result.neutral strong{color:var(--ink)}.comparison-result.worse strong{color:var(--gold)}
@media(max-width:760px){.assets{min-width:0;display:block}.assets thead{position:absolute;clip:rect(0,0,0,0);width:1px;height:1px;overflow:hidden}.assets tbody{display:block}.assets tbody tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:0 10px;border-bottom:1px solid var(--line)}.assets tbody tr:last-child{border:0}.assets tbody th{grid-column:1/-1;border:0;padding:9px 0 2px;font-size:11px}.assets tbody td{border:0;white-space:normal;overflow-wrap:anywhere;text-align:left;padding:6px 0 10px;font-size:10px}.assets tbody td:last-child{text-align:right}.assets td::before{content:attr(data-label);display:block;font-family:system-ui,sans-serif;font-size:9px;color:var(--muted);margin-bottom:4px}.assets caption{display:block}}
@media(max-width:760px){.vault-facts>div:nth-child(4){grid-column:1/-1;grid-row:3}.vault-facts>div:nth-child(5){grid-column:2;grid-row:2}}
@media print{body{background:#fff;font-size:10px}main,.masthead{width:100%;max-width:none}.masthead{padding:12px 0}nav,.scenario-controls,.download,.skip-link{display:none!important}.hero{padding:20px 0}h1{font-size:39px}h2{font-size:24px}.report-section{padding-top:28px}.panel{break-inside:avoid;border-radius:8px}.comparison-grid{grid-template-columns:1fr 1fr}.comparison{padding:15px}.comparison table{min-width:0;font-size:9px}.comparison th,.comparison td{font-size:8px;padding:7px 4px}.scenario[hidden]{display:block!important}.vault-grid{grid-template-columns:1fr 1fr}.assets{min-width:0}.assets td,.assets th{font-size:8px;padding:6px 3px}.table-scroll{overflow:visible}.scope-banner{background:#fff}.test-table,.gate-table{min-width:0}.limits ul{columns:1}a{color:inherit;text-decoration:none}footer{margin-top:20px}}
'''

JAVASCRIPT = r'''
(() => {
  "use strict";
  const picker = document.getElementById("scenario-select");
  const cards = Array.from(document.querySelectorAll("[data-scenario]"));
  const status = document.getElementById("scenario-status");
  const receipt = document.getElementById("embedded-manifest");
  const download = document.getElementById("download-receipt");
  function showSelection() {
    let visible = 0;
    cards.forEach(card => {
      card.hidden = picker.value !== "all" && card.dataset.scenario !== picker.value;
      if (!card.hidden) visible++;
    });
    status.textContent = visible === cards.length ? `Showing all ${visible} recorded cases` : "Showing one recorded case";
  }
  picker.addEventListener("change", showSelection);
  download.addEventListener("click", () => {
    const original = JSON.parse(receipt.textContent);
    const url = URL.createObjectURL(new Blob([original], {type: "application/json;charset=utf-8"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = "Vennor_Evidence.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  showSelection();
  document.documentElement.classList.add("js");
})();
'''


def load_manifest(path: Path) -> tuple[str, dict]:
    def unique_keys(items):
        parsed = {}
        for key, value in items:
            if key in parsed:
                raise ValueError(f"Duplicate manifest key: {key}")
            parsed[key] = value
        return parsed

    raw = path.read_bytes().decode("utf-8")
    data = json.loads(raw, object_pairs_hook=unique_keys)
    validate(data)
    if data["schemaVersion"] == 2:
        run_dir = path.resolve().parent
        if FLOW in {s["id"] for s in data["scenarios"]}:
            if __package__:
                from .assemble_evidence import assemble
            else:
                from assemble_evidence import assemble
            recomputed = assemble(run_dir)
        else:
            recomputed = assemble_pre_flow(run_dir, data)
        if json.dumps(recomputed, sort_keys=True) != json.dumps(data, sort_keys=True):
            raise ValueError("Manifest differs from recomputed run evidence")
    return raw, data


# The evidence scripts a run's own assembler needs, read back from the run's source revision.
PRE_FLOW_SCRIPTS = (
    "scripts/assemble_evidence.py",
    "scripts/invariant_evidence.py",
    "sdk/scripts/verify-benchmark-logs.ts",
    "sdk/src",
    "sdk/package.json",
)


def assemble_pre_flow(run_dir: Path, data: dict) -> dict:
    """Recompute a run that declares no flow scenario with the evidence scripts that run recorded.

    The scripts come from git at the run's source revision, and each one must hash to the value in
    the run's own source-before.json. A run whose recorded tree already has the flow benchmark must
    declare the flow scenario, so a new run cannot drop it.
    """
    import subprocess
    import sys

    before = json.loads((run_dir / "source-before.json").read_text())
    files = before["files"]
    if "test/FlowBenchmark.t.sol" in files:
        raise ValueError("A run whose source has the flow benchmark must include the flow scenario")
    revision = data["sourceRevision"]
    if data["sourceDirty"] is not False or not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("A run without the flow scenario needs a clean recorded source revision")
    with tempfile.TemporaryDirectory(prefix="vennor-run-scripts-") as temp:
        tree = Path(temp)
        archive = subprocess.run(["git", "-C", str(ROOT), "archive", revision, *PRE_FLOW_SCRIPTS], capture_output=True)
        if archive.returncode != 0:
            raise ValueError("The run's evidence scripts are not readable at its source revision " + revision)
        subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
        extracted = [p for p in tree.rglob("*") if p.is_file()]
        for name in ("scripts/assemble_evidence.py", "scripts/invariant_evidence.py", "sdk/scripts/verify-benchmark-logs.ts"):
            if name not in files or not (tree / name).is_file():
                raise ValueError(f"Run source does not record its evidence script: {name}")
        for p in extracted:
            name = p.relative_to(tree).as_posix()
            if files.get(name) != hashlib.sha256(p.read_bytes()).hexdigest():
                raise ValueError(f"Evidence script differs from the run's recorded source: {name}")
        (tree / "sdk/node_modules").symlink_to(ROOT / "sdk/node_modules")
        code = (
            "import json, sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
            "from assemble_evidence import assemble; print(json.dumps(assemble(Path(sys.argv[2]))))"
        )
        proc = subprocess.run(
            [sys.executable, "-I", "-B", "-c", code, str(tree / "scripts"), str(run_dir)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise ValueError("The run's own assembler rejected it: " + proc.stderr.strip()[-1000:])
        return json.loads(proc.stdout)


def write_atomic(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(content)
            f.flush()
            os.fchmod(f.fileno(), 0o644)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--input", "--manifest", dest="manifest", type=Path, default=ROOT / "evidence/run.json"
    )
    parser.add_argument("--output", type=Path, default=ROOT / "out/reports/Vennor_Review.html")
    parser.add_argument("--app-output", type=Path)
    args = parser.parse_args()
    raw, data = load_manifest(args.manifest)
    output = args.output.resolve()
    rendered = Report(data, raw, output, args.manifest.resolve()).render()
    write_atomic(output, rendered.encode())
    if args.app_output:
        write_atomic(args.app_output, raw.encode())
    print(
        f"Review exported: {output} ({len(data['scenarios'])} scenarios; {len(data['testResults'])} Solidity outcomes)"
    )


if __name__ == "__main__":
    main()
