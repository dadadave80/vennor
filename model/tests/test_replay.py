"""Regression vectors for the causal model, deliberately distinct from measured native v4 receipts."""

import copy
import json
import unittest
from pathlib import Path

from model.replay import (
    World,
    Unavailable,
    build_replay,
    cost_total,
    decision_time,
    digest,
    fill_branch,
    quote_digest_table,
    utc,
)

ROOT = Path(__file__).resolve().parents[2]


def inputs():
    return (
        json.loads((ROOT / "research/data/decisions.json").read_text()),
        json.loads((ROOT / "research/study-config.json").read_text()),
    )


def pin(rows):
    for r in rows:
        if r.get("intent"):
            r["intent"]["minPriceWad"] = r["intent"]["maxPriceWad"] = r["market"]["priceWad"]


class ReplayTests(unittest.TestCase):
    def test_invalid_money_is_rejected_even_for_an_empty_study(self):
        _, base = inputs()
        for key, bad in (
            ("markQuoteWad", "0"),
            ("poolFeeBps", "10001"),
            ("spreadBps", "-1"),
            ("maxWaitMs", "01"),
            ("maxCostQuote", 100),
            ("networkPayer", "unassigned"),
        ):
            c = copy.deepcopy(base)
            c["model"][key] = bad
            with self.subTest(key=key), self.assertRaises(ValueError):
                build_replay([], c)
        c = copy.deepcopy(base)
        c["model"]["costs"]["paired"]["network"] = "-50"
        with self.assertRaises(ValueError):
            build_replay([], c)

    def test_observed_request_cannot_inherit_synthetic_world(self):
        rows, config = inputs()
        r = rows[0]
        r["evidence"]["input"] = "inferred-history"
        s, files = build_replay([r], config)
        self.assertEqual(s["evaluations"][0]["selectedMode"], "not-executed")
        self.assertIn(
            "inferred-history:missing-provenance-specific-opening-and-costs", s["missingComponents"]
        )
        summary = files[s["summary"]["pathOrUri"]]
        self.assertEqual(summary["byInput"]["inferred-history"]["eligibleRoots"], 0)
        self.assertFalse(summary["exclusions"])

    def test_full_holdout_keeps_nonexecution_revision_cancellation_and_stale_dispositions(self):
        records, config = inputs()
        study, files = build_replay(records, config)
        summary = files[study["summary"]["pathOrUri"]]["byInput"]["synthetic"]
        self.assertEqual(summary["selectedPairs"], 0)
        self.assertEqual(summary["singleSelections"], 5)
        self.assertEqual(summary["eligibleRoots"], 7)
        self.assertEqual(summary["revisions"], 1)
        self.assertIn("open", summary["censoredRootIds"])
        reasons = [e["kind"] for e in files[study["lifecycleDataset"]["pathOrUri"]]]
        for kind in ["cancelled", "superseded", "stale-epoch"]:
            self.assertIn(kind, reasons)
        for k in ("studyConfig", "summary", "allRequestsDataset", "lifecycleDataset"):
            self.assertEqual(digest(files[study[k]["pathOrUri"]]), study[k]["sha256"])
        for e in study["evaluations"]:
            for c in e["comparisons"]:
                if c["missingComponents"]:
                    self.assertIsNone(c["netGainQuote"])

    def test_distinct_controlled_and_realistic_counterfactuals_preserve_equal_opening_state(self):
        records, config = inputs()
        rows = records[:2]
        pin(rows)
        study, files = build_replay(rows, config, output_prefix="research/results/unit")
        e = study["evaluations"][0]
        self.assertEqual(e["selectedMode"], "paired")
        self.assertEqual(len(e["comparisons"]), 4)
        self.assertEqual(len({c["initialState"]["sha256"] for c in e["comparisons"]}), 1)
        self.assertEqual({c["baseline"] for c in e["comparisons"]}, {"cross-disabled-batch", "single-rfq"})
        self.assertTrue(all(path.startswith("research/results/unit/") for path in files))
        reverse = next(v for k, v in files.items() if k.endswith("-reverse.json"))
        self.assertEqual(reverse["order"], ["opposed-quote", "opposed-base"])
        summary = files[study["summary"]["pathOrUri"]]
        self.assertEqual(summary["byInput"]["synthetic"]["matchedRoots"], 2)

    def test_withdrawn_lp_receives_no_own_fee_and_order_changes_each_entitlement(self):
        rows, config = inputs()
        rows = rows[:2]
        model = config["model"]
        model["spreadBps"] = "150"
        # Low-impact but fee-bearing pool is a better executable offer than the solver.
        model["poolFeeBps"] = "3"
        model["externalReserves"] = {"token0": str(10000 * 10**18), "token1": str(20000000 * 10**6)}
        w = World(model)
        a, b = [r["intent"]["vault"].lower() for r in rows]
        w.withdraw(a)
        w.native_swap(0, 10**18)
        self.assertEqual(w.fees[a], [0, 0])
        self.assertGreater(w.fees[b][0], 0)
        t = max(map(decision_time, rows))
        times = {r["requestId"]: t for r in rows}
        first, info = fill_branch(World(model), rows, "independent", times, [], {})
        reverse, other = fill_branch(World(model), rows[::-1], "independent", times, [], {})
        self.assertEqual({f["quoteId"] for f in info.values()}, {"model-native-route"})
        self.assertNotEqual(first.assets(a), reverse.assets(a))
        self.assertNotEqual(info["opposed-quote"]["buy"], other["opposed-quote"]["buy"])

    def test_operator_offer_is_checked_against_digest_direction_scope_time_and_missing_cost(self):
        rows, config = inputs()
        r = rows[0]
        t, rid = decision_time(r), r["requestId"]
        w = World(config["model"])
        hashes = quote_digest_table([r])
        m, i = r["market"], r["intent"]
        q = {
            "requestId": rid,
            "quoteId": "operator-net",
            "scope": "operator-alternative",
            "basis": "firm",
            "availableAt": utc(t),
            "expiresAt": utc(t + 10000),
            "asOf": m["block"],
            "poolId": i["poolId"],
            "clearinghouse": m["clearinghouse"],
            "chainId": m["block"]["chainId"],
            "intentDigest": hashes[rid],
            "counterpartyIntentDigest": None,
            "sellToken": m["currency0"]["address"],
            "buyToken": m["currency1"]["address"],
            "sellAmount": i["sellAmount"],
            "buyAmountGross": "2100000000",
            "explicitFeeQuote": "0",
            "includesNetworkCost": True,
        }

        def chosen(quote):
            return fill_branch(w, [r], "independent", {rid: t}, [quote], hashes)[1][rid]

        self.assertEqual(chosen(q)["quoteId"], q["quoteId"])
        for change in (
            {"asOf": {**m["block"], "hash": "0x" + "11" * 32}},
            {"intentDigest": "0x" + "00" * 32},
            {"availableAt": utc(t + 1)},
            {"sellAmount": "1"},
            {"scope": "paired-residual"},
            {"buyToken": q["sellToken"]},
        ):
            self.assertNotEqual(chosen({**q, **change})["quoteId"], q["quoteId"])
        w.model["costs"]["operator"]["other"] = None
        self.assertTrue(chosen(q)["unknownAlternative"])

    def test_missing_costs_and_funding_prevent_selection_and_sponsorship_changes_ranking(self):
        rows, config = inputs()
        rows = rows[:2]
        pin(rows)
        config["model"]["costs"]["paired"]["network"] = None
        study, files = build_replay(rows, config)
        self.assertNotIn("paired", [e["selectedMode"] for e in study["evaluations"]])
        self.assertIn("missing-comparison-cost", files[study["summary"]["pathOrUri"]]["routingReasons"])
        model = copy.deepcopy(config["model"])
        model["networkPayer"] = "sponsor"
        self.assertEqual(cost_total(model, "paired"), 0)
        model["solverAllowance"] = {"token0": "0", "token1": "0"}
        with self.assertRaisesRegex(Unavailable, "funded"):
            fill_branch(
                World(model), [rows[0]], "single", {rows[0]["requestId"]: decision_time(rows[0])}, [], {}
            )

    def test_future_cancellation_and_unready_peer_cannot_change_earlier_selection(self):
        rows, config = inputs()
        a, b = rows[:2]
        b["intent"]["validAfter"] = str(int(b["intent"]["validAfter"]) + 60)
        event = {**rows[-1], "requestId": a["requestId"], "at": utc(decision_time(a) + 11000)}
        study, files = build_replay([a, b, event], config)
        log = files[study["lifecycleDataset"]["pathOrUri"]]
        select = next(e for e in log if e["requestId"] == a["requestId"] and e["kind"] == "single-selected")
        self.assertEqual(select["at"], utc(decision_time(a) + 10000))
        self.assertEqual(
            files[files[study["summary"]["pathOrUri"]]["observedLifecycle"]["pathOrUri"]], [event]
        )


if __name__ == "__main__":
    unittest.main()
