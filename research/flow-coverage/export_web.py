"""Writes web/public/flow-coverage.json from derived/summary.json, with pool metadata from config.json.

  python3 export_web.py            # write the file
  python3 export_web.py --check    # exit 1 if the committed file differs from a fresh export

The output is deterministic: no timestamps, fixed rounding, keys in a fixed order.
"""
import argparse, datetime, hashlib, json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SUMMARY = os.path.join(HERE, "derived", "summary.json")
CONFIG = os.path.join(HERE, "config.json")
OUTPUT = os.path.join(ROOT, "web", "public", "flow-coverage.json")


def read(path):
    with open(path, "rb") as f:
        return f.read()


def share(x):
    return round(x, 4)


def coverage(x):
    return round(x, 6)


def dollars(x):
    return int(round(x))


def pct(x):
    return f"{100 * x:.1f}%"


def utc(text):
    return datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)


def label(pool):
    return f"{pool['token0']['symbol']}/{pool['token1']['symbol']} {pool['fee'] / 10000:g}%"


def cost(c):
    return {"legs": c["legs"], "legUsd": dollars(c["usd"]), "costUsd": dollars(c["costUsd"]),
            "weightedBps": round(c["notionalWeightedBps"], 1), "medianBps": round(c["medianBps"], 1)}


def caveats(s, cfg):
    P, A = s["pools"], s["allPools"]
    W = [str(w) for w in s["config"]["windowsMinutes"]]
    names = {p["key"]: label(p) for p in cfg["pools"]}
    keys = [p["key"] for p in cfg["pools"]]
    flow = lambda k, w, f: P[k]["flow"][w][f]
    higher = sum(1 for k in keys for w in W if flow(k, w, "partialSharePreWindowPlacebo") > flow(k, w, "partialShare"))
    w30 = "30"
    before = ", ".join(pct(flow(k, w30, "partialSharePreWindowPlacebo")) for k in keys)
    after = ", ".join(pct(flow(k, w30, "partialShare")) for k in keys)
    implied_top = max(keys, key=lambda k: P[k]["legUsdBySource"]["implied"] / P[k]["legs"]["totalUsd"])
    biggest = max(keys, key=lambda k: P[k]["legs"]["usdQuantiles"]["max"])
    cls = A["byClass"]
    auto, user, vault = cls["automation contract"], cls["user via position manager"], cls["direct vault"]
    legs = A["legs"]["count"]
    return [
        "Coverage counts public swaps in the same pool that take the sold token out of the pool. It ignores each "
        "swap's price limit and the order's own limit, so it is an upper bound on what a resting order would have filled.",
        f"Placebo windows, the same measure over the minutes before each leg instead of after, show similar coverage: "
        f"at 30 minutes {before} before against {after} after (pools in the order listed), and the placebo is the "
        f"higher of the two in {higher} of the {len(keys) * len(W)} pool and window cells. So the result reflects how "
        f"much flow these pools carry in general, not something special about rebalance moments.",
        "A resting order fills when takers trade through its price, so it can be picked off when the market moves. "
        "That adverse-selection cost is not measured.",
        f"{A['rebalancesByLegSource']['implied']} of {legs} legs ({pct(A['legUsdBySource']['implied'] / A['legs']['totalUsd'])} "
        f"of leg USD) are inferred from position changes rather than observed as swaps, because the trade ran on another "
        f"venue; their sold amount is estimated at the pool mid. In {names[implied_top]} inferred legs are "
        f"{pct(P[implied_top]['legUsdBySource']['implied'] / P[implied_top]['legs']['totalUsd'])} of leg USD.",
        f"Most legs come from position-automation contracts ({auto['legs']} legs, ${dollars(auto['usd']):,}) and "
        f"individual users of the Uniswap v3 position manager ({user['legs']} legs, ${dollars(user['usd']):,}). Vaults "
        f"that own their pool position directly, the design closest to this project's vaults, made {vault['rebalances']} "
        f"rebalances in these pools but only {vault['legs']} legs worth ${dollars(vault['usd']):,}.",
        f"The window is one month. In it {A['legs']['sellWeth']['count']} of {legs} legs sold WETH, and the largest "
        f"single leg (${dollars(P[biggest]['legs']['usdQuantiles']['max']):,}) is "
        f"{pct(P[biggest]['legs']['usdQuantiles']['max'] / P[biggest]['legs']['totalUsd'])} of leg USD in {names[biggest]}.",
        "This is Uniswap v3 history on Ethereum mainnet, used as a proxy for Uniswap v4 pools. Uniswap v4, other chains "
        "and other periods were not measured.",
        "The study measures coverage and the cost managers paid. It does not measure what a resting order would have saved them.",
    ]


