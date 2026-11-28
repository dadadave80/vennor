"""Freeze point-in-time SDK wire observations without promoting missing information to authority."""

from collections import Counter, defaultdict
from datetime import datetime, timezone
from fractions import Fraction
from functools import lru_cache
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess


DECISION = "vennor.decision.v1"
EVENT = "vennor.request-event.v1"
QUOTE = "vennor.rfq.v1"
SCHEMAS = {
    DECISION: ("decisionId", "decisions"),
    EVENT: ("eventId", "lifecycle"),
    QUOTE: ("quoteId", "quotes"),
}
INPUTS = ("synthetic", "inferred-history", "operator-supplied", "operator-authorized-agent")
HASH = re.compile(r"0x[0-9a-fA-F]{64}\Z")
ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}\Z")
UINT = re.compile(r"(0|[1-9][0-9]*)\Z")
UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\Z")
ROOT = Path(__file__).resolve().parent.parent
WAD = 10**18


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def record_digest(value):
    return sha256(canonical(value).encode("utf-8")).hexdigest()


def strict_json_loads(text):
    def exact_object(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"duplicate JSON key {key}")
            result[key] = value
        return result

    def reject_number(value):
        raise ValueError(f"non-integer JSON number {value}")

    return json.loads(
        text, object_pairs_hook=exact_object, parse_float=reject_number, parse_constant=reject_number
    )


def uint_valid(value, bits=256):
    return (
        isinstance(value, str) and len(value) <= 78 and bool(UINT.fullmatch(value)) and int(value) < 1 << bits
    )


def artifact_valid(value):
    return (
        isinstance(value, dict)
        and set(value) == {"pathOrUri", "sha256"}
        and isinstance(value["pathOrUri"], str)
        and bool(value["pathOrUri"].strip())
        and isinstance(value["sha256"], str)
        and bool(re.fullmatch("[a-fA-F0-9]{64}", value["sha256"]))
    )


def _utc(value):
    if not isinstance(value, str) or not UTC.fullmatch(value):
        raise ValueError("expected UTC with millisecond precision")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def _millis(stamp):
    delta = _utc(stamp) - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return delta.days * 86400000 + delta.seconds * 1000 + delta.microseconds // 1000


@lru_cache(maxsize=64)
def _sdk_checks(batch):
    if batch == "[]":
        return []
    check = subprocess.run(
        ["bun", str(ROOT / "model/validate_records.ts")],
        input=batch,
        capture_output=True,
        text=True,
        cwd=ROOT,
        check=True,
    )
    return strict_json_loads(check.stdout)


def _json_types(value):
    if isinstance(value, dict):
        return all(isinstance(k, str) and _json_types(v) for k, v in value.items())
    if isinstance(value, list):
        return all(_json_types(v) for v in value)
    return value is None or isinstance(value, (bool, str)) or (type(value) is int and abs(value) <= 2**53 - 1)


def _local_errors(r):
    if not _json_types(r):
        return ["invalid-json-wire-number-or-type"]
    if r["schema"] == DECISION:
        if int(r["cutoff"]["timestamp"]) * 1000 > _millis(r["availableAt"]):
            return ["decision-available-before-cutoff"]
        if r["action"] == "propose-rebalance" and any(
            entry["basis"] == "unknown" for entry in r["fieldProvenance"].values()
        ):
            return ["unknown-proposal-input"]
    return []


def validate_record(record):
    """Validate a raw record independently. Collection lineage and universe checks run when freezing."""
    if not _json_types(record):
        return ["invalid-json-wire-number-or-type"]
    errors = _sdk_checks(canonical([record]))[0]
    return errors or _local_errors(record)


def _objective(d):
    i = d["intent"]
    return (
        d["market"]["block"]["chainId"],
        d["market"]["clearinghouse"].lower(),
        i["poolId"].lower(),
        i["vault"].lower(),
        i["sellToken0"],
        i["sellAmount"],
        i["lower"],
        i["upper"],
        d["evidence"]["input"],
    )


