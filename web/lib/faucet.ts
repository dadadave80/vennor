import { type Address, decodeErrorResult, type Hex, isHex, parseAbi, type PublicClient } from "viem";
import { friendlyError, errorMessages } from "./errors";

export const faucetAbi = parseAbi([
  "function drip()",
  "function nextDripAt(address account) view returns (uint64)",
  "function amounts() view returns (uint256 token0Amount, uint256 token1Amount, uint256 ethAmount)",
  "error DripCooldown(uint64 nextAt)",
  "error FaucetEmpty()",
  "error EoaOnly()",
]);

export type DripState = {
  ready: boolean;
  empty: boolean;
  nextAt: bigint;
  eoaOnly?: true;
  amounts: { token0Amount: bigint; token1Amount: bigint; ethAmount: bigint };
};

function faucetRevert(error: unknown) {
  const queue = [error];
  for (let i = 0; i < 16 && i < queue.length; i++) {
    const node = queue[i];
    if (!node || typeof node !== "object") continue;
    const n = node as Record<string, unknown>;
    for (const v of [n.raw, n.data]) {
      if (typeof v === "string" && isHex(v) && v.length >= 10) {
        try {
          return decodeErrorResult({ abi: faucetAbi, data: v as Hex });
        } catch {}
      }
    }
    queue.push(n.cause, n.data, n.originalError);
  }
}

export async function dripState(
  client: Pick<PublicClient, "readContract" | "simulateContract">,
  faucet: Address,
  account: Address,
  now = BigInt(Math.floor(Date.now() / 1000)),
): Promise<DripState> {
  const [nextAt, [token0Amount, token1Amount, ethAmount]] = await Promise.all([
    client.readContract({ address: faucet, abi: faucetAbi, functionName: "nextDripAt", args: [account] }),
    client.readContract({ address: faucet, abi: faucetAbi, functionName: "amounts" }),
  ]);
  const amounts = { token0Amount, token1Amount, ethAmount };
  if (nextAt > now) return { ready: false, empty: false, nextAt, amounts };
  try {
    await client.simulateContract({ address: faucet, abi: faucetAbi, functionName: "drip", account });
  } catch (e) {
    const revert = faucetRevert(e);
    if (revert?.errorName === "DripCooldown") {
      const [at] = revert.args;
      return { ready: false, empty: false, nextAt: at > nextAt ? at : nextAt, amounts };
    }
    if (revert?.errorName === "EoaOnly") return { ready: false, empty: false, nextAt, eoaOnly: true, amounts };
    if (friendlyError(e).message === errorMessages.FaucetEmpty) return { ready: false, empty: true, nextAt, amounts };
    throw e;
  }
  return { ready: true, empty: false, nextAt, amounts };
}
