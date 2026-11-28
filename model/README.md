# Independent crossing and economic reference

This directory is a Python standard-library reference for two fixed-input
inventory legs. The crossing implementation uses exact rational arithmetic and
an integer affordability constraint. It was written independently of the
Solidity arithmetic. It does not simulate Uniswap v4 positions or establish
that a particular batch is safe to execute on-chain.

## Run

From the repository root, with Python 3.10 or newer:

```sh
python -m unittest discover -s model/tests -v
python -m model.fixtures > model/fixtures.json
python -m model.benchmarks > model/benchmarks.json
```

No package installation, network request, private key, or chain connection is
required. The fixture and benchmark generators are deterministic. The checked-in
JSON files are complete generated outputs, not abbreviated examples.

## Units and crossing rule

Amounts are unsigned token **atomic units**, bounded to `uint256`. `quote_wad`
is token1 atoms per token0 atom, multiplied by `10**18`. A human whole-token
price `p` and token decimals `d0`, `d1` therefore give:

```text
quote_wad = p * 10**d1 / 10**d0 * 10**18
```

For WETH with 18 decimals and USDC with 6, a price of 2,000 USDC/WETH is
`quote_wad = 2_000_000_000`, not `2_000 * 10**18`. Reversing the pair gives a
price of 1/2,000 WETH/USDC and `quote_wad = 500_000_000_000_000_000_000_000_000`.
`human_price_to_quote_wad` accepts an integer or `fractions.Fraction`, rejects
floating point inputs, and rejects a quote that cannot be represented exactly.
Selecting how to round a nonrepresentable external quote is an integration
decision; this conversion helper does not silently make it.

Let the token0 seller offer `A` atoms, the token1 seller offer `B` atoms, and let
`q = quote_wad / 10**18` be an exact rational. The reference chooses the largest
integer `x` satisfying both `x <= A` and `x*q <= B`. It transfers `x` token0
atoms and `ceil(x*q)` token1 atoms. In conventional integer notation:

```text
matched0 = min(A, floor(B * 10**18 / quote_wad))
matched1 = ceil(matched0 * quote_wad / 10**18)
residual0 = A - matched0
residual1 = B - matched1
```

The Python implementation obtains these amounts from `Fraction`; it does not
reproduce Solidity multiplication, division, or overflow branches. An EVM
implementation must handle the case where `B * 10**18 / quote_wad` exceeds
`uint256` even though the final minimum and all transfers fit. The fixture
`uint256_affordability_overflow` exercises that case.

### Conservation, rounding, and residuals

Each input is exactly its matched transfer plus its own residual. Crossing
creates no assets and retains no clearinghouse dust. Both residuals can be
nonzero: at `q = 3`, inputs `(9, 10)` match `(3, 9)` and leave `(6, 1)`.
The token0 seller receives the ceiling of the rational quote value:

```text
0 <= matched1 - matched0*q < 1 token1 atom
```

That rounding surplus is paid by the token1 seller. It can be large relative to
a microscopic trade, despite the strict absolute bound. It is not free value,
and repeated transactions must remain subject to the payer's cost budget.
With `q = 1/2`, `(A, B) = (3, 2)` matches `(3, 2)`: the token1 seller loses
half a quote atom at the reference price, conservatively charged as one quote
atom. A zero cost budget rejects that leg.

`match_legs` preserves the caller's vault order, including reversed directions.
Same-direction legs do not cross; each retains its full input as a residual.
An empty input or a quote budget too small to buy one base atom produces no
match. Those cases still need their own policy about whether a batch should run.

## Per-vault protection and cost accounting

`quote_costs` models the intended conservative inventory cost convention. For
each vault it computes the rational reference-value loss of its **matched** and
**residual** fills separately, charges the ceiling of each positive loss, then
adds that vault's explicit fee in token1 atoms. It never offsets a losing fill
against a profitable fill, nor one vault's loss against another vault's gain.
The optional `max_costs_quote` vector checks each vault separately.

For each fill the charge covers its exact positive loss with less than one
token1 atom of rounding overcharge. A profitable fill charges zero and creates
no budget credit. Native position mint/burn rounding, realized fees, and the
vault's total-asset comparison are outside this inventory calculation; the
Solidity vault applies those additional checks.

`settle_legs` is a separate generic example of output-minimum enforcement. It
deducts a supplied fee in the output currency and checks **net** output for each
leg. It is **not** the clearinghouse's settlement ABI: the Solidity clearinghouse
checks gross purchased output against `minBuyAmount`, charges explicit fees in
token1, and protects those charges with separate signed and mandate cost limits.
Use `quote_costs` for the clearinghouse's quote-fee convention. In both helpers,
residual outputs are supplied amounts, not evidence that a solver funded them;
actual transfers must be authenticated by the contract.

## Synthetic economic comparison

`economics.py` compares separate inventory execution against crossing plus
external residual fills. Its external venue is a **toy constant-product pool**.
It retains fees and updates reserves between trades. Both alternatives start
from the same external reserves; `benchmarks.json` reports both orderings of
the two separate trades. It does not silently compare two isolated quotes at
unchanged reserves or select whichever order makes the batch look best.