def _available(r):
    if r["schema"] == DECISION:
        return max(r["availableAt"], r["recordedAt"])
    return r["at"] if r["schema"] == EVENT else r["availableAt"]


def _first_claims(rows, key):
    claims = defaultdict(list)
    for r in rows:
        if key(r) is not None:
            claims[key(r)].append(r)
    winners = set()
    for candidates in claims.values():
        first_time = min(map(_available, candidates))
        first = [r for r in candidates if _available(r) == first_time]
        if len(first) == 1:
            winners.add(id(first[0]))
    return winners


def freeze_dataset(records, config):
    """Freeze a closed UTC window. Excluded source rows retain identity, digest and reason."""
    start, end = config["windowStart"], config["windowEnd"]
    if _utc(start) > _utc(end) or not uint_valid(config["chainId"]) or not HASH.fullmatch(config["poolId"]):
        raise ValueError("invalid study universe")
    if "clearinghouse" in config and not ADDRESS.fullmatch(config["clearinghouse"]):
        raise ValueError("invalid clearinghouse")
    if not isinstance(records, list) or not _json_types(records):
        raise ValueError("expected exact JSON input records")
    rows = strict_json_loads(canonical(records))
    errors = _sdk_checks(canonical(rows))
    result = {
        "decisions": [],
        "quotes": [],
        "lifecycle": [],
        "exclusions": [],
        "duplicateCount": 0,
        "rawCount": len(rows),
        "windowStart": start,
        "windowEnd": end,
        "configDigest": record_digest(config),
        "sourceDigest": record_digest(rows),
    }
    groups = defaultdict(dict)

    def exclude(r, reason, details=None):
        schema = r.get("schema") if isinstance(r, dict) else None
        id_key = SCHEMAS.get(schema, (None, None))[0] if isinstance(schema, str) else None
        item = {
            "schema": schema,
            "id": r.get(id_key) if id_key else None,
            "reason": reason,
            "sourceDigest": record_digest(r),
        }
        if details:
            item["details"] = details
        result["exclusions"].append(item)

    for r, issues in zip(rows, errors, strict=True):
        if issues or (issues := _local_errors(r)):
            exclude(r, "invalid-record", issues)
            continue
        schema = r["schema"]
        stamp = _available(r)
        if stamp < start or stamp > end:
            exclude(r, "before-window" if stamp < start else "after-window")
            continue
        market = r["market"] if schema == DECISION else r if schema == QUOTE else None
        chain = r["cutoff"]["chainId"] if schema == DECISION else r.get("chainId")
        if chain is not None and chain != config["chainId"]:
            exclude(r, "wrong-chain")
            continue
        if market and market["poolId"].lower() != config["poolId"].lower():
            exclude(r, "wrong-pool")
            continue
        if (
            market
            and "clearinghouse" in config
            and market["clearinghouse"].lower() != config["clearinghouse"].lower()
        ):
            exclude(r, "wrong-clearinghouse")
            continue
        key = (schema, r[SCHEMAS[schema][0]])
        digest = record_digest(r)
        if digest in groups[key]:
            result["duplicateCount"] += 1
        groups[key][digest] = r

    for (schema, _), candidates in sorted(groups.items()):
        winners = _first_claims(candidates.values(), lambda r: r[SCHEMAS[schema][0]])
        for r in candidates.values():
            if id(r) in winners:
                result[SCHEMAS[schema][1]].append(r)
            else:
                exclude(r, "conflicting-id")

    proposals = [d for d in result["decisions"] if d["action"] == "propose-rebalance"]
    ids = _first_claims(result["decisions"], lambda d: d["requestId"])
    originals = _first_claims(
        (d for d in proposals if d["supersedesRequestId"] is None), lambda d: d["rootRequestId"]
    )
    children = _first_claims(proposals, lambda d: d["supersedesRequestId"])
    admitted = {}
    keep = []
    for d in sorted(
        result["decisions"],
        key=lambda d: (max(d["availableAt"], d["recordedAt"]), d["revision"], d["decisionId"]),
    ):
        if d["requestId"] and id(d) not in ids:
            exclude(d, "duplicate-request-id")
            continue
        if d["action"] != "propose-rebalance":
            keep.append(d)
            continue
        prev_id, root = d["supersedesRequestId"], d["rootRequestId"]
        if prev_id is None:
            if id(d) not in originals or d["revision"] != 0:
                exclude(d, "invalid-root-lineage")
                continue
        else:
            prev = admitted.get(prev_id)
            if (
                not prev
                or prev["rootRequestId"] != root
                or prev["revision"] >= d["revision"]
                or id(d) not in children
                or _objective(prev) != _objective(d)
            ):
                exclude(d, "invalid-revision")
                continue
        admitted[d["requestId"]] = d
        keep.append(d)
    result["decisions"] = keep
    observed_ids = {d["requestId"]: d for d in keep if d["requestId"]}
    for key, time_key in (("quotes", "availableAt"), ("lifecycle", "at")):
        retained = []
        sequence = {}
        events_at_sequence = _first_claims(result["lifecycle"], lambda e: (e["requestId"], e["sequence"]))
        for r in sorted(
            result[key], key=lambda r: (r[time_key], int(r.get("sequence", "0")), r[SCHEMAS[r["schema"]][0]])
        ):
            owner = observed_ids.get(r["requestId"])
            if owner is None:
                exclude(r, "unobserved-request")
                continue
            if r[time_key] < max(owner["availableAt"], owner["recordedAt"]):
                exclude(r, "before-request-availability")
                continue
            if key == "lifecycle":
                n = int(r["sequence"])
                if id(r) not in events_at_sequence or n <= sequence.get(r["requestId"], -1):
                    exclude(r, "invalid-event-sequence")
                    continue
                sequence[r["requestId"]] = n
            retained.append(r)
        result[key] = retained
    # These are candidates at their own availability time. A later terminal event
    # must never suppress an earlier routing turn. Replay replaces this candidate
    # set with requests that actually passed its as-of protocol checks for coverage.
    result["eligibleRequestIds"] = sorted(admitted)
    result["exclusions"].sort(key=lambda e: (e["reason"], e["sourceDigest"]))
    return result


