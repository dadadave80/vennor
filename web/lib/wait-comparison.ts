// One illustrative WETH order. Prices include execution fees; gas is charged once per route.
export const waitTerms = { immediatePrice: 1990, publicPrice: 2000, solverPrice: 1980, immediateGas: 1, waitGas: 3 } as const;

export function compareWait(publicPercent: number) {
  const { immediatePrice, publicPrice, solverPrice, immediateGas, waitGas } = waitTerms;
  // One percent of the order at a whole-USDC price produces that many USDC cents.
  const publicCents = publicPercent * publicPrice;
  const solverCents = (100 - publicPercent) * solverPrice;
  const immediateCents = (immediatePrice - immediateGas) * 100;
  const waitCents = publicCents + solverCents - waitGas * 100;
  return { immediateCents, publicCents, solverCents, waitCents, differenceCents: waitCents - immediateCents };
}
