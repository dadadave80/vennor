"""Reconcile completed handler actions with Foundry's independent selector call counts."""
ACTIONS = ("activate", "swap", "paired", "single", "donate", "transferShares",
           "cancel", "replay", "partialExit", "finalExit", "openFlow", "flowSwap",
           "settleFlowSingle", "settleFlowPair", "closeFlow", "exitWithFlow", "pause")


def summarize(histories, campaign, config):
    runs = campaign["runs"]
    depth = config["invariant"]["depth"]
    if not config["invariant"]["fail_on_revert"] or campaign["reverts"] or campaign["workers"] != 1:
        raise ValueError("Invariant evidence requires one worker and zero unexpected reverts")
    if runs != config["invariant"]["runs"] or campaign["calls"] != runs * depth or not runs:
        raise ValueError("Invariant campaign did not complete the configured histories")
    # Pinned Forge also invokes afterInvariant when replaying the last passing history.
    if len(histories) == runs + 1 and histories[-1] == histories[-2]:
        histories = histories[:-1]
    if len(histories) != runs:
        raise ValueError("Invariant history count does not match the campaign")

    totals = {name: {"attempts": 0, "successes": 0} for name in ACTIONS}
    for row in histories:
        attempts, successes = row["attempts"], row["successes"]
        if len(attempts) != len(ACTIONS) or len(successes) != len(ACTIONS) or sum(attempts) != depth:
            raise ValueError("Incomplete action counters for invariant history")
        for name, calls, completed in zip(ACTIONS, attempts, successes):
            if type(calls) is not int or type(completed) is not int or not 0 <= completed <= calls:
                raise ValueError(f"Invalid counters for {name}")
            totals[name]["attempts"] += calls
            totals[name]["successes"] += completed

    for action, counts in totals.items():
        metric = campaign["metrics"][f"test/invariant/VennorHandler.sol:VennorHandler.{action}"]
        if counts["attempts"] != metric["calls"] or metric["reverts"] or metric["discards"]:
            raise ValueError(f"Handler counts disagree with Forge for {action}")
        if not counts["successes"]:
            raise ValueError(f"No completed {action} observed in the randomized campaign")
    return {"runs": runs, "depth": depth, "calls": campaign["calls"], "reverts": campaign["reverts"],
            "seed": config["fuzz"]["seed"], "workers": campaign["workers"], "actions": totals}
