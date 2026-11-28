"""The failures these tests target are described by their test names.

Small cases use literal results. Random cases compare the chosen match with
feasibility/maximality inequalities, not a second copy of the implementation.
"""

from fractions import Fraction
import random
import unittest

from model.reference import MAX_UINT256, WAD, Match, cross_at_quote, human_price_to_quote_wad


class CrossingTests(unittest.TestCase):
    def test_full_weth_usdc_match_uses_atomic_units(self):
        self.assertEqual(
            cross_at_quote(10**18, 2_000 * 10**6, 2_000_000_000),
            Match(10**18, 2_000 * 10**6, 0, 0),
        )

    def test_token0_limited_match_keeps_token1_residual(self):
        self.assertEqual(cross_at_quote(4, 20, 3 * WAD), Match(4, 12, 0, 8))

    def test_token1_limited_match_keeps_both_residuals(self):
        self.assertEqual(cross_at_quote(9, 10, 3 * WAD), Match(3, 9, 6, 1))

    def test_ceil_assigns_fractional_quote_surplus_to_token0_seller(self):
        self.assertEqual(cross_at_quote(3, 10, WAD // 2), Match(3, 2, 0, 8))

    def test_no_match_when_quote_budget_cannot_buy_one_token0_atom(self):
        self.assertEqual(cross_at_quote(7, 2, 3 * WAD), Match(0, 0, 7, 2))

    def test_empty_leg_never_creates_a_cross(self):
        for a, b in [(0, 0), (0, 100), (100, 0)]:
            with self.subTest(a=a, b=b):
                self.assertEqual(cross_at_quote(a, b, WAD), Match(0, 0, a, b))

    def test_quote_conversion_reverses_decimals_without_float_arithmetic(self):
        self.assertEqual(human_price_to_quote_wad(Fraction(2_000), 18, 6), 2_000_000_000)
        self.assertEqual(human_price_to_quote_wad(Fraction(1, 2_000), 6, 18), 500_000_000_000_000_000_000_000_000)
        self.assertEqual(
            cross_at_quote(2_000 * 10**6, 10**18, 500_000_000_000_000_000_000_000_000),
            Match(2_000 * 10**6, 10**18, 0, 0),
        )

    def test_nonrepresentable_human_quote_is_not_silently_rounded(self):
        with self.assertRaises(ValueError):
            human_price_to_quote_wad(Fraction(1, 3), 18, 18)

    def test_invalid_unsigned_inputs_and_zero_price_are_rejected(self):
        for amounts in [(-1, 1, WAD), (1, -1, WAD), (1, 1, 0), (1, 1, -1),
                        (MAX_UINT256 + 1, 1, WAD), (1, MAX_UINT256 + 1, WAD),
                        (1, 1, MAX_UINT256 + 1), (True, 1, WAD), (1.0, 1, WAD)]:
            with self.subTest(amounts=amounts), self.assertRaises(ValueError):
                cross_at_quote(*amounts)

    def test_uint256_extremes_do_not_overflow_intermediate_product(self):
        self.assertEqual(
            cross_at_quote(MAX_UINT256, MAX_UINT256, WAD),
            Match(MAX_UINT256, MAX_UINT256, 0, 0),
        )
        self.assertEqual(
            cross_at_quote(MAX_UINT256, MAX_UINT256, MAX_UINT256),
            Match(WAD, MAX_UINT256, MAX_UINT256 - WAD, 0),
        )
        # Fraction(1, WAD) permits a uint256 input whose product is wider than 256 bits.
        result = cross_at_quote(MAX_UINT256, MAX_UINT256, 1)
        self.assertEqual(result.matched0, MAX_UINT256)
        self.assertEqual(result.matched1, 115792089237316195423570985008687907853269984665640564039458)

    def test_small_exhaustive_match_is_the_largest_affordable_integer(self):
        for price in [WAD // 10, WAD // 2, WAD, 3 * WAD // 2, 3 * WAD, 11 * WAD]:
            rate = Fraction(price, WAD)
            for a in range(13):
                for b in range(13):
                    affordable = [x for x in range(a + 1) if x * rate <= b]
                    result = cross_at_quote(a, b, price)
                    self.assertEqual(result.matched0, max(affordable))
                    self._assert_conservation_and_rounding(a, b, rate, result)

    def test_seeded_large_inputs_preserve_conservation_rounding_and_maximality(self):
        rng = random.Random(0x4D414E44415445)
        for _ in range(2_000):
            a = rng.getrandbits(rng.randint(0, 256))
            b = rng.getrandbits(rng.randint(0, 256))
            price = rng.getrandbits(rng.randint(1, 256)) or 1
            rate = Fraction(price, WAD)
            result = cross_at_quote(a, b, price)
            self._assert_conservation_and_rounding(a, b, rate, result)
            if result.matched0 < a:
                self.assertGreater((result.matched0 + 1) * rate, b)

    def _assert_conservation_and_rounding(self, a, b, rate, result):
        self.assertEqual(result.matched0 + result.residual0, a)
        self.assertEqual(result.matched1 + result.residual1, b)
        self.assertGreaterEqual(result.residual0, 0)
        self.assertGreaterEqual(result.residual1, 0)
        if result.matched0 == 0:
            self.assertEqual(result.matched1, 0)
        else:
            surplus = result.matched1 - result.matched0 * rate
            self.assertGreaterEqual(surplus, 0)
            self.assertLess(surplus, 1)


if __name__ == "__main__":
    unittest.main()
