"""Causal inventory replay over a frozen request universe. All model quantities are integer atoms."""

import copy
import hashlib
import json
import re
import subprocess
import heapq
from datetime import datetime, timezone
from fractions import Fraction
from math import ceil, isqrt
from pathlib import Path

from model.reference import Leg, WAD, match_legs


def canonical_bytes(value):
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode()


def digest(value):
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def millis(instant):
    delta = datetime.fromisoformat(instant.replace("Z", "+00:00")) - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return delta.days * 86400000 + delta.seconds * 1000 + delta.microseconds // 1000


def utc(ms):
    seconds, remainder = divmod(ms, 1000)
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{remainder:03}Z"


def amounts(pair):
    return {"token0": str(pair[0]), "token1": str(pair[1])}


def pair(obj):
    return [int(obj["token0"]), int(obj["token1"])]


def value(tokens, price):
    return Fraction(tokens[0] * price, WAD) + tokens[1]


def rational(number):
    f = Fraction(number)
    return {"numerator": str(f.numerator), "denominator": str(f.denominator)}


class Unavailable(Exception):
    """A branch cannot execute under its frozen constraints."""


def validate_model(model):
    from model.dataset import uint_valid

    def number(value, field, *, minimum=0, maximum=2**256 - 1):
        if not uint_valid(value) or not minimum <= int(value) <= maximum:
            raise ValueError(f"invalid model {field}: expected canonical integer in range")

    def basket(value, field):
        if not isinstance(value, dict) or set(value) != {"token0", "token1"}:
            raise ValueError(f"invalid model {field}: expected both token balances")
        for k, n in value.items():
            number(n, field + "." + k)

    if not isinstance(model, dict):
        raise ValueError("invalid model configuration")
    for field in ("maxWaitMs", "maxCostQuote", "minPairGainQuote"):
        number(model.get(field), field)
    number(model.get("submissionMarginMs", "1000"), "submissionMarginMs", minimum=1)
    number(model.get("markQuoteWad"), "markQuoteWad", minimum=1)
    for field in ("spreadBps", "poolFeeBps"):
        number(model.get(field), field, maximum=10000)
    if model.get("networkPayer", "operator") not in ("operator", "vault", "solver", "sponsor"):
        raise ValueError("invalid model networkPayer")
    if not re.fullmatch(r"0x[0-9A-Fa-f]{40}", str(model.get("solver"))) or int(model["solver"], 16) == 0:
        raise ValueError("invalid model solver address")
    for field in ("externalReserves", "solverInventory", "solverAllowance"):
        basket(model.get(field), field)
    for route in ("paired", "disabled", "single", "operator"):
        row = model.get("costs", {}).get(route)
        if not isinstance(row, dict) or set(row) != {"network", "delay", "other"}:
            raise ValueError(f"invalid model {route} cost assumptions")
        for field, n in row.items():
            if n is not None:
                number(n, route + "." + field)
    vaults = model.get("vaults", {})
    if not isinstance(vaults, dict) or len(vaults) != 2 or len({k.lower() for k in vaults}) != 2:
        raise ValueError("expected two distinct model vaults")
    for address, info in vaults.items():
        if not re.fullmatch(r"0x[0-9A-Fa-f]{40}", address) or not re.fullmatch(
            r"0x[0-9A-Fa-f]{64}", str(info.get("policyHash"))
        ):
            raise ValueError("invalid model vault identity")
        for field in ("assets", "nativeReserves"):
            basket(info.get(field), field)
        for field in ("positionEpoch", "remainingBudgetQuote"):
            number(info.get(field), field)
        if "lastRebalanceAt" in info:
            number(info["lastRebalanceAt"], "lastRebalanceAt")


