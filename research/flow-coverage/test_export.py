"""Headline values of the flow-coverage study, pinned as literals against summary.json and the web export.

  python3 -B -m unittest discover -s research/flow-coverage -p 'test_*.py' -v
"""
import hashlib, importlib.util, json, os, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SUMMARY = os.path.join(HERE, "derived", "summary.json")
EXPORT = os.path.join(os.path.dirname(os.path.dirname(HERE)), "web", "public", "flow-coverage.json")

SUMMARY_SHA1 = "cc779e356ff3140a310c3d4a252edee9aeea8550"
WINDOWS = ("1", "5", "30", "60")

# summary.json pools.<key>.flow.<W>.partialShare
COVERAGE = {
    "usdc-weth-500": (0.8793448927634135, 0.9994612759027505, 1.0, 1.0),
    "weth-usdt-3000": (0.16142384710545446, 0.37578537524480987, 0.8206090959636495, 0.8882924232289139),
    "usdc-weth-3000": (0.16173988306164594, 0.3215224166407458, 0.577121556948467, 0.7181610444472197),
}
COVERAGE_EXPORTED = {
    "usdc-weth-500": (0.879345, 0.999461, 1.0, 1.0),
    "weth-usdt-3000": (0.161424, 0.375785, 0.820609, 0.888292),
    "usdc-weth-3000": (0.16174, 0.321522, 0.577122, 0.718161),
}
# summary.json pools.<key>.peer.<W>.share (different manager)
PEER = {
    "usdc-weth-500": (0.0, 1.2144017865267047e-05, 2.7172458863547006e-05, 6.39728727889167e-05),
    "weth-usdt-3000": (0.0, 0.0001630194659735702, 0.01683581299527929, 0.03386948739015335),
    "usdc-weth-3000": (0.0, 4.961773195703343e-05, 0.00031125740245096546, 0.058690314312422984),
}
PEER_EXPORTED = {
    "usdc-weth-500": (0.0, 0.0, 0.0, 0.0001),
    "weth-usdt-3000": (0.0, 0.0002, 0.0168, 0.0339),
    "usdc-weth-3000": (0.0, 0.0, 0.0003, 0.0587),
}


def read(path):
    with open(path, "rb") as f:
        return f.read()


def load_export_module():
    spec = importlib.util.spec_from_file_location("flow_coverage_export_web", os.path.join(HERE, "export_web.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SummaryHeadlines(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = read(SUMMARY)
        cls.summary = json.loads(cls.raw)

    def test_summary_is_the_pinned_file(self):
        self.assertEqual(hashlib.sha1(self.raw).hexdigest(), SUMMARY_SHA1)

    def test_totals(self):
        a = self.summary["allPools"]
        self.assertEqual(a["rebalances"], 975)
        self.assertEqual(a["managers"], 115)
        self.assertEqual(a["legs"]["count"], 657)

    def test_coverage(self):
        for key, values in COVERAGE.items():
            got = tuple(self.summary["pools"][key]["flow"][w]["partialShare"] for w in WINDOWS)
            self.assertEqual(got, values, key)

    def test_peer_netting(self):
        for key, values in PEER.items():
            got = tuple(self.summary["pools"][key]["peer"][w]["share"] for w in WINDOWS)
            self.assertEqual(got, values, key)


class WebExport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = read(EXPORT)
        cls.export = json.loads(cls.raw)
        cls.pools = {p["key"]: p for p in cls.export["pools"]}

    def test_committed_file_is_a_fresh_export(self):
        self.assertEqual(load_export_module().render(), self.raw)

    def test_generated_from_summary(self):
        self.assertEqual(self.export["generatedFrom"], SUMMARY_SHA1)

    def test_totals(self):
        t = self.export["totals"]
        self.assertEqual((t["rebalances"], t["managers"], t["legs"]), (975, 115, 657))

    def test_pools_in_order(self):
        self.assertEqual([p["key"] for p in self.export["source"]["pools"]], list(COVERAGE))
        self.assertEqual(list(self.pools), list(COVERAGE))

    def test_coverage(self):
        for key, values in COVERAGE_EXPORTED.items():
            got = tuple(self.pools[key]["swapFlowCoverage"][w] for w in WINDOWS)
            self.assertEqual(got, values, key)
            self.assertEqual(values, tuple(round(v, 6) for v in COVERAGE[key]), key)

    def test_percentages_match_the_study_tables(self):
        summary = json.loads(read(SUMMARY))
        for key, p in self.pools.items():
            s = summary["pools"][key]
            for w in WINDOWS:
                for field, value, digits in (
                    ("swapFlowCoverage", s["flow"][w]["partialShare"], 1),
                    ("placeboCoverage", s["flow"][w]["partialSharePreWindowPlacebo"], 1),
                    ("peerNetting", s["peer"][w]["share"], 2),
                    ("peerNettingAnyTwoTransactions", s["peerAnyManager"][w]["share"], 2),
                ):
                    self.assertEqual(f"{100 * p[field][w]:.{digits}f}", f"{100 * value:.{digits}f}", (key, field, w))

    def test_peer_netting(self):
        for key, values in PEER_EXPORTED.items():
            got = tuple(self.pools[key]["peerNetting"][w] for w in WINDOWS)
            self.assertEqual(got, values, key)
            self.assertEqual(values, tuple(round(v, 4) for v in PEER[key]), key)

    def test_shares_are_fractions(self):
        for p in self.export["pools"]:
            for field in ("peerNetting", "peerNettingAnyTwoTransactions", "swapFlowCoverage", "placeboCoverage"):
                for w in WINDOWS:
                    self.assertTrue(0 <= p[field][w] <= 1, (p["key"], field, w))

    def test_caveats(self):
        caveats = self.export["caveats"]
        self.assertIsInstance(caveats, list)
        self.assertGreater(len(caveats), 0)
        self.assertTrue(all(isinstance(c, str) and c.strip() for c in caveats))


if __name__ == "__main__":
    unittest.main()
