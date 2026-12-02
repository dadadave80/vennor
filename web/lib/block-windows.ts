/** The public testnet RPC accepts at most 1,000 blocks per eth_getLogs request. */
export function recentWindows(head: bigint) {
  const first = head > 1999n ? head - 1999n : 0n;
  const windows: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (let start = first; start <= head; start += 1000n) {
    windows.push({ fromBlock: start, toBlock: start + 999n < head ? start + 999n : head });
  }
  return windows;
}
