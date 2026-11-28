from fractions import Fraction
import json
from math import floor
from pathlib import Path
import random
import unittest

from model.native_history import Vault, WAD, history


class NativeHistoryTests(unittest.TestCase):
    def test_checked_in_solidity_vectors_match_the_independent_history(self):
        reference = Path(__file__).resolve().parents[1] / "native_history.json"
        self.assertEqual(json.loads(reference.read_text()), history())

    def test_recurring_cost_includes_one_quote_atom_of_native_rounding(self):
        points = history()
        budgets = [
            int(points[step]["budget"])
            for step in ("active", "accrued", "directDonation", "firstFee", "secondFee")
        ]
        self.assertEqual(budgets, [10**9, 10**9, 10**9, 10**9 - 20, 10**9 - 52])
        self.assertEqual(points["peer"], points["accrued"])

    def test_seeded_redemption_histories_conserve_entitlement_with_bounded_native_dust(self):
        rng = random.Random(0xB0D6E7)
        for _ in range(100):
            vault = Vault()
            vault.install()
            for _ in range(3):
                vault.accrue(rng.randrange(1, WAD), rng.randrange(1, 10**6), vault.liquidity * 2)
            vault.manage(rng.randrange(100))
            for part in (rng.randrange(WAD // 10, WAD // 2), rng.randrange(WAD // 10, WAD // 2), None):
                before = vault.assets()
                shares = part or vault.supply
                expected_budget = floor(Fraction(vault.budget) * (1 - Fraction(shares, vault.supply)))
                paid = vault.redeem(shares)
                self.assertEqual(vault.budget, expected_budget)
                for prior, payout, retained in zip(before, paid, vault.assets()):
                    # Splitting the native position can cost one atom in the pair of rounded burns.
                    self.assertIn(prior - payout - retained, (0, 1) if vault.supply else (0,))
            self.assertEqual(
                (vault.liquidity, vault.assets(), vault.supply, vault.budget), (0, (0, 0), 0, 0)
            )
