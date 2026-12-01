"""Checks the committed outputs of the flow-coverage study. Exits non-zero on any mismatch.

  python3 verify.py

1. Hashes: the derived files listed in derived/SHA1SUMS.txt.
2. Consistency: figures in derived/summary.json rebuilt from derived/legs.csv and derived/rebalances.csv
   (rebalance and leg counts, managers, leg USD by side and source, coverage variants, time-to-cover
   quantiles, cost by leg source). Peer netting is not recomputed.
3. Brute force, only when derived/pool_swaps.csv.gz is present: per-leg flow coverage and same-pool
   cost recomputed from the pool swap tape, using none of analyze.py's indexing. That file is not
   committed; analyze.py writes it from the raw/ cache that fetch.py downloads.
"""
import collections, csv, gzip, hashlib, json, os, statistics

HERE = os.path.dirname(os.path.abspath(__file__))
DERIVED = os.path.join(HERE, "derived")
SWAPS = os.path.join(DERIVED, "pool_swaps.csv.gz")


def fail(msg):
    raise SystemExit("verify: FAILED: " + msg)


def read(path):
    with open(path, "rb") as f:
        return f.read()


def read_csv(path, opener=open):
    with opener(path, "rt", newline="") as f:
        return list(csv.DictReader(f))


def check_hashes():
    path = os.path.join(DERIVED, "SHA1SUMS.txt")
    if not os.path.exists(path):
        fail("derived/SHA1SUMS.txt is missing")
    names = []
    for line in read(path).decode().splitlines():
        if not line.strip():
            continue
        expected, name = line.split()
        target = os.path.join(HERE, name)
        if not os.path.exists(target):
            fail(f"{name} is listed in derived/SHA1SUMS.txt but is missing")
        got = hashlib.sha1(read(target)).hexdigest()
        if got != expected:
            fail(f"{name} has sha1 {got}; derived/SHA1SUMS.txt lists {expected}")
        names.append(name)
    return names


