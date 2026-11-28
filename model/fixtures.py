"""Deterministic crossing vectors for Solidity differential tests."""

from dataclasses import asdict
from fractions import Fraction
import json
import random

from model.reference import MAX_UINT256, WAD, cross_at_quote

SEED = 0xC1EA12


def build_fixtures():
    fixed = [
        ("weth_usdc_full", 18, 6, 10**18, 2_000 * 10**6, 2_000_000_000),
        ("weth_usdc_token0_limited", 18, 6, 10**18, 3_000 * 10**6, 2_000_000_000),
        ("weth_usdc_token1_limited", 18, 6, 2 * 10**18, 1_000 * 10**6, 2_000_000_000),
        ("usdc_weth_reversed_decimals", 6, 18, 2_000 * 10**6, 10**18, 5 * 10**26),
        ("both_residuals_from_indivisibility", 0, 0, 9, 10, 3 * WAD),
        ("ceil_half_atom", 0, 0, 3, 10, WAD // 2),
        ("insufficient_quote_for_one_base_atom", 0, 0, 7, 2, 3 * WAD),
        ("one_weth_atom_relative_rounding_can_be_large", 18, 6, 1, 1, 2_000_000_000),
        ("empty_token0", 18, 6, 0, 1_000 * 10**6, 2_000_000_000),
        ("empty_token1", 18, 6, 10**18, 0, 2_000_000_000),
        ("uint256_equal_price", 18, 18, MAX_UINT256, MAX_UINT256, WAD),
        ("uint256_affordability_overflow", 18, 18, MAX_UINT256, MAX_UINT256, 1),
        ("uint256_high_price", 18, 18, MAX_UINT256, MAX_UINT256, MAX_UINT256),
    ]
    rng = random.Random(SEED)
    for index in range(64):
        fixed.append((f"seeded_{index:02d}", 18, 6,
                      rng.getrandbits(rng.randint(0, 256)),
                      rng.getrandbits(rng.randint(0, 256)),
                      rng.getrandbits(rng.randint(1, 256)) or 1))
    cases = []
    for name, d0, d1, amount0, amount1, quote in fixed:
        result = cross_at_quote(amount0, amount1, quote)
        surplus = Fraction(result.matched1) - Fraction(result.matched0 * quote, WAD)
        expected = {key: str(value) for key, value in asdict(result).items()}
        expected["roundingSurplus1Numerator"] = str(surplus.numerator)
        expected["roundingSurplus1Denominator"] = str(surplus.denominator)
        cases.append({"name": name, "token0Decimals": d0, "token1Decimals": d1,
                      "amount0": str(amount0), "amount1": str(amount1),
                      "quoteWad": str(quote), "expected": expected})
    return {
        "schemaVersion": 1,
        "model": "maximal integer match using exact rational affordability",
        "quoteConvention": "token1 atomic / token0 atomic, multiplied by 1e18",
        "integerEncoding": "amounts and prices are decimal strings, never JSON floats",
        "scale": str(WAD),
        "rounding": "ceil token1 payment; 0 <= surplus1 < 1 token1 atom; no retained dust",
        "seed": str(SEED),
        "cases": cases,
        "invalidCases": [
            {"name": "zero_price", "amount0": "1", "amount1": "1", "quoteWad": "0"},
            {"name": "negative_input", "amount0": "-1", "amount1": "1", "quoteWad": str(WAD)},
            {"name": "input_above_uint256", "amount0": str(MAX_UINT256 + 1),
             "amount1": "1", "quoteWad": str(WAD)},
        ],
    }


if __name__ == "__main__":
    print(json.dumps(build_fixtures(), indent=2, sort_keys=True))
