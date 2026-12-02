import copy
from fractions import Fraction
import unittest

from model.comparison import compare_vault_outcomes, total_entitlement


SOURCE = {"pathOrUri": "fixture://outcomes", "sha256": "01" * 32}
VAULT = "0x" + "12" * 20
OBJECTIVE = "0x" + "ab" * 32


def atoms(base, quote):
    return {"token0": str(base), "token1": str(quote)}


def cost(kind, amount=0, payer="operator", representation="additional"):
    x = Fraction(amount)
    return {
        "kind": kind,
        "amountQuote": {"numerator": str(x.numerator), "denominator": str(x.denominator)},
        "payer": payer,
        "representation": representation,
        "basis": "modelled",
        "scope": kind,
        "artifact": SOURCE,
    }


def inputs(baseline="single-rfq"):
    selected = {
        "requestId": "request-1",
        "vault": VAULT,
        "initialState": SOURCE,
        "objectiveDigest": OBJECTIVE,
        "readyAt": "2026-11-28T00:00:00.000Z",
        "executedAt": "2026-11-28T00:00:02.000Z",
        "evaluationAt": "2026-11-28T00:00:10.000Z",
        "markQuoteWad": "2000000000",
        "matchedInput": "2",
        "residualInput": "7",
        "assetsAfter": atoms(0, 100),
        "operatorLimitsPassed": True,
        "evidence": {"execution": "model", "input": "synthetic", "review": "none", "artifacts": [SOURCE]},
    }
    alt = {
        **copy.deepcopy(selected),
        "baseline": baseline,
        "alternativeInputs": SOURCE,
        "alternativeOrder": ["request-1"],
    }
    lines = [cost(k) for k in ("network", "solver", "delay", "other")]
    return (
        selected,
        alt,
        {
            "vennor": lines,
            "alternative": copy.deepcopy(lines),
            "gasScope": "model",
            "gasAllocationRule": "Each operator bears its declared additional costs",
        },
    )


