from fractions import Fraction
import unittest

from model.economics import CPMMPool, Costs, compare_execution
from model.reference import Leg, WAD


class EconomicTests(unittest.TestCase):
    def setUp(self):
        self.pool = CPMMPool(1_000_000, 1_000_000, 100)
        self.legs = (Leg(True, 1_000), Leg(False, 1_000))

    def test_external_pool_fill_applies_fee_and_changes_reserves(self):
        out, updated = CPMMPool(1_000, 1_000, 30).swap(100, True)
        self.assertEqual(out, 90)
        self.assertEqual((updated.reserve0, updated.reserve1), (1_100, 910))

    def test_full_cross_is_compared_with_sequential_external_execution(self):
        result = compare_execution(self.legs, WAD, self.pool)
        self.assertEqual(tuple(x.gross_output for x in result.separate), (989, 990))
        self.assertEqual(tuple(x.gross_output for x in result.batch), (1_000, 1_000))
        self.assertEqual(result.gains_quote, (Fraction(11), Fraction(10)))
        self.assertTrue(result.acceptable)

    def test_fees_gas_and_delay_are_charged_once_to_the_correct_leg(self):
        result = compare_execution(
            self.legs, WAD, self.pool, gas_price_wei=1,
            separate_costs=(Costs(10, 1, 0), Costs(10, 1, 0)),
            batch_costs=(Costs(15, 3, 10), Costs(15, 3, 10)),
        )
        self.assertEqual(result.gains_quote, (Fraction(3), Fraction(2)))
        self.assertEqual(result.batch[0].gas_cost_quote, 15)
        self.assertEqual(result.batch[0].solver_cost_quote, 3)
        self.assertEqual(result.batch[0].delay_cost_quote, 1)

    def test_aggregate_gain_cannot_offset_one_vaults_economic_loss(self):
        result = compare_execution(self.legs, WAD, self.pool,
                                   batch_costs=(Costs(), Costs(solver_fee_out=20)))
        self.assertEqual(result.gains_quote, (Fraction(11), Fraction(-10)))
        self.assertEqual(result.total_gain_quote, 1)
        self.assertFalse(result.no_vault_worse_off)
        self.assertFalse(result.acceptable)

    def test_same_direction_cannot_claim_crossing_savings(self):
        legs = (Leg(True, 1_000), Leg(True, 1_000))
        result = compare_execution(legs, WAD, self.pool, gas_price_wei=1,
                                   batch_costs=(Costs(gas_units=3), Costs(gas_units=3)))
        self.assertEqual(tuple(x.gross_output for x in result.batch),
                         tuple(x.gross_output for x in result.separate))
        self.assertEqual(result.gains_quote, (Fraction(-3), Fraction(-3)))
        self.assertFalse(result.acceptable)

    def test_extra_cost_can_make_full_crossing_unattractive(self):
        result = compare_execution(self.legs, WAD, self.pool, gas_price_wei=1,
                                   batch_costs=(Costs(gas_units=20), Costs(gas_units=20)))
        self.assertEqual(result.gains_quote, (Fraction(-9), Fraction(-10)))
        self.assertFalse(result.acceptable)

    def test_baseline_order_is_not_hidden_or_averaged_away(self):
        result = compare_execution(self.legs, WAD, self.pool, order=(1, 0))
        self.assertEqual(tuple(x.gross_output for x in result.separate), (990, 989))
        self.assertEqual(result.gains_quote, (Fraction(10), Fraction(11)))

    def test_economic_gain_does_not_bypass_signed_output_minimum(self):
        legs = (Leg(True, 1_000, 1_001), Leg(False, 1_000))
        result = compare_execution(legs, WAD, self.pool)
        self.assertTrue(result.no_vault_worse_off)
        self.assertFalse(result.batch[0].minimum_satisfied)
        self.assertFalse(result.acceptable)

    def test_negative_costs_and_invalid_route_are_rejected(self):
        with self.assertRaises(ValueError):
            compare_execution(self.legs, WAD, self.pool, batch_costs=(Costs(-1), Costs()))
        with self.assertRaises(ValueError):
            CPMMPool(0, 1_000, 30).swap(100, True)
        with self.assertRaises(ValueError):
            CPMMPool(1_000, 1_000, 10_001).swap(100, True)
        with self.assertRaises(ValueError):
            compare_execution(self.legs, WAD, self.pool, order=(0, 0))


if __name__ == "__main__":
    unittest.main()
