import { expect, test } from "bun:test";
import { hashTypedData, type Hex, type PublicClient, zeroAddress, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import manifest from "../../deployments/1301/flow-workspace.json";
import { validateDeploymentManifest, type VerifiedDeployment } from "../src/deployment";
import { hashIntent, type Intent, intentTypedData } from "../src/intent";
import {
  type ExternalAward,
  externalAwardTypedData,
  type ExternalQuote,
  externalQuoteAmounts,
  externalQuoteDigest,
  externalQuoteTypedData,
  type ExternalRfq,
  externalRfqTypedData,
  externalSettlementCall,
  parseExternalAward,
  parseExternalQuote,
  parseExternalRfq,
  verifyExternalAward,
  verifyExternalQuote,
  verifyExternalRfq,
} from "../src/external-solver";
import { requireValid } from "../src/validation";

const curator = privateKeyToAccount(generatePrivateKey()), solver = privateKeyToAccount(generatePrivateKey());
const m = requireValid(validateDeploymentManifest(manifest));
const d: VerifiedDeployment = {
  ...m,
  vaults: [{ ...m.vaults[0], curator: curator.address }, m.vaults[1]],
  domain: {
    name: "VennorClearinghouse",
    version: "1",
    verifyingContract: m.clearinghouse,
    chainId: BigInt(m.chainId),
  },
  blockNumber: 40n,
  verifiedBlockHash: m.blockHash,
};
const i: Intent = {
  vault: d.vaults[0].vault,
  poolId: d.poolId,
  policyHash: d.vaults[0].policyHash,
  positionEpoch: "1",
  nonce: "3",
  validAfter: "10",
  deadline: "90",
  lower: -600,
  upper: 600,
  sellToken0: true,
  sellAmount: "100",
  minBuyAmount: "100",
  minLiquidity: "1",
  minPriceWad: "1",
  maxPriceWad: "1000000000000000000",
  maxActionCostQuote: "10",
  maxExplicitFeeQuote: "0",
};
const client = (timestamp = 50n, hash: Hex = d.verifiedBlockHash, chainId = d.chainId) =>
  ({
    getChainId: async () => chainId,
    getBytecode: async () => undefined,
    getBlock: async () => ({ hash, number: d.blockNumber, timestamp }),
    call: async () => ({ data: "0x" }),
  }) as unknown as PublicClient;
async function packet() {
  const r: ExternalRfq = {
    schema: "vennor-rfq/1",
    chainId: d.chainId,
    clearinghouse: d.clearinghouse,
    deploymentBlockHash: d.blockHash,
    intent: i,
    intentDigest: hashIntent(i, d.domain),
    signature: "0x",
  };
  r.signature = await curator.signTypedData(externalRfqTypedData(r, d));
  const q: ExternalQuote = {
    schema: "vennor-quote/1",
    intentDigest: r.intentDigest,
    deploymentBlockHash: d.blockHash,
    solver: solver.address,
    remainingSell: "60",
    offeredBuy: "63",
    expiresAt: "80",
    signature: "0x",
  };
  q.signature = await solver.signTypedData(externalQuoteTypedData(q, d));
  const a: ExternalAward = {
    schema: "vennor-award/1",
    intentDigest: r.intentDigest,
    quoteDigest: externalQuoteDigest(q, d),
    signature: await curator.signTypedData(intentTypedData(i, d.domain)),
    awardSignature: await curator.signTypedData(externalAwardTypedData(r, q, d)),
  };
  return { r, q, a };
}
test("portable RFQ, bid and private grant each use separate typed authority", async () => {
  const { r, q, a } = await packet();
  expect(parseExternalRfq(JSON.parse(JSON.stringify(r)), d)).toEqual(r);
  expect(parseExternalQuote(q, r, d)).toEqual(q);
  expect(parseExternalAward(a, r, q, d)).toEqual(a);
  expect(externalSettlementCall(r, q, a, d)).toEqual({
    mode: "single",
    leg: { intent: i, signature: a.signature },
    plan: { residualBuy: 105n, feeQuote: 0n },
  });
  expect((await verifyExternalAward(client(), d, r, q, a)).hash).toBe(d.verifiedBlockHash);
  expect(hashTypedData(externalRfqTypedData(r, d))).not.toBe(r.intentDigest);
  await expect(verifyExternalRfq(client(), d, { ...r, signature: a.signature })).rejects.toThrow("curator");
  await expect(verifyExternalAward(client(), d, r, q, { ...a, signature: r.signature })).rejects.toThrow(
    "authorize",
  );
  await expect(verifyExternalAward(client(), d, r, q, { ...a, awardSignature: a.signature })).rejects.toThrow(
    "authorize",
  );
});
test("quote binds solver, amount, expiry, deployment, mandate and current canonical chain", async () => {
  const { r, q, a } = await packet();
  for (
    const change of [{ solver: curator.address }, { remainingSell: "59" }, { offeredBuy: "64" }, {
      expiresAt: "79",
    }]
  ) {
    await expect(verifyExternalQuote(client(), d, r, { ...q, ...change })).rejects.toThrow("solver");
  }
  expect(() => parseExternalQuote({ ...q, offeredBuy: "59" }, r, d)).toThrow("minimum");
  expect(() => parseExternalQuote({ ...q, remainingSell: "101" }, r, d)).toThrow("remaining");
  expect(() => parseExternalQuote({ ...q, offeredBuy: "6.3" }, r, d)).toThrow("binding");
  expect(() => parseExternalQuote({ ...q, expiresAt: "91" }, r, d)).toThrow("deadline");
  expect(() => parseExternalRfq({ ...r, chainId: 1 }, d)).toThrow("deployment");
  expect(() => parseExternalRfq({ ...r, intent: { ...i, policyHash: zeroHash } }, d)).toThrow("mandate");
  expect(() => parseExternalRfq({ ...r, clearinghouse: zeroAddress }, d)).toThrow("deployment");
  expect(() => parseExternalRfq({ ...r, signature: a.signature, awardSignature: a.awardSignature }, d))
    .toThrow("fields");
  expect(() => parseExternalQuote({ ...q, deploymentBlockHash: zeroHash }, r, d)).toThrow("binding");
  expect(() => parseExternalAward(a, r, { ...q, offeredBuy: "65" }, d)).toThrow("select");
  await expect(verifyExternalQuote(client(80n), d, r, q)).rejects.toThrow("expired");
  await expect(verifyExternalRfq(client(91n), d, r)).rejects.toThrow("window");
  await expect(verifyExternalRfq(client(9n), d, r)).rejects.toThrow("window");
  await expect(verifyExternalRfq(client(50n, zeroHash), d, r)).rejects.toThrow("signature");
  await expect(verifyExternalRfq(client(50n, d.blockHash, 1), d, r)).rejects.toThrow("signature");
});
test("the relay refuses a contract-wallet publication proof usable for execution", async () => {
  const { r } = await packet();
  const contract = {
    ...client(),
    getBytecode: async () => "0x6000",
    call: async () => ({ data: "0x1626ba7e" + "00".repeat(28) }),
  } as unknown as PublicClient;
  await expect(verifyExternalRfq(contract, d, { ...r, signature: "0xff" })).rejects.toThrow(
    "Keep it private",
  );
});
test("a whole-leg plan exactly reproduces the bid, then scales to further fills using onchain rounding", () => {
  for (let full = 1n; full <= 12n; full++) {
    for (let observed = 1n; observed <= full; observed++) {
      for (let bid = 1n; bid <= 9n; bid++) {
        const { planBuy, required } = externalQuoteAmounts(full, observed, bid);
        expect(required).toBe(bid);
        for (const left of [0n, observed / 2n, observed]) {
          expect(externalQuoteAmounts(full, observed, bid, left).required).toBe(
            (planBuy * left + full - 1n) / full,
          );
        }
      }
    }
  }
  expect(() => externalQuoteAmounts(100n, 0n, 10n)).toThrow();
  expect(() => externalQuoteAmounts(100n, 50n, 10n, 51n)).toThrow();
  expect(() => externalQuoteAmounts(100n, 1n, 1n << 255n)).toThrow("uint256");
});
