import unittest
from model.study import CONFIG, ROOT, metrics, verify_refs, generate


class PublishedStudyTests(unittest.TestCase):
    def test_unpriced_independent_leg_suppresses_total(self):
        leg = {"baseline": "single-rfq", "netGainQuote": {"numerator": "12", "denominator": "1"}}
        study = {
            "summary": {"pathOrUri": "summary"},
            "evaluations": [{"selectedMode": "paired", "requestIds": ["a", "b"], "comparisons": [leg]}],
        }
        _, _, stats = metrics(study, {"summary": {"byInput": {}}})
        self.assertEqual(stats["missing"], 1)
        self.assertIsNone(stats["independentGainQuoteAtoms"])

    def test_mismatched_or_nonlocal_reference_fails(self):
        for path in [CONFIG, "../outside.json"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                verify_refs({"pathOrUri": path, "sha256": "0" * 64}, {})

    def test_published_studies_and_derivations_reproduce(self):
        for path, content in generate().items():
            with self.subTest(path=path):
                self.assertEqual((ROOT / path).read_bytes(), content)
