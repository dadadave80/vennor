"""An exact-rational reference, independent of the Solidity implementation.

All quantities are atomic token units.  Python's arbitrary-precision integers
avoid intermediate overflow; public quantities still obey uint256 bounds.
"""

from dataclasses import dataclass
from fractions import Fraction
from math import ceil, floor

WAD = 10**18
MAX_UINT256 = 2**256 - 1


@dataclass(frozen=True)
class Match:
    matched0: int
    matched1: int
    residual0: int
    residual1: int


@dataclass(frozen=True)
class Leg:
    zero_for_one: bool
    amount_in: int
    min_out: int = 0


@dataclass(frozen=True)
class LegMatch:
    matched_input: int
    cross_output: int
    residual_input: int


@dataclass(frozen=True)
class Receipt:
    matched_input: int
    cross_output: int
    residual_input: int
    residual_output: int
    solver_fee_out: int
    net_output: int


@dataclass(frozen=True)
class QuoteCost:
    matched: int
    residual: int
    explicit_fee: int
    total: int


class CostBudgetViolation(ValueError):
    def __init__(self, leg_index: int, actual: int, maximum: int):
        self.leg_index = leg_index
        self.actual = actual
        self.maximum = maximum
        super().__init__(f"leg {leg_index}: cost {actual} above budget {maximum}")


class ProtectionViolation(ValueError):
    def __init__(self, leg_index: int, actual: int, minimum: int):
        self.leg_index = leg_index
        self.actual = actual
        self.minimum = minimum
        super().__init__(f"leg {leg_index}: net output {actual} below minimum {minimum}")


def quote_costs(legs: tuple[Leg, Leg], quote_wad: int, residual_outputs: tuple[int, int],
                explicit_fees_quote: tuple[int, int] = (0, 0),
                max_costs_quote: tuple[int, int] | None = None) -> tuple[QuoteCost, QuoteCost]:
    """Conservatively charge each positive stage loss, then its token1 fee.

    A stage's exact rational loss is input value minus output value.  Charging
    the smallest nonnegative quote integer that covers that loss produces less
    than one quote atom of overcharge.  Gains never create a budget credit,
    either between stages or between vaults.  This models inventory cost only;
    native-position mint/burn losses and the session-wide NAV floor are outside
    this function.  It does not authenticate residual transfers or fill rules.
    """
    if len(residual_outputs) != 2 or len(explicit_fees_quote) != 2:
        raise ValueError("each leg needs its own output and quote fee")
    if max_costs_quote is not None and len(max_costs_quote) != 2:
        raise ValueError("each leg needs its own cost budget")
    matches = match_legs(legs, quote_wad)
    rate = Fraction(quote_wad, WAD)
    costs = []
    for index, (leg, matched, output, fee) in enumerate(zip(legs, matches, residual_outputs, explicit_fees_quote)):
        _uint256(output, "residual_output")
        _uint256(fee, "explicit_fee_quote")
        input_rate, output_rate = (rate, Fraction(1)) if leg.zero_for_one else (Fraction(1), rate)

        def stage_loss(sold, bought):
            loss = sold * input_rate - bought * output_rate
            return max(0, ceil(loss))

        matched_cost = stage_loss(matched.matched_input, matched.cross_output)
        residual_cost = stage_loss(matched.residual_input, output)
        total = matched_cost + residual_cost + fee
        _uint256(total, "total_quote_cost")
        if max_costs_quote is not None:
            maximum = max_costs_quote[index]
            _uint256(maximum, "max_cost_quote")
            if total > maximum:
                raise CostBudgetViolation(index, total, maximum)
        costs.append(QuoteCost(matched_cost, residual_cost, fee, total))
    return tuple(costs)


