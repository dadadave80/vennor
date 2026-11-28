import unittest

from model.controls import build_controls


class ControlTests(unittest.TestCase):
    def test_original_measurements_and_charge_attribution(self):
        report = build_controls()["historical"]
        self.assertEqual(
            report["source"]["sha256"], "134c123995e317abb620895269a0247514bad6f1fbd3e0765b08bd013d80ce24"
        )
        self.assertEqual(
            [r["callGas"] for r in report["scenarios"]], ["1720028", "1714663", "1660082", "1660013"]
        )
        opposing, same = report["comparisons"]
        self.assertEqual(opposing["routingReduction"], {"numerator": "8", "denominator": "9"})
        self.assertEqual(opposing["perVaultChargedCostDeltaQuoteAtoms"], ["4800000", "4800000"])
        self.assertEqual(opposing["chargedCostDeltaQuoteAtoms"], "9600000")
        self.assertEqual(opposing["extraCallGas"], "5365")
        self.assertEqual(same["extraCallGas"], "69")
        self.assertEqual(same["inventoryAvoidedBaseAtoms"], "0")
        self.assertIsNone(opposing["netGainQuote"])
        self.assertTrue(opposing["missingComponents"])

    def test_all_seven_model_controls_keep_both_orders_and_individual_losses(self):
        synthetic = build_controls()["synthetic"]
        scenarios = {s["name"]: s for s in synthetic["scenarios"]}
        self.assertEqual(len(scenarios), 7)
        for row in scenarios.values():
            self.assertEqual([r["order"] for r in row["runs"]], [[0, 1], [1, 0]])
        asymmetric = scenarios["asymmetric_solver_charge"]["runs"][0]
        self.assertGreater(int(asymmetric["totalGainQuoteAtoms"]["numerator"]), 0)
        self.assertTrue(any(int(x["numerator"]) < 0 for x in asymmetric["gainsQuoteAtoms"]))
        self.assertFalse(asymmetric["acceptable"])
        self.assertNotEqual(*[r["gainsQuoteAtoms"] for r in scenarios["thin_pool_order_risk"]["runs"]])
