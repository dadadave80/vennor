import { describe, expect, test } from "bun:test";
import { decodeAbiParameters, getAbiItem, hashTypedData, type Hex } from "viem";
import solarVectors from "../../evidence/sdk-parity-solar.json";
import vectors from "../../evidence/sdk-parity.json";
import { pairClearinghouseAbi, strategyVaultAbi } from "../src/abi";
import {
  hashIntent,
  type Intent,
  type IntentDomain,
  intentTypedData,
  toRuntimeIntent,
  validateIntentWire,
} from "../src/intent";
import { encodePolicyHash, type MandateWire, validateMandateWire } from "../src/policy";

const domain: IntentDomain = {
  name: "VennorClearinghouse",
  version: "1",
  chainId: BigInt(vectors.chainId),
  verifyingContract: vectors.verifyingContract as Hex,
};
const intentTuple = getAbiItem({ abi: pairClearinghouseAbi, name: "hashIntent" }).inputs[0];
const policyTuple = getAbiItem({ abi: strategyVaultAbi, name: "mandate" }).outputs[0];

function wire(values: Record<string, unknown>, fields: readonly { name: string; type: string }[]) {
  return Object.fromEntries(fields.map(({ name, type }) => [
    name,
    type.startsWith("uint") ? String(values[name]) : values[name],
  ]));
}
function decodedIntent(data: string): Intent {
  const [runtime] = decodeAbiParameters([intentTuple], data as Hex);
  const validated = validateIntentWire(wire(runtime, intentTuple.components));
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  return validated.value;
}
function decodedPolicy(data = vectors.policyData): MandateWire {
  const [runtime] = decodeAbiParameters([policyTuple], data as Hex);
  const validated = validateMandateWire(wire(runtime, policyTuple.components));
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  return validated.value;
}

describe("Solidity signature parity", () => {
  for (const [compiler, fixture] of [["solc", vectors], ["Solar", solarVectors]] as const) {
    test.each([
      ["EOA", fixture.eoaIntent, fixture.eoaDigest],
      ["ERC-1271", fixture.erc1271Intent, fixture.erc1271Digest],
    ])(`${compiler} %s curator`, (_kind, encoded, expected) => {
      const intent = decodedIntent(encoded);
      const signingDomain = { ...domain, chainId: BigInt(fixture.chainId), verifyingContract: fixture.verifyingContract as Hex };
      expect(hashIntent(intent, signingDomain)).toBe(expected as Hex);
      expect(hashTypedData(intentTypedData(intent, signingDomain))).toBe(expected as Hex);
      expect(intent.policyHash).toBe(encodePolicyHash(decodedPolicy(fixture.policyData)));
      expect(intent.policyHash).toBe(fixture.policyHash as Hex);
      expect(toRuntimeIntent(intent).nonce).toBe(BigInt(intent.nonce));
      expect(BigInt(intent.nonce)).toBeGreaterThan(2n ** 255n);
    });
  }
  test("changing domain, chain, vault or one signed bound changes or rejects authorization", () => {
    const intent = decodedIntent(vectors.eoaIntent);
    const digest = hashIntent(intent, domain);
    expect(hashIntent(intent, { ...domain, chainId: domain.chainId + 1n })).not.toBe(digest);
    expect(hashIntent(intent, { ...domain, verifyingContract: intent.vault })).not.toBe(digest);
    expect(hashIntent({ ...intent, vault: domain.verifyingContract }, domain)).not.toBe(digest);
    expect(hashIntent({ ...intent, maxExplicitFeeQuote: "1" }, domain)).not.toBe(digest);
    expect(() => hashIntent(intent, { ...domain, name: "MandateClearinghouse" } as unknown as IntentDomain))
      .toThrow();
    expect(() => hashIntent(intent, { ...domain, version: "2" } as unknown as IntentDomain)).toThrow();
    expect(() => hashIntent(intent, { ...domain, salt: vectors.policyHash } as IntentDomain)).toThrow();
    expect(() => hashIntent(intent, { ...domain, chainId: 1n << 256n })).toThrow();
    const policy = decodedPolicy();
    expect(encodePolicyHash({ ...policy, maxIdleBps: "1" })).not.toBe(vectors.policyHash as Hex);
  });
});

describe("unsigned wire precision and signing boundary", () => {
  test("bounds, keys and primitive types must be exact", () => {
    const intent = decodedIntent(vectors.eoaIntent);
    const broken = [
      { nonce: (2n ** 256n).toString() },
      { validAfter: (2n ** 64n).toString() },
      { minLiquidity: (2n ** 128n).toString() },
      { lower: -(2 ** 23) - 1 },
      { upper: 2 ** 23 },
      { lower: -3.5 },
      { extra: false },
      { sellToken0: "true" },
      { vault: "0x00" },
      { lower: intent.upper },
      { deadline: "0" },
      { minPriceWad: "0" },
      { maxPriceWad: "1" },
      { poolId: "0x123" },
      { policyHash: "0x" + "g".repeat(64) },
      { sellAmount: 1 },
      ...["01", "+1", "-1", "1e18", "0x1", "1.0", "", "1\n"].map((nonce) => ({ nonce })),
    ];
    for (const fields of broken) {
      const invalid = { ...intent, ...fields };
      expect(validateIntentWire(invalid).ok).toBe(false);
      expect(() => hashIntent(invalid as Intent, domain)).toThrow();
    }
    const { lower: _removed, ...missing } = intent;
    expect(validateIntentWire(missing).ok).toBe(false);
    expect(validateIntentWire(null).ok).toBe(false);
    expect(validateIntentWire([]).ok).toBe(false);
  });
  test("preserves gross output, token1 fee and policy widths", () => {
    const intent = decodedIntent(vectors.erc1271Intent);
    const runtime = toRuntimeIntent({
      ...intent,
      sellAmount: "0",
      minBuyAmount: "0",
      maxExplicitFeeQuote: "9007199254740993",
    });
    expect(runtime.minBuyAmount).toBe(0n);
    expect(runtime.maxExplicitFeeQuote).toBe(9007199254740993n);
    const policy = decodedPolicy();
    for (
      const fields of [{ minRebalanceInterval: "4294967296" }, { maxActionCostBps: "65536" }, {
        expiry: "02",
      }, { unexpected: true }]
    ) {
      expect(validateMandateWire({ ...policy, ...fields }).ok).toBe(false);
      expect(() => encodePolicyHash({ ...policy, ...fields })).toThrow();
    }
  });
});