def _ratio(value):
    return {"numerator": str(value.numerator), "denominator": str(value.denominator)}


def coverage_summary(frozen, fills):
    """Count each eligible objective once, at its earliest eligible decision's token1 mark."""
    by_request = {d["requestId"]: d for d in frozen["decisions"] if d["requestId"]}
    eligible = set(frozen["eligibleRequestIds"])
    events_by_request = defaultdict(list)
    for e in frozen["lifecycle"]:
        events_by_request[e["requestId"]].append(e)
    seen, filled_roots = {}, set()
    for fill in fills:
        rid = fill["requestId"]
        if rid not in eligible or rid in seen:
            raise ValueError("duplicate or ineligible fill")
        d = by_request[rid]
        if d["rootRequestId"] in filled_roots:
            raise ValueError("multiple executions of the same economic objective")
        if not uint_valid(fill["matchedInput"]) or not uint_valid(fill["residualInput"]):
            raise ValueError("invalid fill quantity")
        matched, residual = int(fill["matchedInput"]), int(fill["residualInput"])
        settled = [e for e in events_by_request[rid] if e["kind"] == "settled"]
        if not settled or (matched and all(e["mode"] != "paired" for e in settled)):
            raise ValueError("missing matching settlement lifecycle event")
        if matched + residual != int(d["intent"]["sellAmount"]):
            raise ValueError("fill disagrees with request")
        seen[rid] = (matched, residual)
        filled_roots.add(d["rootRequestId"])

    strata = {}
    for label in INPUTS:
        ds = [d for d in frozen["decisions"] if d["evidence"]["input"] == label]
        ps = [d for d in ds if d["action"] == "propose-rebalance"]
        roots = {}
        for d in sorted(ps, key=lambda d: (d["revision"], d["decisionId"])):
            if d["requestId"] in eligible:
                roots.setdefault(d["rootRequestId"], d)
        requested = [0, 0]
        matched = [0, 0]
        external = [0, 0]
        marks = {}
        requested_value = matched_value = external_value = Fraction(0)
        for root, d in roots.items():
            i = d["intent"]
            token = 0 if i["sellToken0"] else 1
            amount = int(i["sellAmount"])
            mark = Fraction(int(d["market"]["priceWad"]), WAD) if not token else Fraction(1)
            marks[root] = (token, mark)
            requested[token] += amount
            requested_value += mark * amount
        matched_roots = set()
        missing_fills = []
        for d in ps:
            rid, root = d["requestId"], d["rootRequestId"]
            if rid not in eligible:
                continue
            if rid not in seen:
                if any(e["kind"] == "settled" for e in events_by_request[rid]):
                    missing_fills.append(rid)
                continue
            m, r = seen[rid]
            token, mark = marks[root]
            matched[token] += m
            external[token] += r
            matched_value += m * mark
            external_value += r * mark
            if m:
                matched_roots.add(root)
        request_ids = {d["requestId"] for d in ds if d["requestId"]}
        events = [e for rid in request_ids for e in events_by_request[rid]]
        pairs = {
            tuple(sorted((e["requestId"], e["counterpartyRequestId"])))
            for e in events
            if e["kind"] == "pair-selected" and e.get("counterpartyRequestId")
        }
        kinds = Counter(e["kind"] for e in events)
        reasons = Counter(e["reasonCode"] for e in events if e.get("reasonCode"))
        versions = defaultdict(list)
        for d in ps:
            versions[d["rootRequestId"]].append(d)
        open_roots = set()
        for root in roots:
            latest = max(versions[root], key=lambda d: d["revision"])
            terminal = {e["kind"] for e in events_by_request[latest["requestId"]]}
            if (
                root not in filled_roots
                and not terminal.intersection(
                    {"settled", "cancelled", "expired", "superseded", "stale-epoch", "ineligible"}
                )
                and int(latest["intent"]["deadline"]) >= _millis(frozen["windowEnd"]) // 1000
            ):
                open_roots.add(root)
        strata[label] = {
            "decisions": len(ds),
            "observedRequestVersions": len(ps),
            "observedRoots": len(versions),
            "eligibleVersions": sum(d["requestId"] in eligible for d in ps),
            "eligibleRoots": len(roots),
            "matchedRoots": None if missing_fills else len(matched_roots),
            "revisions": sum(d["supersedesRequestId"] is not None for d in ps),
            "holds": sum(d["action"] == "hold" for d in ds),
            "insufficientData": sum(d["action"] == "insufficient-data" for d in ds),
            "requestedTokenAtoms": list(map(str, requested)),
            "matchedTokenAtoms": None if missing_fills else list(map(str, matched)),
            "externallyExecutedTokenAtoms": None if missing_fills else list(map(str, external)),
            "requestedQuoteAtoms": _ratio(requested_value),
            "matchedQuoteAtoms": None if missing_fills else _ratio(matched_value),
            "externallyExecutedQuoteAtoms": None if missing_fills else _ratio(external_value),
            "countCoverage": _ratio(Fraction(len(matched_roots), len(roots)))
            if roots and not missing_fills
            else None,
            "notionalCoverage": _ratio(matched_value / requested_value)
            if requested_value and not missing_fills
            else None,
            "missingSettlementQuantities": sorted(missing_fills),
            "selectedPairs": len(pairs),
            "singleSelections": kinds["single-selected"],
            "lifecycleCounts": dict(sorted(kinds.items())),
            "reasonCounts": dict(sorted(reasons.items())),
            "stillOpenRoots": len(open_roots),
            "censoredRootIds": sorted(open_roots),
        }
    return {
        "byInput": strata,
        "rawCount": frozen["rawCount"],
        "exactDuplicates": frozen["duplicateCount"],
        "exclusionCounts": dict(sorted(Counter(e["reason"] for e in frozen["exclusions"]).items())),
        "coverageUnit": "eligible economic root; token1 atoms at its first eligible decision mark",
        "eligibilityRule": "versions supplied by the caller after point-in-time eligibility checks; each root counted once",
    }
