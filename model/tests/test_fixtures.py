import json
from pathlib import Path
import unittest

from model.fixtures import build_fixtures


class FixtureTests(unittest.TestCase):
    def test_checked_in_crossing_vectors_match_the_generator(self):
        path = Path(__file__).resolve().parents[1] / "fixtures.json"
        self.assertEqual(json.loads(path.read_text()), build_fixtures())

    def test_full_match_fixture_has_literal_cross_language_result(self):
        cases = {case["name"]: case for case in build_fixtures()["cases"]}
        self.assertIn("weth_usdc_full", cases)
        self.assertEqual(cases["weth_usdc_full"]["expected"], {
            "matched0": "1000000000000000000", "matched1": "2000000000",
            "residual0": "0", "residual1": "0",
            "roundingSurplus1Numerator": "0", "roundingSurplus1Denominator": "1",
        })

    def test_uint256_and_sub_atom_rounding_survive_json_roundtrip(self):
        decoded = json.loads(json.dumps(build_fixtures()))
        cases = {case["name"]: case for case in decoded["cases"]}
        self.assertIn("uint256_affordability_overflow", cases)
        case = cases["uint256_affordability_overflow"]
        self.assertEqual(case["expected"]["matched0"],
                         "115792089237316195423570985008687907853269984665640564039457584007913129639935")
        self.assertEqual(case["expected"]["matched1"],
                         "115792089237316195423570985008687907853269984665640564039458")
        self.assertIn("ceil_half_atom", cases)
        self.assertEqual(cases["ceil_half_atom"]["expected"]["roundingSurplus1Numerator"], "1")
        self.assertEqual(cases["ceil_half_atom"]["expected"]["roundingSurplus1Denominator"], "2")


if __name__ == "__main__":
    unittest.main()
