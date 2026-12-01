"""Rebalance inventory legs versus peer rebalances and public swap flow, from cached chain data.

  python3 analyze.py     # reads raw/ (fetching anything missing), writes derived/

Definitions (all per pool, pinned in config.json):

REBALANCE   One transaction in which one pool-level owner has a Burn with liquidity > 0 that precedes
            a Mint with liquidity > 0, and the set of minted tick ranges differs from the set of burned
            tick ranges. Same-range remove/re-add (deposits, withdrawals, compounds) and mint-then-burn
            (just-in-time liquidity) are not rebalances.
LEG         The trade made inside a rebalance transaction.
            same_pool  the Uniswap-v3-ABI Swap logs in the tx are all on the study pool, their net is
                       non-zero only for the study pair, and that net explains the position's inventory
                       change (bought amount implied by mints minus withdrawals <= 1.02 x swap output).
            v3_route   as above, but some or all of those Swap logs are on other v3-ABI pools.
            implied    a swap-like event is present (config.swapEvidenceTopics) but the v3 logs do not
                       explain the inventory change (v2, v4, Curve, RFQ, aggregators): bought amount is
                       minted minus withdrawn for the token whose balance grew; sold amount is estimated
                       at the study pool's pre-trade mid. Not costed.
            none       no swap-like event, or the inventory test fails.
            Inventory test (all legs): the token sold left the position (withdrawn minus minted >= 90% of
            the amount sold), so user deposits zapped through a vault and idle-balance top-ups are not legs.
MID         sqrtPriceX96 of the last Swap of the study pool before the transaction's first pool log.
NOTIONAL    Sold amount in USD: the stable amount, or WETH sold times MID.
MANAGER     Direct vault: the pool-level owner. Position-manager NFT: the contract called (tx.to), or
            tx.from / the ERC-4337 sender when tx.to is the position manager, an EntryPoint or a
            user-routed strategy. Pinned aliases and shared proxy implementations merge addresses.
PEER(W)     Legs of the same pool, opposite direction, different MANAGER, |block time difference| <= W.
            Greedy netting, closest pair first, each USD of a leg nets once.
            Share = netted USD summed over both legs of each pair / total leg USD.
FLOW(W)     Public tape = pool swaps not in any candidate tx and not sent by or to a direct vault.
            For a leg selling token X: capacity = sum of X paid out by the pool to tape swaps after the
            leg's first pool log and with block time <= leg time + W. Partial = min(1, capacity / sold).
            All-or-nothing = one tape swap pays out >= sold. Shares are USD-weighted over legs.
            Net of own leg: capacity minus the leg size for same_pool legs (back-run allowance).
            Placebo: same measure on the W minutes before the leg. Prices are ignored throughout.
"""
import bisect, collections, csv, datetime, gzip, json, os, statistics

import fetch
from fetch import CFG, T_SWAP, T_MINT, T_BURN, T_COLLECT

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "derived")
Q96 = 2 ** 96
EVIDENCE = {t: n.split("(")[0] for t, n in CFG["swapEvidenceTopics"].items() if t != T_SWAP}
T_USEROP = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f"
WINDOWS = CFG["windowsMinutes"]
NPMS = set(CFG["positionManagers"])
POS = 10 ** 6  # position key = block * POS + logIndex


def word(data, i):
    return int(data[2 + 64 * i:66 + 64 * i], 16)


def sword(data, i):
    v = word(data, i)
    return v - 2 ** 256 if v >= 2 ** 255 else v


def addr(topic):
    return "0x" + topic[-40:]


def pct(x):
    return None if x is None else round(100 * x, 2)


