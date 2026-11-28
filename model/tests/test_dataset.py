import unittest
from copy import deepcopy
from pathlib import Path

from model.dataset import (
    coverage_summary,
    freeze_dataset,
    record_digest,
    strict_json_loads,
    uint_valid,
    validate_record,
)


class DatasetTests(unittest.TestCase):
    def test_no_events_has_no_claim_to_coverage(self):
        universe = {
            "chainId": "31337",
            "poolId": "0x" + "11" * 32,
            "windowStart": "2026-11-01T00:00:00.000Z",
            "windowEnd": "2026-11-01T01:00:00.000Z",
        }
        frozen = freeze_dataset([], universe)
        self.assertIsNone(coverage_summary(frozen, [])["byInput"]["synthetic"]["countCoverage"])

    def test_wire_amounts_are_strings_only(self):
        for value in (True, 1, "01", "-1", "1.0", str(2**256)):
            self.assertFalse(uint_valid(value))


BASE = Path(__file__).resolve().parents[2] / "research"


class StudyLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.c = strict_json_loads((BASE / "study-config.json").read_text())
        records = strict_json_loads((BASE / "data/decisions.json").read_text())
        self.rows = {r.get("decisionId", r.get("eventId")): r for r in records}
        self.a = deepcopy(self.rows["decision-opposed-base"])

    def test_future_inputs_wrong_universe_and_missing_bounds_are_explicit(self):
        bad = deepcopy(self.a)
        del bad["intent"]["maxActionCostQuote"]
        later = deepcopy(self.a)
        later["availableAt"] = "2026-11-01T01:00:00.001Z"
        oracle = deepcopy(self.a)
        oracle["fieldProvenance"]["intent"]["availableAt"] = "2026-11-01T00:00:31.000Z"
        f = freeze_dataset(
            [bad, later, oracle, self.rows["decision-hold"], self.rows["decision-incomplete"]], self.c
        )
        self.assertEqual(len(f["decisions"]), 2)
        self.assertEqual(
            [r["reason"] for r in f["exclusions"]], ["after-window", "invalid-record", "invalid-record"]
        )
        self.assertNotEqual(validate_record(oracle), [])
        summary = coverage_summary(f, [])["byInput"]["synthetic"]
        self.assertEqual((summary["insufficientData"], summary["holds"]), (1, 1))
        foreign = freeze_dataset([self.a], {**self.c, "poolId": "0x" + "ee" * 32})
        self.assertEqual(foreign["exclusions"][0]["reason"], "wrong-pool")
        self.assertEqual(foreign["exclusions"][0]["sourceDigest"], record_digest(self.a))

    def test_cancellations_and_revisions_remain_in_root_denominator(self):
        rows = [
            self.a,
            self.rows["decision-withdrawn"],
            self.rows["decision-revised"],
            self.rows["decision-revised-v2"],
            self.rows["operator-cancel-withdrawn"],
            self.a,
        ]
        event = {
            **self.rows["operator-cancel-withdrawn"],
            "requestId": self.a["requestId"],
            "at": self.a["availableAt"],
            "kind": "settled",
            "mode": "paired",
            "eventId": "fill",
        }
        f = freeze_dataset(rows + [event], self.c)
        q = self.a["intent"]["sellAmount"]
        observed = coverage_summary(
            f, [{"requestId": self.a["requestId"], "matchedInput": q, "residualInput": "0"}]
        )
        s = observed["byInput"]["synthetic"]
        self.assertEqual(
            (f["duplicateCount"], s["eligibleRoots"], s["eligibleVersions"], s["revisions"]), (1, 3, 4, 1)
        )
        self.assertEqual(s["lifecycleCounts"]["cancelled"], 1)
        self.assertEqual(s["countCoverage"], {"numerator": "1", "denominator": "3"})
        self.assertEqual(s["matchedTokenAtoms"], [q, "0"])
        incomplete = coverage_summary(f, [])["byInput"]["synthetic"]
        for key in ("notionalCoverage", "matchedRoots", "matchedTokenAtoms", "externallyExecutedQuoteAtoms"):
            self.assertIsNone(incomplete[key])
        self.assertEqual(incomplete["missingSettlementQuantities"], [self.a["requestId"]])
        with self.assertRaisesRegex(ValueError, "disagrees"):
            coverage_summary(
                f, [{"requestId": self.a["requestId"], "matchedInput": "1", "residualInput": "0"}]
            )

    def test_changed_objective_or_conflicting_identity_cannot_overwrite_raw_evidence(self):
        original = self.rows["decision-revised"]
        conflicting = deepcopy(original)
        conflicting["intent"]["nonce"] = "321"
        result = freeze_dataset([conflicting, original], self.c)
        self.assertFalse(result["decisions"])
        self.assertEqual(len(result["exclusions"]), 2)
        revision = deepcopy(self.rows["decision-revised-v2"])
        revision["intent"]["sellAmount"] = "3"
        result = freeze_dataset([original, revision], self.c)
        self.assertEqual(result["eligibleRequestIds"], [original["requestId"]])
        self.assertEqual(result["exclusions"][0]["reason"], "invalid-revision")

    def test_as_of_cutoff_isolated_from_later_cancellation_and_revisions(self):
        rows = [self.rows["decision-withdrawn"], self.rows["operator-cancel-withdrawn"]]
        result = freeze_dataset(rows, {**self.c, "windowEnd": rows[0]["availableAt"]})
        self.assertEqual(result["lifecycle"], [])
        self.assertEqual(coverage_summary(result, [])["byInput"]["synthetic"]["stillOpenRoots"], 1)

    def test_input_groups_report_separate_denominators_and_zero_trade_has_null_notional(self):
        d = deepcopy(self.a)
        d["evidence"]["input"] = "inferred-history"
        d["intent"]["sellAmount"] = d["intent"]["minBuyAmount"] = "0"
        f = freeze_dataset([d], self.c)
        strata = coverage_summary(f, [])["byInput"]
        self.assertEqual(strata["synthetic"]["eligibleRoots"], 0)
        self.assertEqual(strata["inferred-history"]["eligibleRoots"], 1)
        self.assertIsNone(strata["inferred-history"]["notionalCoverage"])

    def test_duplicate_json_keys_and_float_wire_numbers_are_rejected_before_javascript(self):
        for bad in ('{"a":1,"a":2}', '{"x":1e2}', '{"x":NaN}'):
            with self.assertRaises(ValueError):
                strict_json_loads(bad)
        d = deepcopy(self.a)
        d["intent"]["nonce"] = 2**53 + 1
        self.assertEqual(validate_record(d), ["invalid-json-wire-number-or-type"])

    def test_later_ineligibility_cannot_preempt_an_earlier_routing_turn(self):
        observed = {
            **self.rows["operator-cancel-withdrawn"],
            "requestId": self.a["requestId"],
            "eventId": "later-ineligible",
            "kind": "ineligible",
        }
        f = freeze_dataset([self.a, observed], self.c)
        self.assertIn(self.a["requestId"], f["eligibleRequestIds"])
        self.assertGreater(f["lifecycle"][0]["at"], self.a["readyAt"])

    def test_late_conflicting_id_cannot_delete_an_earlier_observed_proposal(self):
        late = deepcopy(self.a)
        late["availableAt"] = "2026-11-01T00:45:00.000Z"
        late["intent"]["nonce"] = "1234"
        f = freeze_dataset([late, self.a], self.c)
        self.assertEqual(f["decisions"], [self.a])
        self.assertEqual(f["exclusions"][0]["reason"], "conflicting-id")