def match_legs(legs: tuple[Leg, Leg], quote_wad: int) -> tuple[LegMatch, LegMatch]:
    """Return matches in caller order; same-direction legs never cross."""
    if len(legs) != 2:
        raise ValueError("exactly two legs are required")
    for leg in legs:
        if not isinstance(leg, Leg) or type(leg.zero_for_one) is not bool:
            raise ValueError("each leg needs an explicit boolean direction")
        _uint256(leg.amount_in, "amount_in")
        _uint256(leg.min_out, "min_out")
    _uint256(quote_wad, "quote_wad", positive=True)
    if legs[0].zero_for_one == legs[1].zero_for_one:
        return tuple(LegMatch(0, 0, leg.amount_in) for leg in legs)
    seller0 = 0 if legs[0].zero_for_one else 1
    seller1 = 1 - seller0
    cross = cross_at_quote(legs[seller0].amount_in, legs[seller1].amount_in, quote_wad)
    by_currency = (
        LegMatch(cross.matched0, cross.matched1, cross.residual0),
        LegMatch(cross.matched1, cross.matched0, cross.residual1),
    )
    return by_currency if seller0 == 0 else by_currency[::-1]


def settle_legs(legs: tuple[Leg, Leg], quote_wad: int,
                residual_outputs: tuple[int, int], solver_fees_out: tuple[int, int] = (0, 0)
                ) -> tuple[Receipt, Receipt]:
    """Check each leg's delivered output without borrowing another leg's gain.

    Residual deliveries are exogenous inputs here: an on-chain integration must
    measure/authenticate them.  The model never treats a quoted delivery as proof
    that a solver actually funded it.  Gas and waiting costs are not token debits
    and belong in the separate economic comparison.
    """
    if len(residual_outputs) != 2 or len(solver_fees_out) != 2:
        raise ValueError("each leg needs its own residual delivery and solver fee")
    matches = match_legs(legs, quote_wad)
    receipts = []
    for index, (leg, matched, residual_out, fee) in enumerate(zip(legs, matches, residual_outputs, solver_fees_out)):
        _uint256(residual_out, "residual_output")
        _uint256(fee, "solver_fee_out")
        gross = matched.cross_output + residual_out
        _uint256(gross, "gross_output")
        if fee > gross:
            raise ValueError(f"leg {index}: solver fee exceeds gross output")
        net = gross - fee
        if net < leg.min_out:
            raise ProtectionViolation(index, net, leg.min_out)
        receipts.append(Receipt(matched.matched_input, matched.cross_output,
                                matched.residual_input, residual_out, fee, net))
    return tuple(receipts)


def cross_at_quote(amount0: int, amount1: int, quote_wad: int) -> Match:
    """Maximize integer token0 matched under both fixed-input budgets.

    The exact budget constraint is ``x * quote <= amount1``.  Selecting its
    largest feasible integer x and then paying ceil(x * quote) leaves less than
    one token1 atom of rounding surplus with the seller of token0.  That surplus
    is paid by the counterparty, not created or retained by a clearinghouse.
    """
    _uint256(amount0, "amount0")
    _uint256(amount1, "amount1")
    _uint256(quote_wad, "quote_wad", positive=True)
    quote = Fraction(quote_wad, WAD)
    matched0 = min(amount0, floor(Fraction(amount1) / quote))
    matched1 = ceil(matched0 * quote)
    return Match(matched0, matched1, amount0 - matched0, amount1 - matched1)


def human_price_to_quote_wad(price: Fraction, decimals0: int, decimals1: int) -> int:
    """Convert a token1/token0 whole-token price, refusing lossy conversion."""
    if isinstance(price, bool) or not isinstance(price, (int, Fraction)) or price <= 0:
        raise ValueError("price must be a positive int or Fraction, never a float")
    for decimals in (decimals0, decimals1):
        if type(decimals) is not int or not 0 <= decimals <= 255:
            raise ValueError("decimals must be integers in [0, 255]")
    atomic_quote = Fraction(price) * Fraction(10**decimals1, 10**decimals0) * WAD
    if atomic_quote.denominator != 1:
        raise ValueError("price is not exactly representable in atomic quote WAD")
    result = atomic_quote.numerator
    _uint256(result, "quote_wad", positive=True)
    return result


def _uint256(value: int, name: str, *, positive: bool = False) -> None:
    if type(value) is not int or not (1 if positive else 0) <= value <= MAX_UINT256:
        raise ValueError(f"{name} must be a {'positive ' if positive else ''}uint256 integer")
