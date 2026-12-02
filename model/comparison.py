"""Compare transaction-local total entitlements at one mark, in exact token1 atoms."""

from copy import deepcopy
from datetime import datetime
from fractions import Fraction
import re

from model.reference import MAX_UINT256, WAD


_COST_KINDS = {"network", "solver", "delay", "other"}
_COST_FIELDS = {"kind", "scope", "amountQuote", "payer", "representation", "basis", "artifact"}
_EVIDENCE_VALUES = {
    "input": {"synthetic", "inferred-history", "operator-supplied", "operator-authorized-agent"},
    "execution": {"none", "model", "local-canonical", "fork", "public-testnet", "live-authorized"},
    "review": {"none", "internal-agent", "operator-reviewed", "external-review"},
}


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _text(s):
    return isinstance(s, str) and bool(s.strip())


def uint_valid(value):
    return (
        isinstance(value, str) and len(value) <= 78
        and re.fullmatch(r"0|[1-9][0-9]*", value) is not None and int(value) <= MAX_UINT256
    )


def artifact_valid(value):
    return (
        isinstance(value, dict) and set(value) == {"pathOrUri", "sha256"}
        and _text(value["pathOrUri"]) and isinstance(value["sha256"], str)
        and re.fullmatch(r"[a-fA-F0-9]{64}", value["sha256"]) is not None
    )


def _enum(value, allowed):
    return isinstance(value, str) and value in allowed


def _words(value, name):
    _require(isinstance(value, list) and all(_text(word) for word in value), f"invalid {name}")
    return list(value)


def _date(s):
    _require(
        isinstance(s, str)
        and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", s),
        "invalid UTC timestamp",
    )
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ")


def _assets(value):
    _require(
        isinstance(value, dict)
        and set(value) == {"token0", "token1"}
        and all(uint_valid(x) for x in value.values()),
        "assets must be canonical uint256 strings",
    )
    return dict(value)


def total_entitlement(idle, principal, accrued_fees):
    """Idle wallet holdings plus redeemable native principal plus this vault's uncollected fees.

    Once fees have been collected into idle holdings they no longer belong in accrued_fees.
    """
    parts = [_assets(part) for part in (idle, principal, accrued_fees)]
    return _assets({token: str(sum(int(p[token]) for p in parts)) for token in ("token0", "token1")})


def _ratio(value):
    _require(isinstance(value, dict) and set(value) == {"numerator", "denominator"}, "invalid rational")
    n, d = value["numerator"], value["denominator"]
    _require(
        isinstance(n, str) and re.fullmatch(r"(0|[1-9][0-9]*)", n) and uint_valid(d) and d != "0",
        "costs must be nonnegative exact rational charges",
    )
    return Fraction(int(n), int(d))


def _validate_evidence(value):
    _require(
        isinstance(value, dict) and set(value) == set(_EVIDENCE_VALUES) | {"artifacts"},
        "invalid evidence fields",
    )
    for key, allowed in _EVIDENCE_VALUES.items():
        _require(_enum(value[key], allowed), f"invalid evidence {key}")
    items = value["artifacts"]
    _require(isinstance(items, list) and all(artifact_valid(a) for a in items), "invalid evidence artifacts")
    _require(items or (value["execution"] == "none" and value["review"] == "none"), "missing source evidence")
    return deepcopy(value)


def _branch(branch, name, missing):
    """Check wire amounts and causal clocks. Unknown material inputs veto only the estimate."""
    _require(
        _text(branch.get("requestId"))
        and isinstance(branch.get("vault"), str)
        and re.fullmatch(r"0x[0-9a-fA-F]{40}", branch["vault"]),
        "invalid request/vault",
    )
    _require(artifact_valid(branch.get("initialState")), "invalid initial state artifact")
    _require(
        uint_valid(branch.get("markQuoteWad")) and branch["markQuoteWad"] != "0", "invalid valuation mark"
    )
    _require(type(branch.get("operatorLimitsPassed")) is bool, "missing operator limit disposition")
    missing.update(_words(branch.get("missingComponents", []), "missing components"))
    for key in ("includesNetworkCost", "delayInAssets"):
        if key in branch:
            _require(type(branch[key]) is bool, f"invalid {key} cost coverage")
    ready, executed, mark_time = (_date(branch.get(k)) for k in ("readyAt", "executedAt", "evaluationAt"))
    if not ready <= executed <= mark_time:
        missing.add(f"{name}:inconsistent-readiness-execution-or-mark")
    assets = _assets(branch.get("assetsAfter"))
    if "assetComponents" in branch:
        parts = branch["assetComponents"]
        _require(
            isinstance(parts, dict) and set(parts) == {"idle", "principal", "accruedFees"},
            "invalid asset decomposition",
        )
        if total_entitlement(parts["idle"], parts["principal"], parts["accruedFees"]) != assets:
            missing.add(f"{name}:unreconciled-native-entitlement")
    if not isinstance(branch.get("objectiveDigest"), str) or not re.fullmatch(
        r"0x[0-9a-fA-F]{64}", branch["objectiveDigest"]
    ):
        missing.add(f"{name}:unbound-objective")
    return assets, ready, executed


