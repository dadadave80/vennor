from fractions import Fraction
import random
import unittest

from model.reference import CostBudgetViolation, Leg, WAD, match_legs, quote_costs


class QuoteCostTests(unittest.TestCase):
    def test_each_stage_loss_and_quote_fee_is_owned_by_its_leg(self):
        costs = quote_costs((Leg(True, 9), Leg(False, 10)), 3 * WAD,
                            residual_outputs=(17, 0), explicit_fees_quote=(2, 1))
        self.assertEqual((costs[0].matched, costs[0].residual, costs[0].explicit_fee, costs[0].total),
                         (0, 1, 2, 3))
        self.assertEqual((costs[1].matched, costs[1].residual, costs[1].explicit_fee, costs[1].total),
                         (0, 1, 1, 2))

    def test_fractional_crossing_cost_is_charged_to_quote_seller(self):
        costs = quote_costs((Leg(True, 3), Leg(False, 2)), WAD // 2, (0, 0))
        self.assertEqual((costs[0].total, costs[1].total), (0, 1))
        with self.assertRaises(CostBudgetViolation) as raised:
            quote_costs((Leg(True, 3), Leg(False, 2)), WAD // 2, (0, 0), max_costs_quote=(0, 0))
        self.assertEqual((raised.exception.leg_index, raised.exception.actual), (1, 1))

    def test_profit_on_one_vault_cannot_replenish_the_other_budget(self):
        legs = (Leg(True, 10), Leg(True, 10))
        with self.assertRaises(CostBudgetViolation) as raised:
            quote_costs(legs, WAD, (20, 5), max_costs_quote=(0, 4))
        self.assertEqual(raised.exception.leg_index, 1)
        costs = quote_costs(legs, WAD, (20, 5), max_costs_quote=(0, 5))
        self.assertEqual((costs[0].total, costs[1].total), (0, 5))

    def test_profitable_residual_cannot_erase_rounding_loss_from_match(self):
        # Leg 1 pays 2 quote for 3 base at 1/2, losing 1/2 quote, rounded to 1.
        # Its remaining 8 quote buys 100 base, a large gain that is NOT netted.
        costs = quote_costs((Leg(True, 3), Leg(False, 10)), WAD // 2, (0, 100))
        self.assertEqual((costs[1].matched, costs[1].residual, costs[1].total), (1, 0, 1))

    def test_invalid_fees_and_budget_shapes_are_rejected(self):
        legs = (Leg(True, 10), Leg(False, 10))
        with self.assertRaises(ValueError):
            quote_costs(legs, WAD, (0, 0), explicit_fees_quote=(-1, 0))
        with self.assertRaises(ValueError):
            quote_costs(legs, WAD, (0, 0), max_costs_quote=(0,))

    def test_seeded_costs_cover_each_loss_by_less_than_one_quote_atom(self):
        random_source = random.Random(0xC057)
        for _ in range(500):
            legs = (Leg(True, random_source.randrange(100)), Leg(False, random_source.randrange(100)))
            price = random_source.randrange(1, 31) * WAD // 10
            residuals = (random_source.randrange(100), random_source.randrange(100))
            costs = quote_costs(legs, price, residuals)
            matches = match_legs(legs, price)
            rate = Fraction(price, WAD)
            for leg, matched, output, cost in zip(legs, matches, residuals, costs):
                input_rate, output_rate = (rate, 1) if leg.zero_for_one else (1, rate)
                losses = [max(Fraction(0), matched.matched_input * input_rate - matched.cross_output * output_rate),
                          max(Fraction(0), matched.residual_input * input_rate - output * output_rate)]
                self.assertEqual(cost.total, cost.matched + cost.residual)
                for exact, charged in zip(losses, (cost.matched, cost.residual)):
                    self.assertGreaterEqual(charged, exact)
                    self.assertLess(charged - exact, 1)


if __name__ == "__main__":
    unittest.main()