def quantile(xs, q):
    if not xs:
        return None
    xs = sorted(xs)
    k = (len(xs) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Pool:
    def __init__(self, cfg):
        self.cfg, self.key, self.address = cfg, cfg["key"], cfg["address"]
        self.t0, self.t1 = cfg["token0"], cfg["token1"]
        logs = fetch.pool_logs(self.address)
        for l in logs:
            l["pos"] = int(l["blockNumber"], 16) * POS + int(l["logIndex"], 16)
        logs.sort(key=lambda l: l["pos"])
        assert len({l["pos"] for l in logs}) == len(logs), "duplicate logs"
        self.logs = logs
        self.block_ts = {}
        for l in logs:
            ts = int(l["blockTimestamp"], 16)
            assert ts > 0
            self.block_ts[int(l["blockNumber"], 16)] = ts
        self.swaps = [self._swap(l) for l in logs if l["topics"][0] == T_SWAP]
        self.swap_pos = [s["pos"] for s in self.swaps]
        self.candidates = fetch.candidate_rebalance_txs(logs)
        self.receipts = fetch.receipts(self.candidates)

    def _swap(self, l):
        d = l["data"]
        return {"pos": l["pos"], "ts": int(l["blockTimestamp"], 16), "tx": l["transactionHash"],
                "sender": addr(l["topics"][1]), "recipient": addr(l["topics"][2]),
                "a0": sword(d, 0), "a1": sword(d, 1), "sqrtP": word(d, 2), "liq": word(d, 3), "tick": sword(d, 4)}

    def price_before(self, pos):
        """token1 atoms per token0 atom from the last swap strictly before `pos`."""
        k = bisect.bisect_left(self.swap_pos, pos) - 1
        if k < 0:
            return None
        return (self.swaps[k]["sqrtP"] / Q96) ** 2

    def state_before(self, pos):
        """(active liquidity, tick) left by the last swap strictly before `pos`."""
        k = bisect.bisect_left(self.swap_pos, pos) - 1
        return (self.swaps[k]["liq"], self.swaps[k]["tick"]) if k >= 0 else (None, None)

    def usd_per_weth(self, p):
        scale = 10 ** (18 - 6)
        return p * scale if self.cfg["wethIsToken0"] else scale / p


def manager_groups(pools):
    """Map every manager key to a group label: pinned aliases first, then shared proxy implementation."""
    keys = set()
    for pool in pools:
        for tx in pool.candidates:
            r = pool.receipts[tx]
            keys.add(r["to"] or r["from"])
            keys.add(r["from"])
            for l in r["logs"]:
                if l["address"] == pool.address and l["topics"][0] in (T_MINT, T_BURN):
                    keys.add(addr(l["topics"][1]))
    keys = sorted(k for k in keys if k)
    slots = fetch.proxy_targets(keys)
    by_impl = collections.defaultdict(list)
    for k in keys:
        if slots[k]["impl"]:
            by_impl[slots[k]["impl"]].append(k)
    group = {}
    for impl, members in by_impl.items():
        if len(members) > 1:
            for m in members:
                group[m] = "impl:" + impl
    group.update(CFG["managerAliases"])
    return group


def classify(pool, groups, ref):
    """One row per (candidate tx, owner): rebalance or the reason it is not one, plus its leg."""
    rows = []
    tok0, tok1 = pool.t0["address"], pool.t1["address"]
    v3_pools = set()
    for tx in pool.candidates:
        for l in pool.receipts[tx]["logs"]:
            if l["topics"] and l["topics"][0] == T_SWAP and l["address"] != pool.address:
                v3_pools.add(l["address"])
    v3_info = fetch.pool_tokens(sorted(v3_pools))
    v3_info[pool.address] = {"token0": tok0, "token1": tok1, "fee": pool.cfg["fee"]}

    for tx in pool.candidates:
        r = pool.receipts[tx]
        block = int(r["blockNumber"], 16)
        ts = pool.block_ts[block]
        mine = [l for l in r["logs"] if l["address"] == pool.address]
        first_pos = block * POS + min(int(l["logIndex"], 16) for l in mine)
        owners = collections.defaultdict(lambda: {"burn": [], "mint": [], "collect": []})
        for l in mine:
            t = l["topics"][0]
            if t not in (T_MINT, T_BURN, T_COLLECT):
                continue
            rng = (l["topics"][2], l["topics"][3])
            idx = int(l["logIndex"], 16)
            d = l["data"]
            if t == T_MINT:
                owners[addr(l["topics"][1])]["mint"].append((idx, rng, word(d, 1), word(d, 2), word(d, 3)))
            elif t == T_BURN:
                owners[addr(l["topics"][1])]["burn"].append((idx, rng, word(d, 0), word(d, 1), word(d, 2)))
            else:
                owners[addr(l["topics"][1])]["collect"].append((idx, rng, 0, word(d, 1), word(d, 2)))
        swap_logs = [l for l in r["logs"] if l["topics"] and l["topics"][0] == T_SWAP]
        other_kinds = sorted({EVIDENCE[l["topics"][0]] for l in r["logs"]
                              if l["topics"] and l["topics"][0] in EVIDENCE})
        userop = [addr(l["topics"][2]) for l in r["logs"] if l["topics"] and l["topics"][0] == T_USEROP]

        for owner, ev in owners.items():
            burns = [b for b in ev["burn"] if b[2] > 0]
            mints = [m for m in ev["mint"] if m[2] > 0]
            if not burns or not mints:
                continue
            base = {"pool": pool.key, "poolAddress": pool.address, "chainId": CFG["chainId"], "tx": tx, "block": block,
                    "blockHash": r["blockHash"], "ts": ts, "pos": first_pos,
                    "firstPoolLogIndex": first_pos % POS, "owner": owner,
                    "to": r["to"], "from": r["from"]}
            if owner in CFG["excludedOwners"]:
                rows.append({**base, "kind": "excluded_owner"})
                continue
            if min(b[0] for b in burns) > max(m[0] for m in mints):
                rows.append({**base, "kind": "mint_before_burn"})
                continue
            if {b[1] for b in burns} == {m[1] for m in mints}:
                rows.append({**base, "kind": "same_ranges"})
                continue

            if owner not in NPMS:
                key, cls = owner, "direct vault"
            else:
                to = r["to"] or r["from"]
                if to in NPMS or to in CFG["userRouted"]:
                    key, cls = r["from"], "user via position manager"
                elif to in CFG["entryPoints"]:
                    key, cls = (userop[0] if userop else r["from"]), "user via position manager"
                else:
                    key, cls = to, "automation contract"
            manager = groups.get(key, key)

            out0 = sum(c[3] for c in ev["collect"]) or sum(b[3] for b in burns)
            out1 = sum(c[4] for c in ev["collect"]) or sum(b[4] for b in burns)
            d0 = sum(m[3] for m in mints) - out0
            d1 = sum(m[4] for m in mints) - out1
            p = pool.price_before(first_pos)
            active, tick = pool.state_before(first_pos)
            in_range = sum(m[2] for m in mints if active and sword(m[1][0], 0) <= tick < sword(m[1][1], 0))
            widest = max(mints, key=lambda m: m[2])
            row = {**base, "kind": "rebalance", "manager": manager, "liqShare": in_range / active if active else None,
                   "newTickLower": sword(widest[1][0], 0), "newTickUpper": sword(widest[1][1], 0),
                   "midPriceWad": int(p * 10 ** 18) if p else None, "managerClass": cls, "managerKey": key,
                   "delta0": d0, "delta1": d1, "mid": p, "sameSwaps": sum(1 for l in swap_logs if l["address"] == pool.address),
                   "otherV3Swaps": sum(1 for l in swap_logs if l["address"] != pool.address),
                   "otherKinds": "+".join(other_kinds), "legSource": "none"}

            # exact net across Uniswap-v3-ABI swaps (pool deltas: positive = paid into pools)
            flows, known = collections.Counter(), True
            for l in swap_logs:
                info = v3_info.get(l["address"])
                if not info:
                    known = False
                    continue
                flows[info["token0"]] += sword(l["data"], 0)
                flows[info["token1"]] += sword(l["data"], 1)
            f0, f1 = flows.get(tok0, 0), flows.get(tok1, 0)
            third = any(v != 0 for t, v in flows.items() if t not in (tok0, tok1))
            # Inventory test: the position gave up one token and gained the other, and what it gave up
            # is worth at least 90% of what it gained at mid (rules out deposits and idle-balance top-ups).
            implied = False
            if p and d1 > 0 > d0:
                implied = -d0 >= 0.9 * d1 / p
            elif p and d0 > 0 > d1:
                implied = -d1 >= 0.9 * d0 * p
            row["impliedOppositeSigns"] = implied
            exact = bool(swap_logs) and known and not third and f0 * f1 < 0
            if exact:
                v3_sold, v3_bought, d_sold, d_bought = (f0, -f1, d0, d1) if f0 > 0 else (f1, -f0, d1, d0)
                # the v3 swaps explain what was added, and the sold token really left the position
                exact = d_bought <= 1.02 * v3_bought and -d_sold >= 0.9 * v3_sold
            if exact:
                row["legSource"] = "same_pool" if row["otherV3Swaps"] == 0 else "v3_route"
                sell0 = f0 > 0
                sold, bought = (f0, -f1) if sell0 else (f1, -f0)
            elif (swap_logs or other_kinds) and implied and p:
                row["legSource"] = "implied"
                sell0 = d1 > 0
                bought = d1 if sell0 else d0
                sold = bought / p if sell0 else bought * p
            if row["legSource"] != "none" and p:
                sold_dec = (pool.t0 if sell0 else pool.t1)["decimals"]
                bought_dec = (pool.t1 if sell0 else pool.t0)["decimals"]
                sells_weth = sell0 == pool.cfg["wethIsToken0"]
                mid_usd = pool.usd_per_weth(p)
                sold_h, bought_h = sold / 10 ** sold_dec, bought / 10 ** bought_dec
                row.update({
                    "sell0": sell0, "sellToken0": sell0, "sold": sold, "bought": bought,
                    "soldToken": (pool.t0 if sell0 else pool.t1)["symbol"],
                    "boughtToken": (pool.t1 if sell0 else pool.t0)["symbol"],
                    "sideWeth": "sell" if sells_weth else "buy",
                    "sizeWeth": sold_h if sells_weth else bought_h,
                    "usd": sold_h * mid_usd if sells_weth else sold_h,
                    "midUsdPerWeth": mid_usd,
                })
                if row["legSource"] != "implied":
                    value_in = sold * p if sell0 else sold        # token1 atoms at mid
                    value_out = bought if sell0 else bought * p
                    row["costBps"] = 1e4 * (1 - value_out / value_in)
                    row["execUsdPerWeth"] = (bought_h / sold_h) if sells_weth else (sold_h / bought_h)
                    ref_mid = ref.usd_per_weth(ref.price_before(first_pos))   # deepest study pool, USDT taken at par
                    ratio = row["execUsdPerWeth"] / ref_mid
                    row["refMidUsdPerWeth"] = ref_mid
                    row["costRefBps"] = 1e4 * ((1 - ratio) if sells_weth else (ratio - 1))
                    if row["legSource"] == "same_pool":
                        row["feeBps"] = pool.cfg["fee"] / 100
                    # implied bought amount, for validating the implied method on exact legs
                    row["impliedBought"] = (d1 if sell0 else d0)
            rows.append(row)
    return rows


def flow_tape(pool, rows, vault_addrs):
    """Public swaps: not in any leg-bearing or candidate tx, and not sent by or to a study vault."""
    skip = set(pool.candidates)
    tape = [s for s in pool.swaps if s["tx"] not in skip and s["sender"] not in vault_addrs
            and s["recipient"] not in vault_addrs]
    pos = [s["pos"] for s in tape]
    ts = [s["ts"] for s in tape]
    cap = {True: [max(0, -s["a0"]) for s in tape],   # leg sells token0 -> filled by swaps taking token0 out
           False: [max(0, -s["a1"]) for s in tape]}
    cum = {}
    for k, v in cap.items():
        c = [0]
        for x in v:
            c.append(c[-1] + x)
        cum[k] = c
    return {"pos": pos, "ts": ts, "cap": cap, "cum": cum, "n": len(tape)}


def flow_metrics(pool, legs, tape, end_ts):
    """Adds per-leg coverage fields. Independent accounting: each leg is measured against the whole tape."""
    for leg in legs:
        side, size, t = leg["sell0"], leg["sold"], leg["ts"]
        cum, cap = tape["cum"][side], tape["cap"][side]
        start = bisect.bisect_left(tape["pos"], leg["pos"])        # own tx is not in the tape
        leg["truncated"] = t + 60 * max(WINDOWS) > end_ts
        own = size if leg["legSource"] == "same_pool" else 0       # back-run allowance
        for w in WINDOWS:
            end = bisect.bisect_right(tape["ts"], t + 60 * w)
            c = cum[end] - cum[start]
            leg[f"cov{w}"] = min(1.0, c / size)
            leg[f"covNet{w}"] = min(1.0, max(0, c - own) / size)
            leg[f"aon{w}"] = 1.0 if any(x >= size for x in cap[start:end]) else 0.0
            pre_start = bisect.bisect_left(tape["ts"], t - 60 * w)
            leg[f"covPre{w}"] = min(1.0, (cum[start] - cum[pre_start]) / size)
        for name, need in (("ttf", size), ("ttfNet", size + own)):
            k = bisect.bisect_left(cum, cum[start] + need, lo=start + 1)
            leg[name] = (tape["ts"][k - 1] - t) if k <= len(tape["pos"]) else None


def shared_capacity(legs, tape):
    """Robustness: each unit of public flow fills at most one leg (legs served in time order)."""
    out = {}
    for w in WINDOWS:
        remaining, filled, total = {}, 0.0, 0.0
        for leg in sorted(legs, key=lambda l: l["pos"]):
            if leg["truncated"]:
                continue
            cap = tape["cap"][leg["sell0"]]
            start = bisect.bisect_left(tape["pos"], leg["pos"])
            end = bisect.bisect_right(tape["ts"], leg["ts"] + 60 * w)
            need = leg["sold"]
            for k in range(start, end):
                if need <= 0:
                    break
                avail = remaining.get((leg["sell0"], k), cap[k])
                take = min(avail, need)
                remaining[(leg["sell0"], k)] = avail - take
                need -= take
            filled += leg["usd"] * (1 - need / leg["sold"])
            total += leg["usd"]
        out[w] = filled / total if total else None
    return out


def peer_overlap(legs, w, direction=lambda l: l["sell0"], any_manager=False):
    """Greedy netting, closest in time first; a unit of notional nets once. Different manager required
    unless any_manager (upper bound: any two distinct rebalance transactions may net)."""
    pairs = []
    for i, a in enumerate(legs):
        for j in range(i + 1, len(legs)):
            b = legs[j]
            if direction(a) != direction(b) and (any_manager or a["manager"] != b["manager"]) \
                    and a["tx"] != b["tx"] and abs(a["ts"] - b["ts"]) <= 60 * w:
                pairs.append((abs(a["ts"] - b["ts"]), i, j))
    pairs.sort()
    rem = [l["usd"] for l in legs]
    matched = [0.0] * len(legs)
    used = []
    for dt, i, j in pairs:
        m = min(rem[i], rem[j])
        if m <= 0:
            continue
        rem[i] -= m
        rem[j] -= m
        matched[i] += m
        matched[j] += m
        used.append({"dtSeconds": dt, "usd": m, "a": legs[i]["tx"], "b": legs[j]["tx"],
                     "managers": [legs[i]["manager"], legs[j]["manager"]]})
    total = sum(l["usd"] for l in legs)
    return {"share": sum(matched) / total if total else None, "legsWithMatch": sum(1 for m in matched if m > 0),
            "legs": len(legs), "matchedUsd": sum(matched), "totalUsd": total, "pairs": used}


def weighted(legs, field):
    tot = sum(l["usd"] for l in legs)
    return sum(l["usd"] * l[field] for l in legs) / tot if tot else None


def summarize(pool_key, rows, legs, tape, peers, shared, peers_any=None):
    s = {"pool": pool_key}
    kinds = collections.Counter(r["kind"] for r in rows)
    reb = [r for r in rows if r["kind"] == "rebalance"]
    s["candidateTxOwnerRows"] = dict(kinds)
    s["rebalances"] = len(reb)
    s["rebalancesByLegSource"] = dict(collections.Counter(r["legSource"] for r in reb))
    s["noLegButOppositeSignedInventory"] = sum(1 for r in reb if r["legSource"] == "none" and r["impliedOppositeSigns"])
    s["managers"] = len({r["manager"] for r in reb})
    s["managersWithLegs"] = len({l["manager"] for l in legs})
    usd = [l["usd"] for l in legs]
    s["legs"] = {
        "count": len(legs), "totalUsd": sum(usd),
        "sellWeth": {"count": sum(1 for l in legs if l["sideWeth"] == "sell"), "usd": sum(l["usd"] for l in legs if l["sideWeth"] == "sell")},
        "buyWeth": {"count": sum(1 for l in legs if l["sideWeth"] == "buy"), "usd": sum(l["usd"] for l in legs if l["sideWeth"] == "buy")},
        "usdQuantiles": {q: quantile(usd, v) for q, v in (("min", 0), ("p25", .25), ("p50", .5), ("p75", .75), ("p90", .9), ("max", 1))},
        "usdMean": statistics.fmean(usd) if usd else None,
    }
    by_mgr = collections.defaultdict(lambda: {"rebalances": 0, "legs": 0, "usd": 0.0, "class": None})
    for r in reb:
        m = by_mgr[r["manager"]]
        m["rebalances"] += 1
        m["class"] = r["managerClass"]
        if r["legSource"] != "none":
            m["legs"] += 1
            m["usd"] += r["usd"]
    s["byManager"] = dict(sorted(by_mgr.items(), key=lambda kv: -kv[1]["rebalances"]))
    by_cls = collections.defaultdict(lambda: {"managers": set(), "rebalances": 0, "legs": 0, "usd": 0.0})
    for r in reb:
        c = by_cls[r["managerClass"]]
        c["managers"].add(r["manager"])
        c["rebalances"] += 1
        if r["legSource"] != "none":
            c["legs"] += 1
            c["usd"] += r["usd"]
    s["byClass"] = {k: {**v, "managers": len(v["managers"])} for k, v in by_cls.items()}
    shares = [r["liqShare"] for r in reb if r["legSource"] != "none" and r.get("liqShare") is not None]
    s["mintedShareOfActiveLiquidityLegBearing"] = {"n": len(shares), "p50": quantile(shares, .5), "p90": quantile(shares, .9), "max": max(shares, default=None)}
    shares = [r["liqShare"] for r in reb if r.get("liqShare") is not None]
    s["mintedShareOfActiveLiquidityAllRebalances"] = {"n": len(shares), "p50": quantile(shares, .5), "p90": quantile(shares, .9), "max": max(shares, default=None)}
    s["largestManagerShareOfLegUsd"] = max((m["usd"] for m in by_mgr.values()), default=0) / sum(usd) if usd else None
    full = [l for l in legs if not l["truncated"]]
    s["legsWithFullWindow"] = len(full)
    s["publicSwapsInTape"] = tape["n"] if tape else None
    s["flow"] = {}
    for w in WINDOWS:
        s["flow"][w] = {
            "partialShare": weighted(full, f"cov{w}"), "partialShareNetOfOwnLeg": weighted(full, f"covNet{w}"),
            "partialSharePreWindowPlacebo": weighted(full, f"covPre{w}"),
            "allOrNothingShare": weighted(full, f"aon{w}"),
            "legsFullyCovered": sum(1 for l in full if l[f"cov{w}"] >= 1), "legsFullyCoveredNet": sum(1 for l in full if l[f"covNet{w}"] >= 1),
            "legsAllOrNothing": sum(1 for l in full if l[f"aon{w}"] >= 1),
            "partialShareSharedCapacity": shared.get(w) if shared else None,
        }
    for name in ("ttf", "ttfNet"):
        v = [l[name] for l in legs if l[name] is not None]
        s[name + "Seconds"] = {"filled": len(v), "censored": len(legs) - len(v),
                               **{q: quantile(v, x) for q, x in (("p25", .25), ("p50", .5), ("p75", .75), ("p90", .9), ("p99", .99), ("max", 1))}}
    s["peer"] = {w: {k: v for k, v in peers[w].items() if k != "pairs"} for w in WINDOWS}
    if peers_any:
        s["peerAnyManager"] = {w: {k: v for k, v in peers_any[w].items() if k != "pairs"} for w in WINDOWS}
    sell_usd, buy_usd = s["legs"]["sellWeth"]["usd"], s["legs"]["buyWeth"]["usd"]
    s["peerDirectionCeiling"] = 2 * min(sell_usd, buy_usd) / (sell_usd + buy_usd) if legs else None
    s["legUsdBySource"] = {k: sum(l["usd"] for l in legs if l["legSource"] == k) for k in ("same_pool", "v3_route", "implied")}
    if tape:
        s["flowUnweightedMean"] = {w: statistics.fmean(l[f"cov{w}"] for l in full) if full else None for w in WINDOWS}
    s["peerPairsAt60"] = peers[max(WINDOWS)]["pairs"]
    costed = [l for l in legs if "costBps" in l]
    for label, field, sub in (("same_pool", "costBps", [l for l in costed if l["legSource"] == "same_pool"]),
                              ("v3_route", "costRefBps", [l for l in costed if l["legSource"] == "v3_route"])):
        if sub:
            c = [l[field] for l in sub]
            s.setdefault("cost", {})[label] = {
                "reference": "own pool mid before the swap" if field == "costBps" else "USDC/WETH 0.05% pool mid before the tx",
                "legs": len(sub), "usd": sum(l["usd"] for l in sub),
                "costUsd": sum(l["usd"] * l[field] / 1e4 for l in sub),
                "notionalWeightedBps": weighted(sub, field), "medianBps": statistics.median(c),
                "p90Bps": quantile(c, .9), "maxBps": max(c), "minBps": min(c),
            }
    exact = [l for l in costed if l.get("impliedBought", 0) > 0]
    if exact:
        ratios = [l["impliedBought"] / l["bought"] for l in exact]
        s["impliedMethodCheck"] = {"exactLegsWithPositiveImplied": len(exact), "exactLegs": len(costed),
                                   "ratioP10": quantile(ratios, .1), "ratioP50": quantile(ratios, .5), "ratioP90": quantile(ratios, .9)}
    return s


def tables(summary):
    """Markdown tables for the write-up, straight from summary.json."""
    P = summary["pools"]
    W = [str(w) for w in WINDOWS]   # JSON object keys
    keys = list(P)
    f0 = lambda x: "n/a" if x is None else f"{x:,.0f}"
    f1 = lambda x: "n/a" if x is None else f"{x:,.1f}"
    pc = lambda x: "n/a" if x is None else f"{100 * x:.1f}%"
    out = []
    out += ["### Rebalances and inventory legs", "",
            "| Pool | Rebalances | Managers | same_pool | v3_route | implied | no leg | Legs | Sell WETH n / USD | Buy WETH n / USD | Total USD | Median USD | p90 USD | Max USD | Largest manager share |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for k in keys + ["all"]:
        p = P[k] if k != "all" else summary["allPools"]
        src, L = p["rebalancesByLegSource"], p["legs"]
        out.append(f"| {k} | {p['rebalances']} | {p['managers']} | {src.get('same_pool', 0)} | {src.get('v3_route', 0)} | {src.get('implied', 0)} | {src.get('none', 0)} | {L['count']} | "
                   f"{L['sellWeth']['count']} / {f0(L['sellWeth']['usd'])} | {L['buyWeth']['count']} / {f0(L['buyWeth']['usd'])} | {f0(L['totalUsd'])} | "
                   f"{f0(L['usdQuantiles']['p50'])} | {f0(L['usdQuantiles']['p90'])} | {f0(L['usdQuantiles']['max'])} | {pc(p['largestManagerShareOfLegUsd'])} |")
    out += ["", "### Where the legs traded, and their size against pool volume", "",
            "| Pool | same_pool USD | v3_route USD | implied USD (estimated) | Pool swap volume USD | Legs / volume |", "|---|---:|---:|---:|---:|---:|"]
    for k in keys:
        b, t = P[k]["legUsdBySource"], P[k]["legs"]["totalUsd"]
        out.append(f"| {k} | " + " | ".join(f"{f0(b[x])} ({pc(b[x] / t)})" for x in ("same_pool", "v3_route", "implied")) +
                   f" | {f0(P[k]['poolSwapVolumeUsd'])} | {100 * P[k]['legUsdShareOfPoolVolume']:.3f}% |")
    out += ["", "### Manager classes", "", "| Pool | Class | Managers | Rebalances | With a leg | Leg USD |", "|---|---|---:|---:|---:|---:|"]
    for k in keys:
        for c, v in P[k]["byClass"].items():
            out.append(f"| {k} | {c} | {v['managers']} | {v['rebalances']} | {v['legs']} | {f0(v['usd'])} |")
    out += ["", "### Peer overlap (share of leg USD nettable against an opposite leg, |dt| <= W; legs matched and USD in brackets)", "",
            "| Pool | Rule | Legs | " + " | ".join(f"W={w}m" for w in W) + " | Direction ceiling |", "|---|---|---:|" + "---:|" * (len(W) + 1)]
    cell = lambda pr, w: f"{100 * pr[w]['share']:.2f}% ({pr[w]['legsWithMatch']}, {f0(pr[w]['matchedUsd'])})"
    for k in keys:
        for label, name in (("different manager", "peer"), ("any two rebalance txs (upper bound)", "peerAnyManager")):
            out.append(f"| {k} | {label} | {P[k]['legs']['count']} | " + " | ".join(cell(P[k][name], w) for w in W) + f" | {pc(P[k]['peerDirectionCeiling'])} |")
    for label, pr in (("different manager", summary["crossPoolPeer"]), ("any two rebalance txs (upper bound)", summary["crossPoolPeerAnyManager"])):
        out.append(f"| three pools pooled (not same-pool) | {label} | {summary['allPools']['legs']['count']} | " + " | ".join(cell(pr, w) for w in W) + f" | {pc(summary['allPools']['peerDirectionCeiling'])} |")
    out += ["", "### Flow coverage (notional-weighted share of leg sell notional; legs fully covered in brackets)", "",
            "| Pool | Measure | " + " | ".join(f"W={w}m" for w in W) + " |", "|---|---|" + "---:|" * len(W)]
    for k in keys:
        fl, n = P[k]["flow"], P[k]["legsWithFullWindow"]
        rowsdef = (("partial fills, raw", "partialShare", "legsFullyCovered"), ("partial fills, net of own same-pool leg", "partialShareNetOfOwnLeg", "legsFullyCoveredNet"),
                   ("placebo: W minutes before", "partialSharePreWindowPlacebo", None), ("all-or-nothing (one swap >= leg)", "allOrNothingShare", "legsAllOrNothing"),
                   ("partial fills, flow used once", "partialShareSharedCapacity", None))
        for label, a, b in rowsdef:
            out.append(f"| {k} (n={n}) | {label} | " + " | ".join(pc(fl[w][a]) + (f" ({fl[w][b]})" if b else "") for w in W) + " |")
        out.append(f"| {k} (n={n}) | partial fills, raw, unweighted mean over legs | " + " | ".join(pc(P[k]["flowUnweightedMean"][w]) for w in W) + " |")
    out += ["", "### Time to full fill under partial fills (seconds after the rebalance block)", "",
            "| Pool | Variant | Filled / censored | p25 | p50 | p75 | p90 | p99 | max |", "|---|---|---:|---:|---:|---:|---:|---:|---:|"]
    for k in keys:
        for label, name in (("raw", "ttfSeconds"), ("net of own same-pool leg", "ttfNetSeconds")):
            t = P[k][name]
            out.append(f"| {k} | {label} | {t['filled']} / {t['censored']} | " + " | ".join(f0(t[q]) for q in ("p25", "p50", "p75", "p90", "p99", "max")) + " |")
    out += ["", "### Cost actually paid on exact legs", "",
            "| Pool | Leg source | Reference mid | Legs | USD | Cost USD | Notional-weighted bps | Median bps | p90 bps | Min / max bps |", "|---|---|---|---:|---:|---:|---:|---:|---:|---:|"]
    for k in keys:
        for src, c in (P[k].get("cost") or {}).items():
            out.append(f"| {k} | {src} | {c['reference']} | {c['legs']} | {f0(c['usd'])} | {f0(c['costUsd'])} | {f1(c['notionalWeightedBps'])} | {f1(c['medianBps'])} | {f1(c['p90Bps'])} | {f1(c['minBps'])} / {f1(c['maxBps'])} |")
    open(os.path.join(OUT, "tables.txt"), "w").write("\n".join(out) + "\n")
    return "\n".join(out)


def main():
    os.makedirs(OUT, exist_ok=True)
    pools = [Pool(p) for p in CFG["pools"]]
    groups = manager_groups(pools)
    all_rows, all_legs, summary = [], [], {"config": {k: CFG[k] for k in ("chainId", "fromBlock", "toBlock", "windowsMinutes")}, "pools": {}}
    for pool in pools:
        rows = classify(pool, groups, pools[0])
        legs = [r for r in rows if r["kind"] == "rebalance" and r["legSource"] != "none"]
        vaults = {r["owner"] for r in rows if r["owner"] not in NPMS}
        tape = flow_tape(pool, rows, vaults)
        end_ts = pool.block_ts[max(pool.block_ts)]
        flow_metrics(pool, legs, tape, end_ts)
        peers = {w: peer_overlap(legs, w) for w in WINDOWS}
        peers_any = {w: peer_overlap(legs, w, any_manager=True) for w in WINDOWS}
        shared = shared_capacity(legs, tape)
        s = summarize(pool.key, rows, legs, tape, peers, shared, peers_any)
        stable = "a1" if pool.cfg["wethIsToken0"] else "a0"
        s["poolSwapVolumeUsd"] = sum(abs(sw[stable]) for sw in pool.swaps) / 1e6
        s["legUsdShareOfPoolVolume"] = s["legs"]["totalUsd"] / s["poolSwapVolumeUsd"]
        s["window"] = {"firstBlockWithPoolLog": min(pool.block_ts), "lastBlockWithPoolLog": max(pool.block_ts),
                       "fromUtc": iso(pool.block_ts[min(pool.block_ts)]), "toUtc": iso(end_ts),
                       "days": (end_ts - pool.block_ts[min(pool.block_ts)]) / 86400, "swapLogs": len(pool.swaps)}
        summary["pools"][pool.key] = s
        all_rows += rows
        all_legs += legs

    # Cross-pool extension: same market (WETH against a USD stable), not the same pool.
    by_time = sorted(all_legs, key=lambda l: l["ts"])
    cross = {w: peer_overlap(by_time, w, direction=lambda l: l["sideWeth"]) for w in WINDOWS}
    cross_any = {w: peer_overlap(by_time, w, direction=lambda l: l["sideWeth"], any_manager=True) for w in WINDOWS}
    summary["crossPoolPeer"] = {w: {k: v for k, v in cross[w].items() if k != "pairs"} for w in WINDOWS}
    summary["crossPoolPeerAnyManager"] = {w: {k: v for k, v in cross_any[w].items() if k != "pairs"} for w in WINDOWS}
    summary["allPools"] = summarize("all", [r for r in all_rows], all_legs, None, cross, None)
    summary["allPools"].pop("peer"), summary["allPools"].pop("peerPairsAt60")

    summary = json.loads(json.dumps(summary, default=str))   # normalise keys the way the file stores them
    json.dump(summary, open(os.path.join(OUT, "summary.json"), "w"), indent=1)
    print(tables(summary))
    cols = ["pool", "poolAddress", "chainId", "tx", "block", "blockHash", "firstPoolLogIndex", "ts", "utc", "kind", "owner", "to", "from", "manager", "managerClass", "managerKey",
            "legSource", "sameSwaps", "otherV3Swaps", "otherKinds", "delta0", "delta1", "impliedOppositeSigns",
            "sideWeth", "sizeWeth", "sellToken0", "soldToken", "sold", "boughtToken", "bought", "usd", "midUsdPerWeth", "midPriceWad",
            "newTickLower", "newTickUpper",
            "execUsdPerWeth", "costBps", "feeBps", "refMidUsdPerWeth", "costRefBps", "liqShare", "truncated"]
    cols += [f"{k}{w}" for w in WINDOWS for k in ("cov", "covNet", "covPre", "aon")] + ["ttf", "ttfNet"]
    for name, data in (("rebalances.csv", all_rows), ("legs.csv", all_legs)):
        with open(os.path.join(OUT, name), "w", newline="") as f:
            wr = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
            wr.writeheader()
            for r in sorted(data, key=lambda r: (r["pool"], r["pos"])):
                wr.writerow({**r, "utc": iso(r["ts"])})
    with gzip.open(os.path.join(OUT, "pool_swaps.csv.gz"), "wt", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["pool", "block", "logIndex", "ts", "tx", "sender", "recipient", "amount0", "amount1", "sqrtPriceX96"])
        for pool in pools:
            for sw in pool.swaps:
                wr.writerow([pool.key, sw["pos"] // POS, sw["pos"] % POS, sw["ts"], sw["tx"], sw["sender"], sw["recipient"], sw["a0"], sw["a1"], sw["sqrtP"]])
    return summary


if __name__ == "__main__":
    s = main()
    for key, p in s["pools"].items():
        print(key, json.dumps({k: p[k] for k in ("rebalances", "rebalancesByLegSource", "managers", "managersWithLegs")}))
