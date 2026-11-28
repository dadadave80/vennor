"""Reproducible, fully synthetic execution-cost scenarios."""

from decimal import Decimal, localcontext
from fractions import Fraction
import json

from model.economics import CPMMPool, Costs, compare_execution
from model.reference import Leg, WAD, match_legs


def _rational(value):
    value = Fraction(value)
    with localcontext() as context:
        context.prec = 80
        displayed = format(Decimal(value.numerator) / Decimal(value.denominator) / 10**6, ".6f")
    return {"numerator": str(value.numerator), "denominator": str(value.denominator),
            "usdcDisplay": displayed}


def _leg_value(value):
    return {
        "grossOutput": str(value.gross_output), "netOutput": str(value.net_output),
        "gasCostQuoteAtoms": _rational(value.gas_cost_quote),
        "solverCostQuoteAtoms": _rational(value.solver_cost_quote),
        "delayCostQuoteAtoms": _rational(value.delay_cost_quote),
        "netValueQuoteAtoms": _rational(value.net_value_quote),
        "minimumSatisfied": value.minimum_satisfied,
    }


def build_benchmarks():
    quote_wad = 2_000_000_000  # 2,000 USDC/WETH, accounting for 18/6 decimals.
    deep = CPMMPool(10_000 * WAD, 20_000_000 * 10**6, 30)
    thin = CPMMPool(100 * WAD, 200_000 * 10**6, 30)
    full = (Leg(True, 10 * WAD), Leg(False, 20_000 * 10**6))
    specifications = (
        ("deep_full_cross", deep, full, 1, None,
         "Opposite equal notionals; synthetic example of savings for both vaults."),
        ("partial_opposite", deep, (Leg(True, 10 * WAD), Leg(False, 6_000 * 10**6)), 1, None,
         "Only three WETH cross; seven WETH still use the external venue."),
        ("same_direction", deep, (Leg(True, 10 * WAD), Leg(True, 8 * WAD)), 1, None,
         "No crossing; equal external fills incur additional batch costs."),
        ("tiny_full_cross", deep, (Leg(True, WAD // 200), Leg(False, 10 * 10**6)), 1, None,
         "Perfectly opposed ten-dollar legs still lose to assumed overhead."),
        ("delay_overwhelms_savings", deep, full, 50, None,
         "An assumed 50bp waiting haircut overwhelms fee and impact savings."),
        ("asymmetric_solver_charge", deep, full, 1, (0, 4 * 10**16),
         "An eighty-dollar solver fee on leg 1 fails that leg despite positive total gain."),
        ("thin_pool_order_risk", thin, full, 1, None,
         "The second separate trade benefits from the first trade's price impact; disclose both orders."),
    )
    scenarios = []
    for name, pool, legs, delay_bps, custom_fees, description in specifications:
        separate_costs = (Costs(gas_units=220_000), Costs(gas_units=220_000))
        fees = custom_fees or tuple(10**6 if leg.zero_for_one else 5 * 10**14 for leg in legs)
        batch_costs = tuple(Costs(gas_units=260_000, solver_fee_out=fee, delay_bps=delay_bps)
                            for fee in fees)
        matched = match_legs(legs, quote_wad)
        runs = []
        for order in ((0, 1), (1, 0)):
            result = compare_execution(legs, quote_wad, pool, gas_price_wei=20 * 10**9,
                                       separate_costs=separate_costs, batch_costs=batch_costs,
                                       order=order)
            runs.append({
                "separateExecutionOrder": list(order),
                "separate": [_leg_value(value) for value in result.separate],
                "batch": [_leg_value(value) for value in result.batch],
                "gainsQuoteAtoms": [_rational(gain) for gain in result.gains_quote],
                "totalGainQuoteAtoms": _rational(result.total_gain_quote),
                "noVaultWorseOff": result.no_vault_worse_off, "acceptable": result.acceptable,
            })
        scenarios.append({
            "name": name, "description": description,
            "externalPool": {"reserve0": str(pool.reserve0), "reserve1": str(pool.reserve1),
                             "feeBps": pool.fee_bps},
            "legs": [{"zeroForOne": leg.zero_for_one, "amountIn": str(leg.amount_in),
                      "minOut": str(leg.min_out), "matchedInput": str(match.matched_input),
                      "crossOutput": str(match.cross_output), "residualInput": str(match.residual_input),
                      "batchSolverFeeOut": str(fee), "batchDelayBps": delay_bps}
                     for leg, match, fee in zip(legs, matched, fees)],
            "runs": runs,
        })
    return {
        "schemaVersion": 1, "evidenceType": "synthetic_model_not_measurement",
        "token0": {"symbol": "WETH", "decimals": 18},
        "token1": {"symbol": "USDC", "decimals": 6}, "quoteWad": str(quote_wad),
        "gasPriceWeiAssumed": str(20 * 10**9), "separateGasUnitsPerLegAssumed": "220000",
        "batchGasUnitsPerLegAssumed": "260000", "ownLpFeeRecaptureModeled": False,
        "assumptions": [
            "All liquidity, sizes, costs, and gas units are invented scenario inputs, not observations.",
            "An external constant-product venue is owned by neither vault; no own-LP fee recapture is credited.",
            "Each alternative starts with identical external reserves; both sequential execution orders are shown.",
            "Gas is valued as WETH at the fixed quote; it is assigned per leg, not debited on-chain by this model.",
            "Solver compensation is additional to the separately attributed gas; an all-in fee quote must not count gas again.",
            "Solver fees are denominated in the leg's output currency; waiting costs are explicit notional haircuts.",
            "No market drift, MEV, liquidity ranges, position-withdrawal effects, fee growth, or demand distribution is modeled.",
            "Acceptable means each leg's modeled value improves or ties its own baseline and its net output meets minOut.",
            "Positive total gain cannot compensate an individually losing vault.",
        ],
        "scenarios": scenarios,
    }


if __name__ == "__main__":
    print(json.dumps(build_benchmarks(), indent=2, sort_keys=True))
