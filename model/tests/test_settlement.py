import unittest

from model.reference import (
    WAD, Leg, LegMatch, ProtectionViolation, match_legs, settle_legs,
)


class SettlementTests(unittest.TestCase):
    def test_reversed_leg_order_preserves_the_token0_seller_rounding_rule(self):
        legs = (Leg(False, 10, 3), Leg(True, 3, 2))
        self.assertEqual(
            match_legs(legs, WAD // 2),
            (LegMatch(2, 3, 8), LegMatch(3, 2, 0)),
        )

    def test_same_direction_produces_no_internal_liquidity_or_claimed_saving(self):
        legs = (Leg(True, 10, 0), Leg(True, 20, 0))
        self.assertEqual(match_legs(legs, 2 * WAD), (LegMatch(0, 0, 10), LegMatch(0, 0, 20)))

    def test_each_residual_output_and_solver_fee_belongs_to_its_own_leg(self):
        # Cross: seller0 spends 3 and receives 9; seller1 spends 9 and receives 3.
        # Residuals: 6 token0 and 1 token1.  Deliberately different residual fills.
        legs = (Leg(True, 9, 19), Leg(False, 10, 6))
        result = settle_legs(legs, 3 * WAD, (12, 4), (2, 1))
        self.assertEqual(tuple(x.net_output for x in result), (19, 6))
        self.assertEqual(tuple(x.residual_input for x in result), (6, 1))
        self.assertEqual(tuple(x.residual_output for x in result), (12, 4))

    def test_full_cross_cannot_hide_a_solver_fee_above_one_vault_minimum(self):
        legs = (Leg(True, 10, 20), Leg(False, 20, 9))
        with self.assertRaises(ProtectionViolation) as failure:
            settle_legs(legs, 2 * WAD, (0, 0), (1, 0))
        self.assertEqual(failure.exception.leg_index, 0)
        self.assertEqual(failure.exception.actual, 19)
        self.assertEqual(failure.exception.minimum, 20)

    def test_profitable_other_vault_does_not_offset_a_failed_floor(self):
        # At the quote, vault0 misses by 1 quote atom while vault1 beats its floor
        # by 5 base atoms (=10 quote atoms).  Positive aggregate cannot rescue it.
        legs = (Leg(True, 10, 21), Leg(False, 20, 5))
        with self.assertRaises(ProtectionViolation) as failure:
            settle_legs(legs, 2 * WAD, (0, 0))
        self.assertEqual(failure.exception.leg_index, 0)

    def test_equality_with_each_minimum_is_accepted(self):
        legs = (Leg(True, 10, 20), Leg(False, 20, 10))
        self.assertEqual(tuple(x.net_output for x in settle_legs(legs, 2 * WAD, (0, 0))), (20, 10))

    def test_oversized_solver_charge_is_rejected_even_when_minimum_is_zero(self):
        legs = (Leg(True, 10, 0), Leg(False, 20, 0))
        with self.assertRaises(ValueError):
            settle_legs(legs, 2 * WAD, (0, 0), (21, 0))

    def test_input_validation_never_treats_an_integer_as_a_direction(self):
        with self.assertRaises(ValueError):
            match_legs((Leg(1, 10, 0), Leg(False, 20, 0)), WAD)

    def test_shape_and_unsigned_delivery_validation(self):
        legs = (Leg(True, 10, 0), Leg(False, 20, 0))
        for outputs in [(0,), (0, 0, 0), (-1, 0)]:
            with self.subTest(outputs=outputs), self.assertRaises(ValueError):
                settle_legs(legs, WAD, outputs)


if __name__ == "__main__":
    unittest.main()