class World:
    """Full-range constant-product approximation. Fees accrue separately from active liquidity."""

    def __init__(self, model):
        self.model = model
        self.idle, self.principal, self.fees, self.epoch, self.budget = {}, {}, {}, {}, {}
        self.principal["outside"] = pair(model["externalReserves"])
        self.fees["outside"] = [0, 0]
        for address, info in model["vaults"].items():
            vault = address.lower()
            p = self.principal[vault] = pair(info["nativeReserves"])
            self.idle[vault] = [a - b for a, b in zip(pair(info["assets"]), p)]
            if min(*p, *self.idle[vault]) < 0:
                raise ValueError("negative opening vault balance")
            self.fees[vault] = [0, 0]
            self.epoch[vault] = int(info["positionEpoch"])
            self.budget[vault] = int(info["remainingBudgetQuote"])
        self.last = {v: int(model["vaults"][v].get("lastRebalanceAt", "0")) for v in self.idle}
        self.unknown = set()
        self.solver = pair(model["solverInventory"])
        self.allowance = pair(model["solverAllowance"])
        self.nonces = set()

    def snapshot(self):
        return {
            "vaults": {
                v: {
                    "idle": amounts(self.idle[v]),
                    "principal": amounts(self.principal[v]),
                    "accruedFees": amounts(self.fees[v]),
                    "positionEpoch": str(self.epoch[v]),
                    "lastRebalanceAt": str(self.last[v]),
                    "remainingBudgetQuote": str(self.budget[v]),
                }
                for v in self.idle
            },
            "outsidePrincipal": amounts(self.principal["outside"]),
            "outsideFees": amounts(self.fees["outside"]),
            "solverInventory": amounts(self.solver),
            "solverAllowance": amounts(self.allowance),
            "unknownState": sorted(self.unknown),
            "consumedNonces": sorted([list(n) for n in self.nonces]),
        }

    def assets(self, vault):
        return [
            sum(x[i] for x in (self.idle[vault], self.principal[vault], self.fees[vault])) for i in range(2)
        ]

    def withdraw(self, vault):
        self.idle[vault] = self.assets(vault)
        self.principal[vault] = [0, 0]
        self.fees[vault] = [0, 0]

    def reserves(self):
        return [sum(p[i] for p in self.principal.values()) for i in range(2)]

    def install(self, vault, minimum):
        # Deposit a balanced replacement sleeve; surplus remains in idle inventory.
        r = self.reserves()
        if not all(r):
            r = [WAD, int(self.model["markQuoteWad"])]
        idle = self.idle[vault]
        a = min(idle[0], idle[1] * r[0] // r[1])
        installed = [a, a * r[1] // r[0]]
        if not all(installed) or isqrt(installed[0] * installed[1]) < minimum:
            raise Unavailable("model-liquidity-floor")
        self.principal[vault] = installed
        self.idle[vault] = [x - y for x, y in zip(idle, installed)]

    def native_swap(self, sell_index, sold):
        # Distribute input principal, output principal and fee separately. Cumulative integer shares conserve atoms.
        r = self.reserves()
        if not r[0] or not r[1] or not sold:
            raise Unavailable("no-native-routing-liquidity")
        buy_index = 1 - sell_index
        fee = ceil(Fraction(sold * int(self.model["poolFeeBps"]), 10000))
        net = sold - fee
        buy = net * r[buy_index] // (r[sell_index] + net)
        if buy <= 0:
            raise Unavailable("empty-native-output")
        owners = sorted(k for k, v in self.principal.items() if v[sell_index] or v[buy_index])
        original_weights = {k: self.principal[k][:] for k in owners}
        for index, delta, ledger in (
            (sell_index, net, self.principal),
            (buy_index, -buy, self.principal),
            (sell_index, fee, self.fees),
        ):
            weights = [original_weights[k][index] for k in owners]
            total, cumulative, previous = sum(weights), 0, 0
            for owner, weight in zip(owners, weights):
                cumulative += weight
                share = abs(delta) * cumulative // total
                ledger[owner][index] += (share - previous) * (1 if delta >= 0 else -1)
                previous = share
        return buy

    def check(self, request, now):
        i = request["intent"]
        vault = i["vault"].lower()
        if vault in self.unknown:
            raise Unavailable("missing-post-event-state")
        if vault not in self.epoch:
            raise Unavailable("unregistered-vault")
        info = self.model["vaults"][vault]
        if i["policyHash"].lower() != info["policyHash"].lower():
            raise Unavailable("wrong-policy")
        if int(i["positionEpoch"]) != self.epoch[vault]:
            raise Unavailable("stale-epoch")
        if (vault, i["nonce"]) in self.nonces:
            raise Unavailable("nonce-consumed")
        price = int(request["market"]["priceWad"])
        if not int(i["minPriceWad"]) <= price <= int(i["maxPriceWad"]):
            raise Unavailable("reference-outside-band")
        if now < int(i["validAfter"]) * 1000 or now // 1000 > int(i["deadline"]):
            raise Unavailable("execution-window")
        if self.assets(vault)[0 if i["sellToken0"] else 1] < int(i["sellAmount"]):
            raise Unavailable("insufficient-vault-inventory")
        spacing = request["market"]["tickSpacing"]
        if i["lower"] % spacing or i["upper"] % spacing or not -887272 <= i["lower"] < i["upper"] <= 887272:
            raise Unavailable("invalid-range")
        p = info.get("policy")
        if not p:
            raise Unavailable("missing-vault-policy")
        if p:
            if now // 1000 < self.last[vault] + int(p["minRebalanceInterval"]):
                raise Unavailable("rebalance-cooldown")
            width = i["upper"] - i["lower"]
            if not int(p["minWidth"]) <= width <= int(p["maxWidth"]) or abs(
                i["lower"] + i["upper"] - 2 * request["market"]["referenceTick"]
            ) > 2 * int(p["maxCenterDeviation"]):
                raise Unavailable("mandate-range")
            if (
                now > int(p["expiry"]) * 1000
                or now - int(request["market"]["oracleUpdatedAt"]) * 1000 > int(p["oracleMaxAge"]) * 1000
            ):
                raise Unavailable("expired-mandate-or-reference")


def decision_time(request):
    return max(millis(request[k]) for k in ("readyAt", "availableAt", "recordedAt"))


def quote_digest_table(requests):
    if not requests:
        return {}
    # Use the deployed SDK's exact EIP-712 encoding, never SHA3 in place of Ethereum Keccak.
    script = Path(__file__).with_name("intent-digests.ts")
    proc = subprocess.run(
        ["bun", str(script)], input=canonical_bytes(requests), capture_output=True, check=True
    )
    return json.loads(proc.stdout)


def bound_quotes(request, quotes, hashes, scope, now, sold, peer=None):
    i, market = request["intent"], request["market"]
    sell, buy = ("currency0", "currency1") if i["sellToken0"] else ("currency1", "currency0")
    for q in quotes:
        if q["requestId"] != request["requestId"] or q["scope"] != scope or q["basis"] != "firm":
            continue
        # The request (and any available peer) authenticates its own modelled block anchors.
        # A later quote must still reference an independently admitted snapshot.
        anchors = [market["block"], request["cutoff"]]
        if peer is not None and decision_time(peer) <= now:
            anchors.extend([peer["market"]["block"], peer["cutoff"]])
        if q["asOf"] not in anchors:
            continue
        if (
            millis(q["availableAt"]) > now
            or millis(q["expiresAt"]) <= now
            or int(q["asOf"]["timestamp"]) * 1000 > now
            or q["asOf"]["chainId"] != market["block"]["chainId"]
        ):
            continue
        if (
            q["poolId"].lower() != i["poolId"].lower()
            or q["clearinghouse"].lower() != market["clearinghouse"].lower()
            or q["chainId"] != market["block"]["chainId"]
            or q["intentDigest"].lower() != hashes.get(request["requestId"])
            or q["sellToken"].lower() != market[sell]["address"].lower()
            or q["buyToken"].lower() != market[buy]["address"].lower()
            or int(q["sellAmount"]) != sold
        ):
            continue
        expected_peer = hashes.get(peer["requestId"]) if peer else None
        if (q.get("counterpartyIntentDigest") or "").lower() != (expected_peer or ""):
            continue
        if scope == "paired-residual" and q["referencePriceWad"] != market["priceWad"]:
            continue
        if scope != "operator-alternative":
            funding = q.get("fundingCheckBlock")
            if (
                not funding
                or q["fundingCheck"] == "none"
                or funding["chainId"] != q["chainId"]
                or int(funding["timestamp"]) * 1000 > now
                or funding != q["asOf"]
            ):
                continue
        yield q


def cost_amounts(model, route, embedded=False):
    c = model["costs"][route]
    return {
        k: (0 if k == "network" and embedded else None if c[k] is None else int(c[k]))
        for k in ("network", "delay", "other")
    }


def cost_total(model, route, embedded=False):
    costs = cost_amounts(model, route, embedded)
    if model.get("networkPayer", "operator") in ("solver", "sponsor"):
        costs["network"] = 0
    return None if None in costs.values() else sum(costs.values())


def fixed_quote(sold, sell0, price, spread):
    n, d = (price, WAD) if sell0 else (WAD, price)
    return sold * n * (10000 - spread) // (d * 10000)


def fill_branch(opening, requests, mode, times, quotes, hashes, allow_native=True):
    world = copy.deepcopy(opening)
    model = world.model
    if mode in ("paired", "disabled"):
        for request in requests:
            world.check(request, times[request["requestId"]])
            world.withdraw(request["intent"]["vault"].lower())
    matches = [(0, 0)] * len(requests)
    if mode == "paired":
        if (
            len(requests) != 2
            or requests[0]["intent"]["vault"].lower() == requests[1]["intent"]["vault"].lower()
        ):
            raise Unavailable("distinct-vaults-required")
        a, b = (r["intent"] for r in requests)
        if a["sellToken0"] == b["sellToken0"]:
            raise Unavailable("same-direction")
        price = int(requests[0]["market"]["priceWad"])
        if (
            int(requests[1]["market"]["priceWad"]) != price
            or max(int(i["minPriceWad"]) for i in (a, b)) != price
            or min(int(i["maxPriceWad"]) for i in (a, b)) != price
        ):
            raise Unavailable("incompatible-reference-band")
        legs = tuple(Leg(i["sellToken0"], int(i["sellAmount"])) for i in (a, b))
        matches = [(m.matched_input, m.cross_output) for m in match_legs(legs, price)]
        if not matches[0][0]:
            raise Unavailable("empty-cross")
    results = {}
    # Solvers fund all gross outputs from their inventory even if they receive sale proceeds later.
    start_solver = world.solver[:]
    gross_debits = [0, 0]
    for n, request in enumerate(requests):
        identifier, i, market = request["requestId"], request["intent"], request["market"]
        vault, now = i["vault"].lower(), times[identifier]
        price = int(market["priceWad"])
        if mode not in ("paired", "disabled"):
            world.check(request, now)
            world.withdraw(vault)
        sold = int(i["sellAmount"])
        s = 0 if i["sellToken0"] else 1
        b = 1 - s
        ms, mb = matches[n]
        residual = sold - ms
        options = []
        synthetic = request["evidence"]["input"] == "synthetic"
        default_route = mode if mode in ("paired", "disabled") else "single"

        def offer(route, name, buy, fee=0, embedded=False, native=None):
            cost = cost_total(model, route, embedded)
            if (
                (residual == 0) != (buy == 0)
                or buy + mb < int(i["minBuyAmount"])
                or fee > int(i["maxExplicitFeeQuote"])
            ):
                return
            sell_rate, buy_rate = (Fraction(price, WAD), 1) if s == 0 else (1, Fraction(price, WAD))
            charged = (
                sum(max(0, ceil(a * sell_rate) - int(z * buy_rate)) for a, z in ((ms, mb), (residual, buy)))
                + fee
            )
            if charged > min(int(i["maxActionCostQuote"]), world.budget[vault]):
                return
            policy = model["vaults"][vault].get("policy")
            if (
                policy
                and charged
                > int(value(world.assets(vault), price)) * int(policy["maxActionCostBps"]) // 10000
            ):
                return
            if route not in ("operator",) and (
                buy > world.allowance[b]
                or (buy + gross_debits[b] if mode in ("paired", "disabled") else buy)
                > (start_solver[b] if mode in ("paired", "disabled") else world.solver[b])
            ):
                return
            all_in = (sold * sell_rate - (buy + mb) * buy_rate + fee + cost) if cost is not None else None
            if all_in is not None and all_in > int(model["maxCostQuote"]):
                return
            options.append((all_in, name, route, buy, fee, charged, embedded, native))

        if synthetic:
            offer(
                default_route,
                "synthetic-solver",
                fixed_quote(residual, s == 0, price, int(model["spreadBps"])),
            )
        scope = "paired-residual" if mode == "paired" else "single-full-input"
        peer = requests[1 - n] if mode == "paired" else None
        for q in bound_quotes(
            request, quotes if mode != "disabled" else [], hashes, scope, now, residual, peer
        ):
            if (q["solver"] or "").lower() == model["solver"].lower():
                offer(
                    default_route,
                    q["quoteId"],
                    int(q["buyAmountGross"]),
                    int(q["explicitFeeQuote"]),
                    q["includesNetworkCost"],
                )
        if mode == "independent":
            for q in bound_quotes(request, quotes, hashes, "operator-alternative", now, residual):
                offer(
                    "operator",
                    q["quoteId"],
                    int(q["buyAmountGross"]),
                    int(q["explicitFeeQuote"]),
                    q["includesNetworkCost"],
                )
            if synthetic and allow_native and residual:
                native = copy.deepcopy(world)
                try:
                    buy = native.native_swap(s, residual)
                except Unavailable:
                    pass
                else:
                    offer("operator", "model-native-route", buy, native=native)
        if not options:
            raise Unavailable("no-qualified-funded-fill")
        known = [o for o in options if o[0] is not None]
        chosen = min(known or options, key=lambda o: (o[0] or 0, o[1]))
        all_in, quote_id, route, buy, fee, charged, embedded, native = chosen
        if native:
            world = native
        if route != "operator":
            world.solver[b] -= buy
            world.allowance[b] -= buy
            gross_debits[b] += buy
            world.solver[s] += residual
            world.solver[1] += fee
        world.idle[vault][s] -= sold
        world.idle[vault][b] += buy + mb
        world.idle[vault][1] -= fee
        if min(world.idle[vault]) < 0:
            raise Unavailable("insufficient-fee-inventory")
        world.budget[vault] -= charged
        world.last[vault] = now // 1000
        world.epoch[vault] += 1
        world.nonces.add((vault, i["nonce"]))
        if mode not in ("paired", "disabled"):
            world.install(vault, int(i["minLiquidity"]))
        results[identifier] = {
            "route": route,
            "quoteId": quote_id,
            "fee": fee,
            "charge": charged,
            "included": embedded,
            "matched": ms,
            "residual": residual,
            "buy": buy,
            "allIn": all_in,
            "unknownAlternative": any(o[0] is None for o in options),
        }
    if mode in ("paired", "disabled"):
        for r in requests:
            world.install(r["intent"]["vault"].lower(), int(r["intent"]["minLiquidity"]))
    for r in requests:
        v = r["intent"]["vault"].lower()
        p = model["vaults"][v]["policy"]
        mark = int(r["market"]["priceWad"])
        a = world.assets(v)
        total = int(value(a, mark))
        base = a[0] * mark // WAD
        if (
            not total
            or int(value(world.idle[v], mark)) * 10000 > total * int(p["maxIdleBps"])
            or not total * int(p["minBaseValueBps"]) <= base * 10000 <= total * int(p["maxBaseValueBps"])
        ):
            raise Unavailable("model-inventory-allocation")
    return world, results


def independent_branch(opening, requests, cutoff, quotes, hashes):
    """Each manager takes its best known executable offer at its own first feasible instant."""
    times = {decision_time(r) for r in requests} | {cutoff}
    ids = {r["requestId"] for r in requests}
    times.update(millis(q["availableAt"]) for q in quotes if q["requestId"] in ids)
    times.update(int(r["intent"]["validAfter"]) * 1000 for r in requests)
    world = copy.deepcopy(opening)
    order, fills, clocks = [], {}, {}
    requests = sorted(requests, key=lambda r: (decision_time(r), r["requestId"]))
    for t in sorted(t for t in times if t <= cutoff):
        for r in requests:
            rid = r["requestId"]
            if rid in fills or t < decision_time(r):
                continue
            try:
                changed, fill = fill_branch(world, [r], "independent", {rid: t}, quotes, hashes)
            except Unavailable:
                continue
            world = changed
            order.append(r)
            fills.update(fill)
            clocks[rid] = t
    if len(order) != len(requests):
        raise Unavailable("no-feasible-independent-execution")
    return world, fills, order, clocks


def build_replay(records, config, *, output_prefix="research/results/"):
    from collections import Counter, defaultdict
    from model.comparison import compare_vault_outcomes
    from model.dataset import artifact_valid, coverage_summary, freeze_dataset

    frozen = freeze_dataset(records, config)
    validate_model(config["model"])
    base_model = copy.deepcopy(config["model"])
    model = base_model
    model["vaults"] = {k.lower(): v for k, v in model["vaults"].items()}
    artifacts, evaluations, lifecycle, fills = {}, [], [], []
    missing = set()

    def save(name, body):
        path = output_prefix.rstrip("/") + "/" + name + ".json"
        artifacts[path] = copy.deepcopy(body)
        return {"pathOrUri": path, "sha256": digest(body)}

    config_ref = save("study-config", config)
    requests_ref = save("all-requests", records)
    source_ref = config["sourceManifest"]
    reasons = Counter()
    eligible = set()
    proposals = {d["requestId"]: d for d in frozen["decisions"] if d["action"] == "propose-rebalance"}
    hashes = quote_digest_table(list(proposals.values())) if frozen["quotes"] else {}
    end = millis(config["windowEnd"])
    combinations = defaultdict(set)
    accepted = defaultdict(set)
    index = 0

    def event(request, t, kind, reason=None, mode=None, peer=None, proof=None):
        if reason:
            reasons[reason] += 1
        rid = request["requestId"]
        lifecycle.append(
            {
                "schema": "vennor.request-event.v1",
                "eventId": f"model:{len(lifecycle)}:{rid}",
                "sequence": "0",
                "at": utc(t),
                "requestId": rid,
                "kind": kind,
                "mode": mode,
                "counterpartyRequestId": peer,
                "txHash": None,
                "reasonCode": reason,
                "artifacts": [proof or config_ref],
            }
        )

    def cost_lines(result):
        route, embedded = result["route"], result["included"]
        costs = cost_amounts(model, route, embedded)
        costs["solver"] = result["fee"]
        return [
            {
                "kind": k,
                "amountQuote": rational(n),
                "payer": model.get("networkPayer", "operator")
                if k == "network"
                else "vault"
                if k == "solver"
                else "operator",
                "representation": "embedded-in-assets"
                if k == "solver" or k == "network" and embedded
                else "additional",
                "basis": "modelled",
                "scope": f"{route}/per-participating-vault/{k}",
                "artifact": config_ref,
            }
            for k, n in costs.items()
            if n is not None
        ]

    def summarize_branch(world, results):
        return {
            "state": world.snapshot(),
            "fills": {
                rid: {
                    k: (rational(x) if isinstance(x, Fraction) else str(x) if type(x) is int else x)
                    for k, x in item.items()
                }
                for rid, item in results.items()
            },
        }

    def evaluate(opening, selected, result, requests, mode, now, initial_at_ready):
        nonlocal index
        index += 1
        group = f"branches/{index:04d}"
        ordered = sorted(requests, key=lambda r: (decision_time(r), r["requestId"]))
        ids = [r["requestId"] for r in requests]
        common = save(group + "-opening", opening.snapshot())
        selected_ref = save(group + "-selected", summarize_branch(selected, result))
        cutoff = max((r["cutoff"] for r in requests), key=lambda b: (int(b["number"]), int(b["timestamp"])))
        market = max((r["market"] for r in requests), key=lambda m: int(m["block"]["number"]))
        evaluation = {
            "schema": "vennor.evaluation.v1",
            "evaluationId": f"{config['studyId']}-{index:04d}",
            "requestIds": ids,
            "selectedMode": mode,
            "decisionCutoff": cutoff,
            "market": market,
            "sourceManifest": source_ref,
            "evaluationConfig": config_ref,
            "allRequestsDataset": requests_ref,
            "comparisons": [],
        }
        evaluations.append(evaluation)

        def outcome(r, state, when, proof):
            rid = r["requestId"]
            v = r["intent"]["vault"].lower()
            return {
                "requestId": rid,
                "vault": r["intent"]["vault"],
                "objectiveDigest": "0x" + digest(r["intent"]),
                "initialState": common,
                "evaluationAt": utc(now),
                "markQuoteWad": model["markQuoteWad"],
                "readyAt": utc(decision_time(r)),
                "executedAt": utc(when),
                "operatorLimitsPassed": True,
                "assetsAfter": amounts(state.assets(v)),
                "assetComponents": {
                    "idle": amounts(state.idle[v]),
                    "principal": amounts(state.principal[v]),
                    "accruedFees": amounts(state.fees[v]),
                },
                "evidence": {
                    "input": r["evidence"]["input"],
                    "execution": "model",
                    "review": "none",
                    "artifacts": [proof, config_ref],
                },
            }

        attempts = (["disabled"] if mode == "paired" else []) + ["independent"]
        for attempt in attempts:
            times = {r["requestId"]: now if attempt == "disabled" else decision_time(r) for r in requests}
            branch_order = ordered if attempt == "independent" else requests
            try:
                if attempt == "independent":
                    other, other_result, branch_order, times = independent_branch(
                        opening, requests, now, frozen["quotes"], hashes
                    )
                else:
                    other, other_result = fill_branch(
                        opening, branch_order, attempt, times, frozen["quotes"], hashes
                    )
            except Unavailable as exc:
                missing.add(f"{evaluation['evaluationId']}:{attempt}:{exc}")
                continue
            branch_ref = save(group + "-" + attempt, summarize_branch(other, other_result))
            for r in requests:
                rid = r["requestId"]
                a = outcome(r, selected, now, selected_ref)
                a.update(
                    matchedInput=str(result[rid]["matched"]),
                    residualInput=str(result[rid]["residual"]),
                    includesNetworkCost=result[rid]["included"],
                )
                b = outcome(r, other, times[rid], branch_ref)
                basis = (
                    "cross-disabled-batch"
                    if attempt == "disabled"
                    else "operator-current"
                    if other_result[rid]["route"] == "operator"
                    else "single-rfq"
                )
                b.update(
                    baseline=basis,
                    alternativeInputs=branch_ref,
                    alternativeOrder=[p["requestId"] for p in branch_order],
                    includesNetworkCost=other_result[rid]["included"],
                )
                absent = []
                if attempt == "disabled" and (
                    result[rid]["quoteId"] != "synthetic-solver"
                    or other_result[rid]["quoteId"] != "synthetic-solver"
                ):
                    absent.append("no-equivalent-disabled-provider-pricing")
                if (
                    attempt == "independent"
                    and initial_at_ready.get(ordered[0]["requestId"]) != common["sha256"]
                ):
                    absent.append("intervening-vault-state-before-branch")
                if result[rid]["unknownAlternative"] or other_result[rid]["unknownAlternative"]:
                    absent.append("unpriced-contemporaneous-alternative")
                costs = {
                    "vennor": cost_lines(result[rid]),
                    "alternative": cost_lines(other_result[rid]),
                    "gasScope": "model",
                    "gasAllocationRule": "Predeclared per-leg quote-atom charge, payer "
                    + model.get("networkPayer", "operator"),
                    "missingComponents": absent,
                }
                comparison = compare_vault_outcomes(a, b, costs)
                evaluation["comparisons"].append(comparison)
                missing.update(comparison["missingComponents"])
            if attempt == "independent" and len(branch_order) == 2:
                reverse = branch_order[::-1]
                # The formerly early request waits; neither fill can execute before its own readiness.
                reverse_times = {r["requestId"]: max(times.values()) for r in reverse}
                try:
                    alt, info = fill_branch(
                        opening, reverse, attempt, reverse_times, frozen["quotes"], hashes
                    )
                    reverse_inputs = {
                        "order": [r["requestId"] for r in reverse],
                        "executedAt": {k: utc(v) for k, v in reverse_times.items()},
                        **summarize_branch(alt, info),
                    }
                except Unavailable as exc:
                    reverse_inputs = {"order": [r["requestId"] for r in reverse], "unavailable": str(exc)}
                save(group + "-independent-reverse", reverse_inputs)
        return selected_ref

    def wait_end(r):
        return min(
            decision_time(r) + min(int(model["maxWaitMs"]), int(r["maxMatchWaitMs"])),
            int(r["intent"]["deadline"]) * 1000 - int(model.get("submissionMarginMs", "1000")) - 1,
        )

    strata = defaultdict(list)
    for r in proposals.values():
        strata[r["evidence"]["input"]].append(r)
    for label, stream in sorted(strata.items()):
        model = base_model
        if label != "synthetic":
            observed = config.get("strataModels", {}).get(label, {})
            supplied = observed.get("model")
            source = observed.get("source")
            if (
                not isinstance(supplied, dict)
                or not artifact_valid(source)
                or source["sha256"] != digest(supplied)
                or observed.get("input") != label
                or not observed.get("availableAt")
                or millis(observed["availableAt"]) > millis(config["windowStart"])
            ):
                reason = "missing-provenance-specific-opening-and-costs"
                missing.add(label + ":" + reason)
                for r in stream:
                    event(r, decision_time(r), "incompatible", reason)
                    index += 1
                    evaluations.append(
                        {
                            "schema": "vennor.evaluation.v1",
                            "evaluationId": f"{config['studyId']}-{index:04d}",
                            "requestIds": [r["requestId"]],
                            "selectedMode": "not-executed",
                            "market": r["market"],
                            "decisionCutoff": r["cutoff"],
                            "sourceManifest": source_ref,
                            "evaluationConfig": config_ref,
                            "allRequestsDataset": requests_ref,
                            "comparisons": [],
                        }
                    )
                lifecycle.extend(
                    copy.deepcopy(e)
                    for e in frozen["lifecycle"]
                    if e["requestId"] in {r["requestId"] for r in stream}
                )
                continue
            validate_model(supplied)
            model = copy.deepcopy(supplied)
            model["vaults"] = {v.lower(): p for v, p in model["vaults"].items()}
        world = World(model)
        waiting, ready_snapshot, terminal, used_roots, recorded_reasons = {}, {}, set(), set(), set()
        times = {end}
        for r in stream:
            times.update(
                [
                    decision_time(r),
                    max(millis(r["availableAt"]), millis(r["recordedAt"])),
                    wait_end(r),
                    int(r["intent"]["validAfter"]) * 1000,
                    (int(r["intent"]["deadline"]) + 1) * 1000,
                ]
            )
        ids = {r["requestId"] for r in stream}
        raw_events = [e for e in frozen["lifecycle"] if e["requestId"] in ids]
        times.update(millis(e["at"]) for e in raw_events)
        times.update(millis(q["availableAt"]) for q in frozen["quotes"] if q["requestId"] in ids)

        def failed(r, t, why, peer=None):
            key = (r["requestId"], why, peer)
            if key not in recorded_reasons:
                event(r, t, "incompatible", why, peer=peer)
                recorded_reasons.add(key)

        clock = [x for x in times if millis(config["windowStart"]) <= x <= end]
        heapq.heapify(clock)

        def wake(when, now):
            if now < when <= end and when not in times:
                heapq.heappush(clock, when)
                times.add(when)

        while clock:
            t = heapq.heappop(clock)
            for e in raw_events:
                rid = e["requestId"]
                if millis(e["at"]) != t or rid in terminal:
                    continue
                lifecycle.append(copy.deepcopy(e))
                if e["kind"] in (
                    "cancelled",
                    "superseded",
                    "stale-epoch",
                    "settled",
                    "expired",
                    "ineligible",
                ):
                    if e["kind"] == "settled":
                        world.unknown.update(
                            world.idle
                        )  # An unexplained external fill can alter both native entitlements.
                    if e["kind"] == "cancelled" and e.get("txHash"):
                        i = proposals[rid]["intent"]
                        world.nonces.add((i["vault"].lower(), i["nonce"]))
                    terminal.add(rid)
                    waiting.pop(rid, None)
            for r in stream:
                rid = r["requestId"]
                if (
                    r.get("supersedesRequestId")
                    and max(millis(r["availableAt"]), millis(r["recordedAt"])) == t
                ):
                    old = r["supersedesRequestId"]
                    if old in ids and old not in terminal:
                        terminal.add(old)
                        waiting.pop(old, None)
                        event(proposals[old], t, "superseded", "authorization-revised")
                if rid in terminal or decision_time(r) != t:
                    continue
                if r["rootRequestId"] in used_roots:
                    terminal.add(rid)
                    event(r, t, "superseded", "objective-already-settled")
                    continue
                waiting[rid] = r
                ready_snapshot[rid] = digest(world.snapshot())

            current_ids = set()
            for rid, r in list(waiting.items()):
                try:
                    world.check(r, t)
                except Unavailable as exc:
                    if str(exc) == "execution-window" and t < int(r["intent"]["validAfter"]) * 1000:
                        continue
                    if str(exc) == "rebalance-cooldown":
                        v = r["intent"]["vault"].lower()
                        wake(
                            1000
                            * (world.last[v] + int(model["vaults"][v]["policy"]["minRebalanceInterval"])),
                            t,
                        )
                        continue
                    kind = (
                        "expired"
                        if str(exc) == "execution-window"
                        else "stale-epoch"
                        if str(exc) == "stale-epoch"
                        else "incompatible"
                    )
                    event(r, t, kind, str(exc))
                    terminal.add(rid)
                    waiting.pop(rid)
                else:
                    current_ids.add(rid)
                    if rid not in eligible:
                        eligible.add(rid)
                        event(r, t, "eligible")
                        event(r, t, "quote-requested", "model-routing-turn")
            for r in sorted(list(waiting.values()), key=lambda x: (decision_time(x), x["requestId"])):
                rid = r["requestId"]
                if rid not in waiting or rid not in current_ids:
                    continue
                margin = int(model.get("submissionMarginMs", "1000"))
                if t + margin >= int(r["intent"]["deadline"]) * 1000:
                    failed(r, t, "insufficient-submission-window")
                    continue
                peers = sorted(
                    (p for p in waiting.values() if p["requestId"] != rid and p["requestId"] in current_ids),
                    key=lambda p: (decision_time(p), p["requestId"]),
                )
                chosen = None
                for p in peers:
                    pid = p["requestId"]
                    if t >= wait_end(r) or t >= wait_end(p):
                        continue
                    both = [r, p]
                    pairkey = tuple(sorted((rid, pid)))
                    left, right = r["intent"], p["intent"]
                    mark = int(r["market"]["priceWad"])
                    if (
                        left["vault"].lower() != right["vault"].lower()
                        and r["rootRequestId"] != p["rootRequestId"]
                        and left["sellToken0"] != right["sellToken0"]
                        and int(p["market"]["priceWad"]) == mark
                        and max(int(i["minPriceWad"]) for i in (left, right))
                        == mark
                        == min(int(i["maxPriceWad"]) for i in (left, right))
                    ):
                        combinations[label].add(pairkey)
                    try:
                        after, res = fill_branch(
                            world, both, "paired", {rid: t, pid: t}, frozen["quotes"], hashes
                        )
                        ordered = sorted(both, key=lambda leg: (decision_time(leg), leg["requestId"]))
                        if ready_snapshot[ordered[0]["requestId"]] != digest(world.snapshot()):
                            raise Unavailable("intervening-vault-state-before-branch")
                        independent, alt, _, _ = independent_branch(
                            world, ordered, t, frozen["quotes"], hashes
                        )
                        for leg in both:
                            k = leg["requestId"]
                            a, b = res[k], alt[k]
                            if (
                                a["unknownAlternative"]
                                or b["unknownAlternative"]
                                or a["allIn"] is None
                                or b["allIn"] is None
                            ):
                                raise Unavailable("missing-comparison-cost")
                            v = leg["intent"]["vault"].lower()
                            price = int(leg["market"]["priceWad"])
                            gain = (
                                value(after.assets(v), price)
                                - value(independent.assets(v), price)
                                - cost_total(model, a["route"], a["included"])
                                + cost_total(model, b["route"], b["included"])
                            )
                            if gain < int(model["minPairGainQuote"]):
                                raise Unavailable("insufficient-per-vault-benefit")
                    except Unavailable as exc:
                        failed(r, t, str(exc), pid)
                        failed(p, t, str(exc), rid)
                    else:
                        accepted[label].add(pairkey)
                        chosen = both, "paired", after, res
                        break
                if chosen is None and (peers or t >= wait_end(r)):
                    if not peers and t >= wait_end(r):
                        failed(r, t, "no-counterpart-at-wait-limit")
                    try:
                        after, res = fill_branch(world, [r], "single", {rid: t}, frozen["quotes"], hashes)
                        _, alt = fill_branch(world, [r], "independent", {rid: t}, frozen["quotes"], hashes)
                        if (
                            res[rid]["allIn"] is None
                            or alt[rid]["allIn"] is None
                            or alt[rid]["unknownAlternative"]
                        ):
                            raise Unavailable("missing-comparison-cost")
                        if res[rid]["allIn"] > alt[rid]["allIn"]:
                            raise Unavailable("operator-alternative-preferred")
                    except Unavailable as exc:
                        failed(r, t, str(exc))
                    else:
                        chosen = [r], "single", after, res
                if chosen:
                    legs, mode, after, res = chosen
                    proof = evaluate(world, after, res, legs, mode, t, ready_snapshot)
                    world = after
                    for i, leg in enumerate(legs):
                        k = leg["requestId"]
                        peer = legs[1 - i]["requestId"] if mode == "paired" else None
                        for kind in (
                            "quoted",
                            "pair-selected" if peer else "single-selected",
                            "submitted",
                            "settled",
                        ):
                            event(leg, t, kind, "modelled-" + kind, mode, peer, proof)
                        terminal.add(k)
                        waiting.pop(k, None)
                        used_roots.add(leg["rootRequestId"])
                        fills.append(
                            {
                                "requestId": k,
                                "matchedInput": str(res[k]["matched"]),
                                "residualInput": str(res[k]["residual"]),
                            }
                        )
        # Each nonexecution stays visible alongside its lifecycle and denominator.
        for r in stream:
            rid = r["requestId"]
            if any(f["requestId"] == rid for f in fills):
                continue
            index += 1
            evaluations.append(
                {
                    "schema": "vennor.evaluation.v1",
                    "evaluationId": f"{config['studyId']}-{index:04d}",
                    "requestIds": [rid],
                    "selectedMode": "not-executed",
                    "market": r["market"],
                    "decisionCutoff": r["cutoff"],
                    "sourceManifest": source_ref,
                    "evaluationConfig": config_ref,
                    "allRequestsDataset": requests_ref,
                    "comparisons": [],
                }
            )
    seq = Counter()
    lifecycle.sort(key=lambda e: e["at"])
    for e in lifecycle:
        rid = e["requestId"]
        e["sequence"] = str(seq[rid])
        seq[rid] += 1
    summary = coverage_summary(
        {**frozen, "eligibleRequestIds": sorted(eligible), "lifecycle": lifecycle}, fills
    )
    summary["observedLifecycle"] = save("observed-lifecycle", frozen["lifecycle"])
    summary["perVaultOutcomes"] = [
        {
            "evaluationId": e["evaluationId"],
            "requestId": c["requestId"],
            "vault": c["vault"],
            "baseline": c["baseline"],
            "netGainQuote": c["netGainQuote"],
            "missing": c["missingComponents"],
            "readyToSelectionMs": c["elapsedWaitMs"],
            "selectionToSubmissionMs": "0",
            "submissionToInclusionMs": "0",
        }
        for e in evaluations
        for c in e["comparisons"]
    ]
    summary["timingBasis"] = (
        "Immediate synthetic submission and inclusion at selection. No network latency measured."
    )

    summary["exclusions"] = frozen["exclusions"]
    summary["eligibleRequestIds"] = sorted(eligible)
    for label, data in summary["byInput"].items():
        data["structurallyCompatiblePairs"] = len(combinations[label])
        data["economicallyAcceptedPairs"] = len(accepted[label])
    summary["routingReasons"] = dict(sorted(reasons.items()))
    summary["scope"] = (
        "Inventory execution at a fixed common mark. Full-range synthetic liquidity, no concentrated-range PnL or measured network fees."
    )
    summary["branchArtifacts"] = [
        {"pathOrUri": p, "sha256": digest(v)} for p, v in artifacts.items() if "/branches/" in p
    ]
    lifecycle_ref = save("lifecycle", lifecycle)
    summary_ref = save("summary", summary)
    return {
        "schema": "vennor.study.v1",
        "studyId": config["studyId"],
        "generatedAt": config.get("generatedAt", config["windowEnd"]),
        "sourceManifest": source_ref,
        "studyConfig": config_ref,
        "allRequestsDataset": requests_ref,
        "lifecycleDataset": lifecycle_ref,
        "evaluations": evaluations,
        "summary": summary_ref,
        "missingComponents": sorted(missing),
    }, artifacts


def replay_dataset(records, config, **kwargs):
    return build_replay(records, config, **kwargs)[0]
