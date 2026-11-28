import { encodeFunctionData, type Hex, parseAbi, type PublicClient, recoverAddress } from "viem";
import type { Address, BlockRef, Hash } from "./types";

const erc1271 = parseAbi([
  "function isValidSignature(bytes32 digest, bytes signature) view returns (bytes4)",
]);
const magicWord = "0x1626ba7e" + "00".repeat(28);
const halfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** Match the clearinghouse's pinned OpenZeppelin ECDSA and ERC-1271 encodings. */
export async function verifyCuratorSignature(
  client: PublicClient,
  clearinghouse: Address,
  curator: Address,
  digest: Hash,
  signature: Hex,
  block: BlockRef,
): Promise<boolean> {
  if (BigInt(await client.getChainId()) !== BigInt(block.chainId)) return false;
  const pin = { blockHash: block.hash, requireCanonical: true } as const;
  const canonical = await client.getBlock({ blockNumber: BigInt(block.number) });
  if (canonical.hash !== block.hash) return false;
  if (/^0x[0-9a-f]{128}1[bc]$/i.test(signature) && BigInt("0x" + signature.slice(66, 130)) <= halfOrder) {
    try {
      if ((await recoverAddress({ hash: digest, signature })).toLowerCase() === curator.toLowerCase()) {
        return true;
      }
    } catch { /* A contract wallet may use another signature representation. */ }
  }
  try {
    const answer = await client.call({
      ...pin,
      account: clearinghouse,
      to: curator,
      data: encodeFunctionData({ abi: erc1271, functionName: "isValidSignature", args: [digest, signature] }),
    });
    return answer.data?.slice(0, 66).toLowerCase() === magicWord;
  } catch {
    return false;
  }
}
