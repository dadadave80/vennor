import json
from fractions import Fraction
from pathlib import Path
import unittest

from model.benchmarks import build_benchmarks


def rational(value):
    return Fraction(int(value["numerator"]), int(value["denominator"]))


class BenchmarkTests(unittest.TestCase):
    def test_checked_in_benchmarks_match_the_generator(self):
        path = Path(__file__).resolve().parents[1] / "benchmarks.json"
        self.assertEqual(json.loads(path.read_text()), build_benchmarks())

    def cases(self):
        return {case["name"]: case for case in build_benchmarks()["scenarios"]}

    def case(self, name):
        cases = self.cases()
        self.assertIn(name, cases, "benchmark scenario is absent")
        return cases[name]

    def test_report_discloses_synthetic_inputs_and_both_execution_orders(self):
        report = build_benchmarks()
        self.assertEqual(report["evidenceType"], "synthetic_model_not_measurement")
        self.assertFalse(report["ownLpFeeRecaptureModeled"])
        self.assertEqual(len(report["scenarios"]), 7)
        for case in report["scenarios"]:
            self.assertEqual([run["separateExecutionOrder"] for run in case["runs"]], [[0, 1], [1, 0]])
        json.dumps(report)  # Integers/fractions must be serialized, never objects.

    def test_deep_full_cross_has_an_example_of_each_vault_benefiting(self):
        case = self.case("deep_full_cross")
        for run in case["runs"]:
            self.assertTrue(run["acceptable"])
            self.assertTrue(all(rational(gain) > 0 for gain in run["gainsQuoteAtoms"]))

    def test_same_direction_and_tiny_trades_do_not_claim_net_savings(self):
        for name in ("same_direction", "tiny_full_cross", "delay_overwhelms_savings"):
            for run in self.case(name)["runs"]:
                self.assertFalse(run["acceptable"], name)
                self.assertTrue(all(rational(gain) < 0 for gain in run["gainsQuoteAtoms"]), name)

    def test_positive_total_never_rescues_one_losing_vault(self):
        case = self.case("asymmetric_solver_charge")
        for run in case["runs"]:
            self.assertGreater(rational(run["totalGainQuoteAtoms"]), 0)
            self.assertLess(rational(run["gainsQuoteAtoms"][1]), 0)
            self.assertFalse(run["acceptable"])

    def test_thin_external_liquidity_exposes_counterfactual_order_risk(self):
        case = self.case("thin_pool_order_risk")
        run01, run10 = case["runs"]
        self.assertGreater(rational(run01["gainsQuoteAtoms"][0]), 0)
        self.assertLess(rational(run01["gainsQuoteAtoms"][1]), 0)
        self.assertLess(rational(run10["gainsQuoteAtoms"][0]), 0)
        self.assertGreater(rational(run10["gainsQuoteAtoms"][1]), 0)
        self.assertFalse(run01["acceptable"])
        self.assertFalse(run10["acceptable"])


if __name__ == "__main__":
    unittest.main()
