"""Reproduce the archived crossing control and the separately labelled seven-case toy model."""

from fractions import Fraction
from hashlib import sha256
from pathlib import Path

from model.benchmarks import build_benchmarks
from model.dataset import artifact_valid, strict_json_loads, uint_valid
from model.reference import WAD


_ROOT = Path(__file__).resolve().parent.parent
_PAIRS = (("crossed", "crossing-disabled"), ("same-direction-enabled", "same-direction-disabled"))


def _load(source, path):
    if not artifact_valid(source) or source["pathOrUri"] != path:
        raise ValueError(f"invalid control artifact: {path}")
    raw = (_ROOT / path).read_bytes()
    if sha256(raw).hexdigest() != source["sha256"]:
        raise ValueError(f"control source digest changed: {path}")
    return strict_json_loads(raw)


def _wire(value):
    return {"numerator": str(value.numerator), "denominator": str(value.denominator)}


def _integer(record, key):
    value = record[key]
    if not uint_valid(value):
        raise ValueError(f"invalid archived amount {key}")
    return int(value)


def _legacy_control(run, source):
    rows = {row["id"]: row for row in run["scenarios"]}
    if len(rows) != len(run["scenarios"]) or set(rows) != {key for pair in _PAIRS for key in pair}:
        raise ValueError("missing or repeated historical benchmark")
    cases, comparisons = [], []
    for left, right in _PAIRS:
        a, b = rows[left], rows[right]
        identity = (
            "comparisonGroup",
            "poolId",
            "vaultA",
            "vaultB",
            "priceWad",
            "grossRequestedBase0",
            "initialLower",
            "initialUpper",
            "lowerA",
            "upperA",
            "lowerB",
            "upperB",
            "beforeA0",
            "beforeA1",
            "beforeB0",
            "beforeB1",
            "token0",
            "token1",
        )
        if (
            any(a[k] != b[k] for k in identity)
            or not a["crossingEnabled"]
            or b["crossingEnabled"]
            or not all(s["success"] and s["gasScope"] == "clearinghouse-call-execution-only" for s in (a, b))
        ):
            raise ValueError("archived controls lack equivalent opening conditions or execution method")
        for r in (a, b):
            external = Fraction(_integer(r, "externalSold0")) + Fraction(
                _integer(r, "externalSold1") * WAD, _integer(r, "priceWad")
            )
            if (
                external != _integer(r, "externalBaseEquivalent0")
                or type(r["gasUsed"]) is not int
                or r["gasUsed"] < 0
            ):
                raise ValueError("inconsistent historical inventory or gas")
            cases.append(
                {
                    "id": r["id"],
                    "group": r["comparisonGroup"],
                    "callGas": str(r["gasUsed"]),
                    "externalBaseAtoms": str(external.numerator),
                    "vaults": [r["vaultA"], r["vaultB"]],
                    "perVaultChargedCostQuoteAtoms": [str(_integer(r, f"chargedCost{v}Quote")) for v in "AB"],
                }
            )
        per_vault = [_integer(b, f"chargedCost{v}Quote") - _integer(a, f"chargedCost{v}Quote") for v in "AB"]
        base = _integer(b, "externalBaseEquivalent0")
        avoided = base - _integer(a, "externalBaseEquivalent0")
        comparisons.append(
            {
                "group": a["comparisonGroup"],
                "enabled": left,
                "disabled": right,
                "inventoryAvoidedBaseAtoms": str(avoided),
                "routingReduction": _wire(Fraction(avoided, base)) if base else None,
                "perVaultChargedCostDeltaQuoteAtoms": [str(x) for x in per_vault],
                "chargedCostDeltaQuoteAtoms": str(sum(per_vault)),
                "extraCallGas": str(a["gasUsed"] - b["gasUsed"]),
                "netGainQuote": None,
                "missingComponents": ["transaction-network-cost", "payer-allocation", "delay-effects"],
            }
        )
    return {
        "source": source,
        "sourceRevision": run["sourceRevision"],
        "sourceTreeDigest": run["sourceTreeDigest"],
        "generatedAt": run["generatedAt"],
        "environment": run["evidenceLevel"],
        "gasScope": run["gasScope"],
        "baseUnits": "token0 atoms (WETH fixture, 18 decimals)",
        "quoteUnits": "token1 atoms (USDC fixture, 6 decimals)",
        "quoteBasis": "historical local canonical-core fixture with synthetic adverse residual spread",
        "scenarios": cases,
        "comparisons": comparisons,
    }


def _model_control(stored, source):
    # Rerun the exact reserve transitions and both orders from the reference model, not its displayed decimals.
    rebuilt = build_benchmarks()
    if rebuilt != stored:
        raise ValueError("seven-scenario generator no longer reproduces frozen control")
    scenarios = []
    for scenario in rebuilt["scenarios"]:
        runs = []
        for r in scenario["runs"]:
            gains = []
            for separate, batch in zip(r["separate"], r["batch"]):
                vals = [v["netValueQuoteAtoms"] for v in (separate, batch)]
                previous, routed = [Fraction(int(x["numerator"]), int(x["denominator"])) for x in vals]
                gains.append(routed - previous)
            total = sum(gains, Fraction(0))
            runs.append(
                {
                    "order": r["separateExecutionOrder"],
                    "gainsQuoteAtoms": [_wire(g) for g in gains],
                    "totalGainQuoteAtoms": _wire(total),
                    "noVaultWorseOff": all(g >= 0 for g in gains),
                    "acceptable": all(g >= 0 for g in gains)
                    and all(v["minimumSatisfied"] for v in r["batch"]),
                }
            )
        scenarios.append({"name": scenario["name"], "runs": runs})
    return {
        "source": source,
        "execution": "model",
        "input": "synthetic",
        "assumptions": stored["assumptions"],
        "quoteUnits": "token1 atoms (USDC fixture, 6 decimals)",
        "scenarios": scenarios,
    }


def build_controls() -> dict:
    """Verify frozen inputs and return the local historical and model controls for the research report."""
    config = strict_json_loads((_ROOT / "research/study-config.json").read_bytes())
    manifest = _load(config["sourceManifest"], "research/data/manifest.json")
    legacy, toy = manifest["legacyControl"], manifest["toyControl"]
    return {
        "schema": "vennor.controls.v1",
        "historical": _legacy_control(_load(legacy, "research/data/reference-run.json"), legacy),
        "synthetic": _model_control(_load(toy, "model/benchmarks.json"), toy),
    }
