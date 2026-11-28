"""Exact fixed-price reference history for NativeFixture's two active 18/6 vaults."""

from dataclasses import dataclass
from fractions import Fraction
import json
from math import ceil, floor, isqrt

WAD = 10**18
Q96 = 2**96
Q128 = 2**128
RATE = Fraction(2, 10**9)


def token_amounts_per_liquidity():
    # The initial range bounds have even ticks: sqrt(1.0001^tick) is a rational power.
    spot = isqrt((RATE.numerator << 192) // RATE.denominator)
    center = (-200312 // 60) * 60
    lower, upper = [
        ceil(Q96 * Fraction(10001, 10000) ** (tick // 2)) for tick in (center - 1200, center + 1200)
    ]
    return Fraction(Q96 * (upper - spot), upper * spot), Fraction(spot - lower, Q96)


UNIT0, UNIT1 = token_amounts_per_liquidity()


@dataclass
class Vault:
    idle0: int = 20 * WAD
    idle1: int = 40_000 * 10**6
    liquidity: int = 0
    growth0: int = 0
    growth1: int = 0
    budget: int = 1000 * 10**6
    supply: int = WAD

    def install(self):
        # Both assets must cover mint costs rounded upward. Token1 binds throughout this history.
        self.liquidity = min(floor(self.idle0 / UNIT0), floor(self.idle1 / UNIT1))
        self.idle0 -= ceil(self.liquidity * UNIT0)
        self.idle1 -= ceil(self.liquidity * UNIT1)

    def assets(self):
        return (
            self.idle0 + self.growth0 * self.liquidity // Q128 + floor(self.liquidity * UNIT0),
            self.idle1 + self.growth1 * self.liquidity // Q128 + floor(self.liquidity * UNIT1),
        )

    def accrue(self, amount0, amount1, all_liquidity):
        self.growth0 += amount0 * Q128 // all_liquidity
        self.growth1 += amount1 * Q128 // all_liquidity

    def collect(self):
        self.idle0 += self.growth0 * self.liquidity // Q128
        self.idle1 += self.growth1 * self.liquidity // Q128
        self.growth0 = self.growth1 = 0

    def manage(self, fee):
        self.collect()
        base, quote = self.assets()
        before = floor(base * RATE) + quote
        self.idle0, self.idle1 = base, quote - fee
        self.install()
        base, quote = self.assets()
        after = floor(base * RATE) + quote
        self.budget -= max(fee, before - after)

    def redeem(self, shares):
        fraction = Fraction(shares, self.supply)
        self.collect()
        removed = floor(self.liquidity * fraction)
        idle0, idle1 = floor(self.idle0 * fraction), floor(self.idle1 * fraction)
        self.liquidity -= removed
        self.idle0 -= idle0
        self.idle1 -= idle1
        self.budget = floor(self.budget * (1 - fraction))
        self.supply -= shares
        return idle0 + floor(removed * UNIT0), idle1 + floor(removed * UNIT1)

    def checkpoint(self):
        a0, a1 = self.assets()
        return {
            key: str(value)
            for key, value in dict(
                assets0=a0,
                assets1=a1,
                liquidity=self.liquidity,
                idle0=self.idle0,
                idle1=self.idle1,
                budget=self.budget,
                supply=self.supply,
            ).items()
        }


def history():
    active, peer = Vault(), Vault()
    active.install()
    peer.install()
    points = {"active": active.checkpoint()}
    pool_donation = (137_000_000_000_017, 1_000_003)
    for vault in (active, peer):
        vault.accrue(*pool_donation, active.liquidity + peer.liquidity)
    points["accrued"] = active.checkpoint()
    points["peer"] = peer.checkpoint()
    active.idle0 += 37_000_000_000_013
    active.idle1 += 700_019
    points["directDonation"] = active.checkpoint()
    active.manage(19)
    points["firstFee"] = active.checkpoint()
    transferred = WAD // 3 + 17
    # The transfer leaves supply and all vault-level accounting untouched.
    active.manage(31)
    points["secondFee"] = active.checkpoint()
    exits = [transferred, (WAD - transferred) // 2, WAD - transferred - (WAD - transferred) // 2]
    for index, shares in enumerate(exits, 1):
        amount0, amount1 = active.redeem(shares)
        points[f"exit{index}"] = {
            **active.checkpoint(),
            "shares": str(shares),
            "paid0": str(amount0),
            "paid1": str(amount1),
        }
    return points


if __name__ == "__main__":
    print(json.dumps(history(), indent=2, sort_keys=True))
