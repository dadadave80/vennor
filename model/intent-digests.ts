// Read-only wire bridge: the replay must bind imported RFQs to exactly the SDK's EIP-712 digest.
import { type DecisionRecord, hashIntent } from "../sdk/src";
const requests: DecisionRecord[] = await Bun.stdin.json();
console.log(
  JSON.stringify(
    Object.fromEntries(
      requests.map((
        { requestId, intent, market },
      ) => [
        requestId,
        hashIntent(intent!, {
          name: "VennorClearinghouse",
          version: "1",
          chainId: BigInt(market!.block.chainId),
          verifyingContract: market!.clearinghouse,
        }),
      ]),
    ),
  ),
);
