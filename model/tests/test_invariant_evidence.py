import unittest

from scripts.invariant_evidence import ACTIONS, summarize


class InvariantEvidenceTests(unittest.TestCase):
    def test_last_replay_is_excluded_and_forge_metrics_must_reconcile(self):
        depth = len(ACTIONS)
        config = {"invariant": {"depth": depth, "runs": 2, "fail_on_revert": True}, "fuzz": {"seed": "0x01"}}
        metric = {f"test/invariant/VennorHandler.sol:VennorHandler.{a}":
                  {"calls": 2, "reverts": 0, "discards": 0} for a in ACTIONS}
        campaign = {"runs": 2, "calls": 2 * depth, "reverts": 0, "workers": 1, "metrics": metric}
        row = {"attempts": [1] * depth, "successes": [1] * depth}
        last = {"attempts": [1] * depth, "successes": [0] + [1] * (depth - 1)}
        stats = summarize([row, last, last], campaign, config)
        self.assertEqual(stats["actions"][ACTIONS[0]], {"attempts": 2, "successes": 1})
        with self.assertRaisesRegex(ValueError, "history count"):
            summarize([row, last, row], campaign, config)
        with self.assertRaisesRegex(ValueError, "No completed"):
            summarize([last, last], campaign, config)
        next(iter(metric.values()))["calls"] = 3
        with self.assertRaisesRegex(ValueError, "disagree"):
            summarize([row, last], campaign, config)