def quantile(xs, q):
    """Linear interpolation between closest ranks, the definition analyze.py uses."""
    xs = sorted(xs)
    k = (len(xs) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def same(got, want, what):
    if isinstance(want, int):
        ok = got == want
    else:
        ok = abs(got - want) <= 1e-9 * max(1.0, abs(want))
    if not ok:
        fail(f"{what}: rebuilt {got!r} from the CSVs, summary.json has {want!r}")


def usd(legs):
    return sum(float(l["usd"]) for l in legs)


def weighted(legs, col):
    return sum(float(l["usd"]) * float(l[col]) for l in legs) / usd(legs)


def check_consistency(cfg, summary, legs, rows):
    fee = {p["key"]: p["fee"] for p in cfg["pools"]}
    scopes = [(k, s, lambda r, k=k: r["pool"] == k) for k, s in summary["pools"].items()]
    scopes.append(("all pools", summary["allPools"], lambda r: True))
    for key, s, inside in scopes:
        reb = [r for r in rows if inside(r) and r["kind"] == "rebalance"]
        mine = [l for l in legs if inside(l)]
        same(len(reb), s["rebalances"], f"{key} rebalances")
        same(len({r["manager"] for r in reb}), s["managers"], f"{key} managers")
        same(len({l["manager"] for l in mine}), s["managersWithLegs"], f"{key} managers with legs")
        for src, n in s["rebalancesByLegSource"].items():
            same(sum(1 for r in reb if r["legSource"] == src), n, f"{key} rebalances with leg source {src}")
        same(len(mine), s["legs"]["count"], f"{key} legs")
        same(usd(mine), s["legs"]["totalUsd"], f"{key} leg USD")
        for side in ("sell", "buy"):
            part = [l for l in mine if l["sideWeth"] == side]
            same(len(part), s["legs"][side + "Weth"]["count"], f"{key} {side}-WETH legs")
            same(usd(part), s["legs"][side + "Weth"]["usd"], f"{key} {side}-WETH leg USD")
        for src, v in s["legUsdBySource"].items():
            same(usd([l for l in mine if l["legSource"] == src]), v, f"{key} {src} leg USD")
        full = [l for l in mine if l["truncated"] == "False"]
        same(len(full), s["legsWithFullWindow"], f"{key} legs with a full window")
        for w in cfg["windowsMinutes"]:
            f = s["flow"][str(w)]
            for field, col in (("partialShare", "cov"), ("partialShareNetOfOwnLeg", "covNet"),
                               ("partialSharePreWindowPlacebo", "covPre"), ("allOrNothingShare", "aon")):
                same(weighted(full, f"{col}{w}"), f[field], f"{key} {field} W={w}")
            same(sum(1 for l in full if float(l[f"cov{w}"]) >= 1), f["legsFullyCovered"], f"{key} legs fully covered W={w}")
        ttf = [int(l["ttf"]) for l in mine if l["ttf"] != ""]
        same(len(ttf), s["ttfSeconds"]["filled"], f"{key} legs with a time to full cover")
        for q, x in (("p25", .25), ("p50", .5), ("p75", .75), ("p90", .9), ("p99", .99)):
            same(float(quantile(ttf, x)), float(s["ttfSeconds"][q]), f"{key} time to full cover {q}")
        for src, col in (("same_pool", "costBps"), ("v3_route", "costRefBps")):
            sub = [l for l in mine if l["legSource"] == src]
            c = s["cost"][src]
            same(len(sub), c["legs"], f"{key} {src} costed legs")
            same(usd(sub), c["usd"], f"{key} {src} costed USD")
            same(weighted(sub, col), c["notionalWeightedBps"], f"{key} {src} weighted bps")
            same(statistics.median(float(l[col]) for l in sub), c["medianBps"], f"{key} {src} median bps")
    for l in legs:
        if l["legSource"] == "same_pool" and float(l["costBps"]) < fee[l["pool"]] / 100 - 1e-6:
            fail(f"same-pool leg {l['tx']} cost {l['costBps']} bps is below the {fee[l['pool']] / 100} bps fee")
    return len(scopes)


def check_brute_force(cfg, legs, rows):
    swaps = collections.defaultdict(list)
    for r in read_csv(SWAPS, gzip.open):
        swaps[r["pool"]].append((int(r["block"]), int(r["logIndex"]), int(r["ts"]), r["tx"], r["sender"], r["recipient"],
                                 int(r["amount0"]), int(r["amount1"]), int(r["sqrtPriceX96"])))
    npm = set(cfg["positionManagers"])
    worst = 0.0
    for pool in cfg["pools"]:
        key = pool["key"]
        cand = {r["tx"] for r in rows if r["pool"] == key}
        vaults = {r["owner"] for r in rows if r["pool"] == key and r["owner"] not in npm}
        tape = [s for s in swaps[key] if s[3] not in cand and s[4] not in vaults and s[5] not in vaults]
        for leg in [l for l in legs if l["pool"] == key]:
            blk, ts, sold = int(leg["block"]), int(leg["ts"]), float(leg["sold"])
            sell0 = leg["soldToken"] == pool["token0"]["symbol"]
            own = [s for s in swaps[key] if s[3] == leg["tx"]]
            for w in cfg["windowsMinutes"]:
                cap = 0
                for s in tape:
                    if s[2] > ts + 60 * w or s[0] < blk:
                        continue
                    if s[0] == blk and s[1] < int(leg["firstPoolLogIndex"]):
                        continue
                    cap += max(0, -(s[6] if sell0 else s[7]))
                mine, ref = float(leg[f"cov{w}"]), min(1.0, cap / sold)
                worst = max(worst, abs(mine - ref))
                if abs(mine - ref) > 1e-9:
                    fail(f"coverage {leg['tx']} W={w}: legs.csv {mine}, recomputed {ref}")
            if leg["legSource"] == "same_pool":
                prev = [s for s in swaps[key] if (s[0], s[1]) < (own[0][0], own[0][1])][-1]
                p = (prev[8] / 2 ** 96) ** 2
                a0 = sum(s[6] for s in own)
                a1 = sum(s[7] for s in own)
                cost = 1e4 * (1 - (-a1) / (a0 * p)) if a0 > 0 else 1e4 * (1 - (-a0) * p / a1)
                if abs(cost - float(leg["costBps"])) > 1e-6:
                    fail(f"cost {leg['tx']}: legs.csv {leg['costBps']}, recomputed {cost}")
    return worst


def main():
    hashed = check_hashes()
    print(f"hashes: {len(hashed)} files match derived/SHA1SUMS.txt ({', '.join(hashed)})")
    cfg = json.loads(read(os.path.join(HERE, "config.json")))
    summary = json.loads(read(os.path.join(DERIVED, "summary.json")))
    legs = read_csv(os.path.join(DERIVED, "legs.csv"))
    rows = read_csv(os.path.join(DERIVED, "rebalances.csv"))
    n = check_consistency(cfg, summary, legs, rows)
    print(f"consistency: summary.json matches legs.csv and rebalances.csv in {n} scopes "
          f"({len(legs)} legs, {len(rows)} candidate rows)")
    if not os.path.isdir(os.path.join(HERE, "raw", cfg["chainName"])):
        print("note: raw/ is not present. fetch.py downloads it from the public RPC endpoints in config.json.")
    if os.path.exists(SWAPS):
        worst = check_brute_force(cfg, legs, rows)
        print(f"brute force: {len(legs)} legs recomputed from derived/pool_swaps.csv.gz; "
              f"worst coverage difference {worst}")
    else:
        print("skipped: the brute-force recomputation of per-leg coverage and same-pool cost, because "
              "derived/pool_swaps.csv.gz is not present (it is not committed). To regenerate it, run ./run.sh "
              "in this folder: fetch.py downloads raw/ from the public RPC endpoints in config.json, analyze.py "
              "rebuilds derived/ including pool_swaps.csv.gz, and this script then runs every check.")
    print("verified")


if __name__ == "__main__":
    main()