Every scenario discloses its inputs and reports each vault's gross and net
output, gas cost, solver cost, delay haircut, and change in reference value.
The synthetic economic admission rule requires both vaults to meet their own
output minima and each to have nonnegative gain versus its own baseline. Total
gain is reported for transparency and cannot rescue a losing vault. This rule
is an analytical illustration; it is not a claim that the contract can observe
counterfactual gas, waiting costs, or alternative fills.

### Assumptions and omissions

- Token0 is WETH18 and token1 is USDC6. Gas wei are valued as WETH atoms at the
  fixed reference quote. Reversed token decimals are covered by crossing
  fixtures; the economic gas conversion assumes WETH is token0.
- The example gas price is 20 gwei; separate execution is assigned 220,000 gas
  units per leg and batching 260,000 per leg. These are **invented assumptions**,
  including an assumed incremental 40,000 gas per leg. They are not Foundry
  measurements, chain observations, or a gas estimate for this implementation.
- Each external venue is owned by neither vault. The comparison credits **no
  own-LP fee recapture**. If a vault owns part of the routing venue, its actual
  benefit requires accounting for the fees it would earn back, as well as any
  changes caused by withdrawing/redeploying its position.
- Solver fees in the benchmark API are deducted in the output currency. Their
  reference-value effect can be compared with a quote fee, but the resulting
  token balances and output-minimum semantics differ. Contract quote-fee
  accounting is modeled separately by `quote_costs` above. These scenario fees
  are additional compensation beyond the separately attributed gas. An actual
  all-in solver quote that already covers gas must not have gas added again.
- The waiting penalty is a user-selected basis-point haircut on each leg's
  input notional. It is not measured adverse selection or a probability model.
- No market drift, MEV, v4 ticks, range changes, fee growth, position values,
  solver inventory constraints, or demand frequency is modeled. The external
  pool is a numerical counterfactual, not a claim about an executable RFQ.
- Equal input notionals, crossing volume, and a positive combined surplus do
  not by themselves establish that both vaults benefit.

At the default 2,000 USDC/WETH reference, the generated examples produce the
following **synthetic** net gains in USDC for separate order `[0, 1]`. The full
JSON also reports order `[1, 0]` and every cost component.

| Scenario | Vault 0 gain | Vault 1 gain | Both acceptable? |
| --- | ---: | ---: | --- |
| Deep pool, full cross | 75.260380 | 35.479821 | Yes |
| Partial opposing inputs | 23.525885 | 4.642023 | Yes |
| Same direction | -4.600000 | -4.200000 | No |
| Ten-dollar full cross | -2.570995 | -2.571005 | No |
| 50bp assumed delay penalty | -22.739620 | -62.520179 | No |
| Asymmetric solver fee | 76.260380 | -43.520179 | No |
| Thin pool, order-sensitive baseline | 1863.182123 | -1742.116531 | No |

The last two cases deliberately have a positive combined gain while one vault
loses. In the thin-pool case, the second separate trade benefits from the first
trade's price impact. Reversing the order reverses which vault loses versus the
cross. These are reasons to define each vault's accepted execution terms, not
proof of unconditional savings from netting.

## Test and fixture coverage

The suite contains literal arithmetic examples, small exhaustive feasibility
checks, and reproducible random properties:

- Full, partial, empty, insufficient-quote, same-direction, reversed-leg, and
  reversed-decimal cases; exact conservation and strict rounding bounds.
- Maximality: where token0 remains, one more token0 atom is unaffordable.
- 2,000 random crossing cases with seed `0x4D414E44415445`, including values
  spanning 256 bits, and explicit extreme-`uint256` fixtures.
- Independent quote costs and per-vault budgets, including 500 property cases
  with seed `0xC057` and profitable-residual/losing-match examples.
- Output floors, fee ownership, negative-cost rejection, sequential execution
  order, overhead-dominated trades, and positive-total/individual-loss cases.

`fixtures.json` contains 13 named crossing cases plus 64 random cases generated
with seed `0xC1EA12`, and three invalid-input examples. All token quantities,
prices, and rational numerators/denominators are decimal strings to preserve
`uint256` precision in JavaScript and other consumers. A Solidity comparison
must parse them as integers, never IEEE-754 numbers.

The implementation was developed with failing tests observed before each
functional group was implemented, then the complete Python suite run green.
The finite examples and random properties are evidence of tested behavior,
not a formal proof or an independent security audit.

## Causal execution study

Run these commands at the repository root with Python 3 and the installed Bun workspace dependencies.

```sh
python3 -m model.study --check
python3 -m unittest discover -s model/tests
```

The first command reruns the frozen study and its cost, spread and wait sensitivities, validates the output against the SDK, and compares every artifact byte for byte. Run it without `--check` to regenerate the published files. Read [the economic report](../research/results/report.md) for population coverage, individual vault outcomes and control measurements. [The configuration](../research/study-config.json) and [source manifest](../research/data/manifest.json) identify the assumptions and input bytes. The synthetic event clock doubles as the deterministic study timestamp.