class ComparisonTests(unittest.TestCase):
    def test_entitlement_amounts_use_canonical_uint256_strings(self):
        for value in (True, 1, "01", "-1", "1.0", str(2**256)):
            with self.subTest(value=value), self.assertRaises(ValueError):
                total_entitlement({"token0": value, "token1": "0"}, atoms(0, 0), atoms(0, 0))

    def test_positive_total_does_not_hide_a_losing_eligible_vault(self):
        gains = []
        for delta in [19, -15]:
            selected, alt, costs = inputs()
            selected["assetsAfter"] = atoms(0, 100 + delta)
            row = compare_vault_outcomes(selected, alt, costs)
            gains.append(int(row["netGainQuote"]["numerator"]))
        self.assertEqual(gains, [19, -15])
        self.assertEqual(sum(gains), 4)

    def test_exact_marks_and_partial_fee_ownership_enter_entitlement_once(self):
        a, b, c = inputs()
        a["assetsAfter"] = atoms(1, 100)
        b["assetComponents"] = {"idle": atoms(0, 81), "principal": atoms(0, 19), "accruedFees": atoms(0, 3)}
        b["assetsAfter"] = total_entitlement(*b["assetComponents"].values())
        result = compare_vault_outcomes(a, b, c)
        expected = Fraction(2_000_000_000, 10**18) - 3
        self.assertEqual(
            result["netGainQuote"],
            {"numerator": str(expected.numerator), "denominator": str(expected.denominator)},
        )
        b["assetsAfter"]["token1"] = "106"
        self.assertIsNone(compare_vault_outcomes(a, b, c)["netGainQuote"])

    def test_embedded_all_in_gas_and_sponsored_amounts_are_not_additional_operator_cost(self):
        a, b, c = inputs()
        a["includesNetworkCost"] = True
        c["vennor"][0] = cost("network", 5, "operator", "embedded-in-assets")
        c["vennor"][1] = cost("solver", 80, "sponsor")
        c["alternative"][3] = cost("other", Fraction(1, 3), "vault")
        result = compare_vault_outcomes(a, b, c)
        self.assertEqual(result["netGainQuote"], {"numerator": "1", "denominator": "3"})
        c["vennor"][0] = cost("network", 5)
        self.assertIsNone(compare_vault_outcomes(a, b, c)["netGainQuote"])

    def test_missing_cost_or_duplicate_charge_returns_null_with_source_amounts(self):
        a, b, c = inputs()
        c["vennor"].pop()
        c["alternative"].append(cost("network", 2))
        result = compare_vault_outcomes(a, b, c)
        self.assertIsNone(result["netGainQuote"])
        self.assertGreaterEqual(len(result["missingComponents"]), 2)
        self.assertEqual(result["assetsAfterVennor"], atoms(0, 100))

    def test_controlled_runs_require_equal_execution_time_but_independent_runs_can_act_at_readiness(self):
        for baseline in ["cross-disabled-batch", "single-rfq", "operator-current"]:
            a, b, c = inputs(baseline)
            b["executedAt"] = "2026-11-28T00:00:01.000Z"
            result = compare_vault_outcomes(a, b, c)
            self.assertEqual(result["elapsedWaitMs"], "2000")
            self.assertEqual(result["netGainQuote"] is None, baseline == "cross-disabled-batch")
        a, b, c = inputs()
        b["objectiveDigest"] = "0x" + "42" * 32
        self.assertIsNone(compare_vault_outcomes(a, b, c)["netGainQuote"])
        self.assertEqual(len(compare_vault_outcomes(a, b, c)["missingComponents"]), 1)

    def test_bad_atoms_unknown_payers_and_malformed_dates_are_rejected(self):
        a, b, c = inputs()
        for bad in [1.0, "-1", "01", True]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                compare_vault_outcomes({**a, "assetsAfter": {"token0": bad, "token1": "99"}}, b, c)
        c["vennor"][0]["payer"] = "invented"
        with self.assertRaises(ValueError):
            compare_vault_outcomes(a, b, c)

    def test_independent_reserve_changes_and_fee_ownership_make_quote_order_observable(self):
        from model.economics import CPMMPool

        def branch(order):
            pool = CPMMPool(reserve0=1000, reserve1=1600, fee_bps=100)
            quote_paid = {}
            fee0 = 0
            for request in order:
                amount = {"request-1": 100, "request-2": 200}[request]
                quote_paid[request], pool = pool.swap(amount, True)
                # Vault 1 owns half of the external venue until it removes that position for its action.
                if request == "request-2" and "request-1" not in quote_paid:
                    fee0 += amount * pool.fee_bps // 10000 // 2
            return total_entitlement(atoms(0, quote_paid["request-1"]), atoms(0, 0), atoms(fee0, 0))

        gains = []
        for order in [["request-1", "request-2"], ["request-2", "request-1"]]:
            selected, alternative, costs = inputs()
            alternative["alternativeOrder"] = order
            alternative["assetsAfter"] = branch(order)
            selected["markQuoteWad"] = alternative["markQuoteWad"] = str(10**18)
            row = compare_vault_outcomes(selected, alternative, costs)
            self.assertEqual(row["alternativeOrder"], order)
            gains.append(int(row["netGainQuote"]["numerator"]))
        self.assertLess(gains[0], gains[1])

    def test_material_uncertainty_and_modeled_delay_cannot_disappear(self):
        a, b, c = inputs()
        c["missingComponents"] = ["range-fee-exposure-outside-model"]
        a["delayInAssets"] = True
        c["vennor"][2] = cost("delay", Fraction(1, 2))
        before = copy.deepcopy((a, b, c))
        result = compare_vault_outcomes(a, b, c)
        self.assertIsNone(result["netGainQuote"])
        self.assertIn("range-fee-exposure-outside-model", result["missingComponents"])
        self.assertIn("vennor:delay-already-in-assets", result["missingComponents"])
        self.assertEqual(before, (a, b, c))

    def test_unfunded_alternative_cannot_establish_a_gain(self):
        a, b, c = inputs()
        b["operatorLimitsPassed"] = False
        result = compare_vault_outcomes(a, b, c)
        self.assertIsNone(result["netGainQuote"])
        self.assertIn("alternative-outside-operator-limits", result["missingComponents"])
