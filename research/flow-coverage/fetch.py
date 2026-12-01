"""Fetch and cache raw chain data for the pinned study in config.json.

Standard library only. Every network response that feeds the numbers is cached under raw/ and
never refetched once present, so analyze.py is reproducible offline from the cache.

  python3 fetch.py            # logs for every pool, then receipts for candidate rebalance txs
"""
import gzip, json, os, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = json.load(open(os.path.join(HERE, "config.json")))
RAW = os.path.join(HERE, "raw", CFG["chainName"])

T_SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
T_MINT = "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde"
T_BURN = "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c"
T_COLLECT = "0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0"


def post(url, payload, timeout=120):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"content-type": "application/json", "user-agent": "curl/8"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read())
        except Exception:
            return {"error": {"message": f"HTTP {e.code}"}}
    except Exception as e:
        return {"error": {"message": str(e)[:200]}}


def get_logs(pool, b, e):
    """All logs emitted by `pool` in [b, e]; bisects when the provider caps the result size."""
    d = os.path.join(RAW, "logs", pool)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, f"{b}_{e}.json.gz")
    if os.path.exists(p):
        return json.load(gzip.open(p, "rt"))
    msg = ""
    for attempt in range(6):
        for url in CFG["logsRpc"]:
            r = post(url, {"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs",
                           "params": [{"address": pool, "fromBlock": hex(b), "toBlock": hex(e)}]})
            if isinstance(r, dict) and "result" in r:
                json.dump(r["result"], gzip.open(p, "wt"))
                return r["result"]
            msg = json.dumps(r)[:300]
            if "more than" in msg or "range too large" in msg.lower():
                if e == b:
                    raise RuntimeError(msg)
                m = (b + e) // 2
                return get_logs(pool, b, m) + get_logs(pool, m + 1, e)
        time.sleep(4 * (attempt + 1))
    raise RuntimeError(f"eth_getLogs {pool} {b}-{e}: {msg}")


def pool_logs(pool):
    out, b = [], CFG["fromBlock"]
    while b <= CFG["toBlock"]:
        e = min(b + CFG["logChunkBlocks"] - 1, CFG["toBlock"])
        out += get_logs(pool, b, e)
        print(f"\r  {pool[:10]} to block {e}: {len(out)} logs", end="", file=sys.stderr)
        b = e + 1
    print(file=sys.stderr)
    return out


def batch_call(calls, size=40):
    out = []
    for k in range(0, len(calls), size):
        part = calls[k:k + size]
        payload = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(part)]
        for attempt in range(8):
            url = CFG["batchRpc"][attempt % len(CFG["batchRpc"])]
            r = post(url, payload)
            if isinstance(r, list) and len(r) == len(part) and all(x.get("result") is not None for x in r):
                r.sort(key=lambda x: x["id"])
                out += [x["result"] for x in r]
                break
            time.sleep(2 * (attempt + 1))
        else:
            raise RuntimeError(f"batch failed: {json.dumps(r)[:300]}")
    return out


def receipts(txs):
    d = os.path.join(RAW, "receipts")
    os.makedirs(d, exist_ok=True)
    missing = [t for t in txs if not os.path.exists(os.path.join(d, t + ".json.gz"))]
    for k in range(0, len(missing), 40):
        part = missing[k:k + 40]
        for t, r in zip(part, batch_call([("eth_getTransactionReceipt", [t]) for t in part])):
            json.dump(r, gzip.open(os.path.join(d, t + ".json.gz"), "wt"))
        print(f"\r  receipts {k + len(part)}/{len(missing)}", end="", file=sys.stderr)
    if missing:
        print(file=sys.stderr)
    return {t: json.load(gzip.open(os.path.join(d, t + ".json.gz"), "rt")) for t in txs}