def _branch_costs(branch, supplied, name, missing):
    lines = [] if supplied is None else supplied
    _require(isinstance(lines, list), f"invalid {name} cost lines")
    seen, kinds = set(), set()
    marginal = Fraction(0)
    for c in lines:
        _require(isinstance(c, dict) and set(c) == _COST_FIELDS, "invalid cost fields")
        kind, scope, payer = c["kind"], c["scope"], c["payer"]
        _require(
            _enum(kind, _COST_KINDS)
            and _text(scope)
            and _enum(payer, {"vault", "operator", "solver", "sponsor"}),
            "invalid cost kind, scope or payer",
        )
        _require(
            _enum(c["representation"], {"embedded-in-assets", "additional"})
            and _enum(c["basis"], {"measured", "executable-quote", "modelled"})
            and artifact_valid(c["artifact"]),
            "invalid cost representation, basis or source",
        )
        amount = _ratio(c["amountQuote"])
        # A new source citation or different representation cannot make the same charge payable twice.
        identity = (kind, scope, payer)
        if identity in seen:
            missing.add(f"{name}:duplicate-{kind}-charge:{scope}")
        seen.add(identity)
        kinds.add(kind)
        if c["representation"] == "additional" and payer in {"operator", "vault"}:
            marginal += amount
            if amount and (
                (kind == "network" and branch.get("includesNetworkCost") is True)
                or (kind == "delay" and branch.get("delayInAssets") is True)
            ):
                missing.add(f"{name}:{kind}-already-in-assets")
    missing.update(f"{name}:missing-{k}-cost" for k in _COST_KINDS - kinds)
    return deepcopy(lines), marginal


def compare_vault_outcomes(vennor: dict, alternative: dict, costs: dict) -> dict:
    """Return a wire LegComparison, retaining loss, failed limits and unknown material costs.

    Inputs are independently sourced branch outcomes for the same request. assetsAfter must
    already include all redeemable principal and earned fees. The caller supplies the history
    and order of each alternative, or lists the unavailable evidence in missingComponents.
    A nonexistent alternative has no terminal assets and cannot be represented by a zero basket.
    """
    _require(
        all(isinstance(x, dict) for x in (vennor, alternative, costs)), "expected outcome and cost objects"
    )
    missing = set(_words(costs.get("missingComponents", []), "missing components"))
    selected_assets, ready, executed = _branch(vennor, "vennor", missing)
    alt_assets, alt_ready, alt_executed = _branch(alternative, "alternative", missing)
    baseline = alternative.get("baseline")
    _require(
        _enum(baseline, {"cross-disabled-batch", "single-rfq", "operator-current"}), "unsupported baseline"
    )
    _require(artifact_valid(alternative.get("alternativeInputs")), "missing alternative source")
    order = _words(alternative.get("alternativeOrder"), "alternative order")
    if len(set(order)) != len(order) or vennor["requestId"] not in order:
        missing.add("incomplete-alternative-order")
    _require(
        _enum(costs.get("gasScope"), {"call", "transaction", "model"})
        and _text(costs.get("gasAllocationRule")),
        "invalid gas scope or allocation",
    )
    _require(
        uint_valid(vennor.get("matchedInput")) and uint_valid(vennor.get("residualInput")),
        "invalid fill amounts",
    )
    if (
        vennor["requestId"] != alternative["requestId"]
        or vennor["vault"].lower() != alternative["vault"].lower()
    ):
        missing.add("different-request-or-vault")
    if vennor.get("objectiveDigest") != alternative.get("objectiveDigest"):
        missing.add("different-signed-objectives")
    if vennor["initialState"]["sha256"].lower() != alternative["initialState"]["sha256"].lower():
        missing.add("different-initial-state")
    if (
        vennor["markQuoteWad"] != alternative["markQuoteWad"]
        or vennor["evaluationAt"] != alternative["evaluationAt"]
    ):
        missing.add("different-valuation-time-or-reference")
    if baseline == "cross-disabled-batch" and (ready != alt_ready or executed != alt_executed):
        missing.add("different-controlled-execution-window")
    if not alternative["operatorLimitsPassed"]:
        missing.add("alternative-outside-operator-limits")
    selected_lines, selected_extra = _branch_costs(vennor, costs.get("vennor"), "vennor", missing)
    alt_lines, alt_extra = _branch_costs(alternative, costs.get("alternative"), "alternative", missing)
    price = Fraction(int(vennor["markQuoteWad"]), WAD)
    gain = (
        (int(selected_assets["token0"]) - int(alt_assets["token0"])) * price
        + int(selected_assets["token1"])
        - int(alt_assets["token1"])
        - selected_extra
        + alt_extra
    )
    if gain.denominator > MAX_UINT256:
        missing.add("net-gain-denominator-outside-wire-range")
    elapsed = executed - ready
    # The schema needs an actual nonnegative elapsed time; an execution before readiness is malformed.
    _require(elapsed.days >= 0, "selected execution predates readiness")
    milliseconds = (elapsed.days * 86400 + elapsed.seconds) * 1000 + elapsed.microseconds // 1000
    return {
        "requestId": vennor["requestId"],
        "vault": vennor["vault"],
        "baseline": baseline,
        "initialState": deepcopy(vennor["initialState"]),
        "alternativeInputs": deepcopy(alternative["alternativeInputs"]),
        "alternativeOrder": order,
        "evaluationAt": vennor["evaluationAt"],
        "markQuoteWad": vennor["markQuoteWad"],
        "matchedInput": vennor["matchedInput"],
        "residualInput": vennor["residualInput"],
        "assetsAfterVennor": selected_assets,
        "assetsAfterAlternative": alt_assets,
        "vennorCosts": selected_lines,
        "alternativeCosts": alt_lines,
        "gasScope": costs["gasScope"],
        "gasAllocationRule": costs["gasAllocationRule"],
        "elapsedWaitMs": str(milliseconds),
        "netGainQuote": None
        if missing
        else {"numerator": str(gain.numerator), "denominator": str(gain.denominator)},
        "missingComponents": sorted(missing),
        "operatorLimitsPassed": vennor["operatorLimitsPassed"],
        "evidence": _validate_evidence(vennor.get("evidence")),
    }
