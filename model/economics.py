"""Synthetic execution-cost comparison; not measured gas or market demand."""

from dataclasses import dataclass
from fractions import Fraction
from math import floor

from model.reference import Leg, WAD, match_legs


@dataclass(frozen=True)
class CPMMPool:
    reserve0: int
    reserve1: int
    fee_bps: int

    def swap(self, amount_in: int, zero_for_one: bool):
        """Fill on a synthetic external constant-product venue, retaining its fee.

        Neither modeled vault owns this external liquidity.  Native Uniswap v4
        positions, ticks, liquidity changes, and own-LP fee recapture are outside
        this illustration.  The rational fee calculation is intentionally not a
        claim to reproduce a particular deployed AMM's integer implementation.
        """
        for name, value in (("reserve0", self.reserve0), ("reserve1", self.reserve1)):
            _nonnegative_int(value, name)
            if value == 0:
                raise ValueError("external venue reserves must be positive")
        _nonnegative_int(self.fee_bps, "fee_bps")
        if self.fee_bps > 10_000:
            raise ValueError("fee_bps exceeds 10000")
        _nonnegative_int(amount_in, "amount_in")
        if type(zero_for_one) is not bool:
            raise ValueError("direction must be an explicit bool")
        if amount_in == 0:
            return 0, self
        reserve_in, reserve_out = ((self.reserve0, self.reserve1) if zero_for_one
                                   else (self.reserve1, self.reserve0))
        effective_input = Fraction(amount_in * (10_000 - self.fee_bps), 10_000)
        amount_out = floor(reserve_out * effective_input / (reserve_in + effective_input))
        next_in, next_out = reserve_in + amount_in, reserve_out - amount_out
        next_reserves = (next_in, next_out) if zero_for_one else (next_out, next_in)
        return amount_out, CPMMPool(*next_reserves, self.fee_bps)


@dataclass(frozen=True)
class Costs:
    gas_units: int = 0
    solver_fee_out: int = 0
    delay_bps: int = 0


@dataclass(frozen=True)
class LegValue:
    gross_output: int
    net_output: int
    gas_cost_quote: Fraction
    solver_cost_quote: Fraction
    delay_cost_quote: Fraction
    net_value_quote: Fraction
    minimum_satisfied: bool


@dataclass(frozen=True)
class Comparison:
    separate: tuple[LegValue, LegValue]
    batch: tuple[LegValue, LegValue]
    gains_quote: tuple[Fraction, Fraction]
    total_gain_quote: Fraction
    no_vault_worse_off: bool
    acceptable: bool


def compare_execution(legs: tuple[Leg, Leg], quote_wad: int, pool: CPMMPool,
                      *, gas_price_wei: int = 0,
                      separate_costs: tuple[Costs, Costs] = (Costs(), Costs()),
                      batch_costs: tuple[Costs, Costs] = (Costs(), Costs()),
                      order: tuple[int, int] = (0, 1)) -> Comparison:
    """Compare two separate external fills with crossing plus residual fills.

    Both alternatives start at the SAME external reserves.  Each executes its
    external legs in the supplied order, allowing the first trade to change the
    second fill.  Run both orders to expose order sensitivity.  Gas valuation
    assumes token0 is native-gas-equivalent WETH with 18 decimals: a gas wei is
    one token0 atom.  Delay is a user-supplied notional haircut, not a measured
    expense or stochastic price forecast.  All value results use token1 atoms.

    `acceptable` is an economic illustration, not an on-chain enforcement
    claim: every leg must satisfy its own output floor AND not lose value versus
    its own baseline.  One vault's gain never offsets the other vault's loss.
    """
    matches = match_legs(legs, quote_wad)
    if len(order) != 2 or any(type(index) is not int for index in order) or set(order) != {0, 1}:
        raise ValueError("order must be a permutation of (0, 1)")
    _nonnegative_int(gas_price_wei, "gas_price_wei")
    for alternative in (separate_costs, batch_costs):
        if len(alternative) != 2:
            raise ValueError("costs must be assigned to each leg separately")
        for cost in alternative:
            if not isinstance(cost, Costs):
                raise ValueError("costs must be Costs objects")
            for name in ("gas_units", "solver_fee_out", "delay_bps"):
                _nonnegative_int(getattr(cost, name), name)
    separate_outputs = [0, 0]
    batch_outputs = [matched.cross_output for matched in matches]
    separate_pool, batch_pool = pool, pool
    for index in order:
        separate_outputs[index], separate_pool = separate_pool.swap(legs[index].amount_in,
                                                                     legs[index].zero_for_one)
        residual_output, batch_pool = batch_pool.swap(matches[index].residual_input,
                                                      legs[index].zero_for_one)
        batch_outputs[index] += residual_output
    rate = Fraction(quote_wad, WAD)

    def value_leg(leg: Leg, output: int, cost: Costs) -> LegValue:
        if cost.solver_fee_out > output:
            raise ValueError("solver fee exceeds delivered output")
        output_rate = Fraction(1) if leg.zero_for_one else rate
        input_rate = rate if leg.zero_for_one else Fraction(1)
        gas_cost = cost.gas_units * gas_price_wei * rate
        solver_cost = cost.solver_fee_out * output_rate
        delay_cost = leg.amount_in * input_rate * Fraction(cost.delay_bps, 10_000)
        net_output = output - cost.solver_fee_out
        net_value = output * output_rate - solver_cost - gas_cost - delay_cost
        return LegValue(output, net_output, gas_cost, solver_cost, delay_cost,
                        net_value, net_output >= leg.min_out)

    separate = tuple(value_leg(leg, output, cost)
                     for leg, output, cost in zip(legs, separate_outputs, separate_costs))
    batch = tuple(value_leg(leg, output, cost)
                  for leg, output, cost in zip(legs, batch_outputs, batch_costs))
    gains = tuple(after.net_value_quote - before.net_value_quote
                  for before, after in zip(separate, batch))
    no_vault_worse = all(gain >= 0 for gain in gains)
    return Comparison(separate, batch, gains, sum(gains, Fraction(0)), no_vault_worse,
                      no_vault_worse and all(value.minimum_satisfied for value in batch))


def _nonnegative_int(value: int, name: str) -> None:
    if type(value) is not int or value < 0:
        raise ValueError(f"{name} must be a nonnegative integer")