def build():
    raw = read(SUMMARY)
    s = json.loads(raw)
    cfg = json.loads(read(CONFIG))
    P, A = s["pools"], s["allPools"]
    W = [str(w) for w in s["config"]["windowsMinutes"]]
    start = min(utc(p["window"]["fromUtc"]) for p in P.values())
    end = max(utc(p["window"]["toUtc"]) for p in P.values())
    pools = []
    for pc in cfg["pools"]:
        p = P[pc["key"]]
        pools.append({
            "key": pc["key"],
            "rebalances": p["rebalances"],
            "managers": p["managers"],
            "legs": p["legs"]["count"],
            "legUsd": dollars(p["legs"]["totalUsd"]),
            "inferredLegs": p["rebalancesByLegSource"].get("implied", 0),
            "inferredLegUsdShare": share(p["legUsdBySource"]["implied"] / p["legs"]["totalUsd"]),
            "peerNetting": {w: share(p["peer"][w]["share"]) for w in W},
            "peerNettingAnyTwoTransactions": {w: share(p["peerAnyManager"][w]["share"]) for w in W},
            "swapFlowCoverage": {w: coverage(p["flow"][w]["partialShare"]) for w in W},
            "placeboCoverage": {w: coverage(p["flow"][w]["partialSharePreWindowPlacebo"]) for w in W},
            "medianSecondsToFullCover": round(p["ttfSeconds"]["p50"]),
            "costPaid": {"samePool": cost(p["cost"]["same_pool"]), "routed": cost(p["cost"]["v3_route"])},
        })
    return {
        "schema": "vennor.flow-coverage.v1",
        "title": "Public swap flow against liquidity-manager rebalance legs",
        "units": {
            "shares": "fractions from 0 to 1",
            "windowKeys": "keys 1, 5, 30 and 60 are window lengths in minutes",
            "usd": "whole US dollars; WETH at the pool mid before the leg; USDC and USDT at 1 dollar",
            "bps": "basis points of the amount sold",
            "seconds": "seconds after the rebalance block",
            "feeTier": "hundredths of a basis point (500 = 0.05%)",
        },
        "definitions": {
            "rebalance": "a transaction in which one position owner burns liquidity, then mints it in different tick ranges",
            "leg": "the trade inside a rebalance",
            "peerNetting": "share of leg USD nettable against an opposite leg of a different manager in the same pool within W minutes",
            "peerNettingAnyTwoTransactions": "the same with any two rebalance transactions allowed to net; an upper bound if one manager label covers several owners",
            "swapFlowCoverage": "USD-weighted share of the sold amount matched by public swaps in the same pool within W minutes after the leg that take the sold token out of the pool",
            "placeboCoverage": "the same measure over the W minutes before the leg",
            "medianSecondsToFullCover": "median time until that flow reaches the full amount sold",
            "costPaid": "1 minus value received over value given; samePool legs against their own pool mid, routed legs against the USDC/WETH 0.05% mid; inferred legs are not costed",
        },
        "source": {
            "study": "research/flow-coverage",
            "chain": "Ethereum mainnet",
            "chainId": s["config"]["chainId"],
            "venue": "Uniswap v3",
            "fromBlock": s["config"]["fromBlock"],
            "toBlock": s["config"]["toBlock"],
            "fromUtc": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "toUtc": end.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "days": round((end - start).total_seconds() / 86400, 2),
            "pools": [{"key": p["key"], "address": p["address"], "feeTier": p["fee"],
                       "pair": f"{p['token0']['symbol']}/{p['token1']['symbol']}"} for p in cfg["pools"]],
        },
        "totals": {
            "rebalances": A["rebalances"],
            "managers": A["managers"],
            "managersWithLegs": A["managersWithLegs"],
            "legs": A["legs"]["count"],
            "legUsd": dollars(A["legs"]["totalUsd"]),
            "inferredLegs": A["rebalancesByLegSource"]["implied"],
            "inferredLegUsdShare": share(A["legUsdBySource"]["implied"] / A["legs"]["totalUsd"]),
            "byManagerClass": {k: {"managers": v["managers"], "rebalances": v["rebalances"], "legs": v["legs"],
                                   "legUsd": dollars(v["usd"])} for k, v in A["byClass"].items()},
        },
        "pools": pools,
        "caveats": caveats(s, cfg),
        "generatedFrom": hashlib.sha1(raw).hexdigest(),
    }


def render():
    """Indented JSON with each small object of plain values on one line."""
    def fold(m):
        line = "{" + re.sub(r",\n\s+", ", ", m.group(1).strip()) + "}"
        return line if len(line) <= 120 else m.group(0)
    return (re.sub(r"\{\n\s+([^{}\[\]]*?)\n\s*\}", fold, json.dumps(build(), indent=2)) + "\n").encode()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="compare with the committed file instead of writing it")
    args = parser.parse_args()
    data = render()
    if args.check:
        current = read(OUTPUT) if os.path.exists(OUTPUT) else None
        if current != data:
            sys.exit(f"{os.path.relpath(OUTPUT, ROOT)} differs from a fresh export of derived/summary.json")
        print(f"{os.path.relpath(OUTPUT, ROOT)} matches derived/summary.json")
        return
    with open(OUTPUT, "wb") as f:
        f.write(data)
    print(f"wrote {os.path.relpath(OUTPUT, ROOT)} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
