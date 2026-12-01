/**
 * Gas limit for a settlement, openFlow, closeFlow or exit sent after an estimate. On a hook-referenced
 * pair, VennorHook.read() returns the stored mark in the block a swap wrote it and reads the pool in any
 * later block, so an estimate taken in the mark's block can be short when the transaction lands in the
 * next one (test/HookReadGas.t.sol measures about 1,500 gas on a settlement of about 1,000,000).
 */
export const GAS_MARGIN_BPS = 2_000n;

export function withGasMargin(estimate: bigint): bigint {
  if (estimate <= 0n) throw Error("Gas estimate must be positive.");
  return estimate + (estimate * GAS_MARGIN_BPS + 9_999n) / 10_000n;
}