def candidate_rebalance_txs(logs):
    """Transactions in which one pool-level owner burns liquidity > 0 and mints liquidity > 0."""
    seen = {}
    for l in logs:
        t0 = l["topics"][0]
        if t0 not in (T_MINT, T_BURN):
            continue
        data = l["data"][2:]
        liq = int(data[64:128], 16) if t0 == T_MINT else int(data[0:64], 16)
        if liq == 0:
            continue
        key = (l["transactionHash"], l["topics"][1])
        seen.setdefault(key, set()).add(t0)
    return sorted({tx for (tx, _), kinds in seen.items() if len(kinds) == 2})


def cached_calls(name, addresses, calls_for):
    """Cache per-address batches of read-only calls at 'latest' (immutable pool/proxy facts used for grouping)."""
    p = os.path.join(RAW, name + ".json")
    cache = json.load(open(p)) if os.path.exists(p) else {}
    missing = [a for a in addresses if a not in cache]
    if missing:
        n = len(calls_for(missing[0]))
        flat = [c for a in missing for c in calls_for(a)]
        res = []
        for k in range(0, len(flat), 40):
            part = flat[k:k + 40]
            payload = [{"jsonrpc": "2.0", "id": i, "method": m, "params": q} for i, (m, q) in enumerate(part)]
            for attempt in range(8):
                r = post(CFG["batchRpc"][attempt % len(CFG["batchRpc"])], payload)
                if isinstance(r, list) and len(r) == len(part):
                    r.sort(key=lambda x: x["id"])
                    res += [x.get("result") for x in r]
                    break
                time.sleep(2 * (attempt + 1))
            else:
                raise RuntimeError("batch failed")
        for i, a in enumerate(missing):
            cache[a] = res[n * i:n * i + n]
        json.dump(cache, open(p, "w"))
    return {a: cache[a] for a in addresses}


def pool_tokens(addresses):
    """token0, token1, fee for Uniswap-v3-ABI pools seen in receipts (None when the call reverts)."""
    raw = cached_calls("pool_tokens", addresses, lambda a: [
        ("eth_call", [{"to": a, "data": "0x0dfe1681"}, "latest"]),
        ("eth_call", [{"to": a, "data": "0xd21220a7"}, "latest"]),
        ("eth_call", [{"to": a, "data": "0xddca3f43"}, "latest"])])
    out = {}
    for a, (t0, t1, fee) in raw.items():
        ok = t0 and t1 and len(t0) == 66 and len(t1) == 66
        out[a] = {"token0": "0x" + t0[-40:], "token1": "0x" + t1[-40:],
                  "fee": int(fee, 16) if fee and len(fee) == 66 else None} if ok else None
    return out


def proxy_targets(addresses):
    """EIP-1967 implementation and beacon slots, used only to group proxies that share code."""
    raw = cached_calls("proxy_slots", addresses, lambda a: [
        ("eth_getStorageAt", [a, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "latest"]),
        ("eth_getStorageAt", [a, "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50", "latest"])])
    out = {}
    for a, (impl, beacon) in raw.items():
        out[a] = {"impl": "0x" + impl[-40:] if impl and int(impl, 16) else None,
                  "beacon": "0x" + beacon[-40:] if beacon and int(beacon, 16) else None}
    return out


def labels(addresses):
    """Best-effort contract names from a public explorer. Labels only: no number depends on them."""
    d = os.path.join(RAW, "labels")
    os.makedirs(d, exist_ok=True)
    out = {}
    for a in addresses:
        p = os.path.join(d, a + ".json")
        if not os.path.exists(p):
            req = urllib.request.Request(CFG["labelApi"] + a, headers={"user-agent": "curl/8", "accept": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    body = json.loads(r.read())
            except Exception as e:
                body = {"error": str(e)[:120]}
            if "error" not in body:
                json.dump(body, open(p, "w"))
            time.sleep(0.25)
        else:
            body = json.load(open(p))
        out[a] = body
    return out


if __name__ == "__main__":
    for pool in CFG["pools"]:
        logs = pool_logs(pool["address"])
        txs = candidate_rebalance_txs(logs)
        print(f"{pool['key']}: {len(logs)} logs, {len(txs)} candidate rebalance txs", file=sys.stderr)
        receipts(txs)
