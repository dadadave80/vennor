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

import { readFileSync } from "node:fs";
import { concat, domainSeparator, encodeAbiParameters, keccak256, stringToHex, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { flowIntentTypedData, flowIntentTypeString, hashFlowIntent } from "../src/intent";

describe("FlowIntent typed data", () => {
  const flowTuple = getAbiItem({ abi: pairClearinghouseAbi, name: "hashFlowIntent" }).inputs[0];
  const intent = decodedIntent(solarVectors.eoaIntent);
  const signingDomain: IntentDomain = {
    ...domain,
    chainId: BigInt(solarVectors.chainId),
    verifyingContract: solarVectors.verifyingContract as Hex,
  };

  test("fields come from the hashFlowIntent ABI tuple and equal the Intent members in order", () => {
    expect(flowTuple.components).toEqual(intentTuple.components);
    expect(flowTuple.components.length).toBe(17);
    const typed = flowIntentTypedData(intent, signingDomain);
    expect(typed.primaryType).toBe("FlowIntent");
    expect(typed.types.FlowIntent).toEqual(flowTuple.components.map(({ name, type }) => ({ name, type })));
    expect(Object.keys(typed.types)).toEqual(["FlowIntent"]);
    expect(typed.domain).toEqual(intentTypedData(intent, signingDomain).domain);
  });

  test("the type string is the contract's FLOW_INTENT_TYPEHASH preimage and the digest is its EIP-712 encoding", () => {
    const source = readFileSync(new URL("../../src/PairClearinghouse.sol", import.meta.url), "utf8");
    const preimage = /FLOW_INTENT_TYPEHASH = keccak256\(\s*"([^"]+)"/.exec(source)?.[1];
    expect(flowIntentTypeString).toBe(preimage!);
    const structHash = keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, flowTuple],
      [keccak256(stringToHex(flowIntentTypeString)), toRuntimeIntent(intent)],
    ));
    const expected = keccak256(concat(["0x1901", domainSeparator({ domain: signingDomain }), structHash]));
    expect(hashFlowIntent(intent, signingDomain)).toBe(expected);
    expect(hashTypedData(flowIntentTypedData(intent, signingDomain))).toBe(expected);
    expect(hashFlowIntent(intent, signingDomain)).not.toBe(hashIntent(intent, signingDomain));
  });

  test("an Intent signature never verifies as a FlowIntent, nor the reverse", async () => {
    const curator = privateKeyToAccount(generatePrivateKey());
    const asIntent = intentTypedData(intent, signingDomain), asFlow = flowIntentTypedData(intent, signingDomain);
    const intentSignature = await curator.signTypedData(asIntent);
    const flowSignature = await curator.signTypedData(asFlow);
    const address = curator.address;
    expect(await verifyTypedData({ ...asFlow, address, signature: flowSignature })).toBe(true);
    expect(await verifyTypedData({ ...asIntent, address, signature: intentSignature })).toBe(true);
    expect(await verifyTypedData({ ...asFlow, address, signature: intentSignature })).toBe(false);
    expect(await verifyTypedData({ ...asIntent, address, signature: flowSignature })).toBe(false);
  });

  test("the signing domain and the wire intent are validated as for an Intent", () => {
    expect(() => hashFlowIntent(intent, { ...signingDomain, version: "2" } as unknown as IntentDomain)).toThrow();
    expect(() => hashFlowIntent(intent, { ...signingDomain, salt: vectors.policyHash } as IntentDomain))
      .toThrow();
    expect(() => hashFlowIntent({ ...intent, minPriceWad: "0" }, signingDomain)).toThrow();
    expect(hashFlowIntent({ ...intent, nonce: "1" }, signingDomain)).not.toBe(hashFlowIntent(intent, signingDomain));
  });

  test.each([
    ["EOA", solarVectors.eoaIntent, solarVectors.eoaFlowDigest],
    ["ERC-1271", solarVectors.erc1271Intent, solarVectors.erc1271FlowDigest],
  ])("Solar %s FlowIntent digest matches the contract's", (_kind, encoded, expected) => {
    expect(keccak256(stringToHex(flowIntentTypeString))).toBe(solarVectors.flowIntentTypehash as Hex);
    const flow = decodedIntent(encoded);
    expect(hashFlowIntent(flow, signingDomain)).toBe(expected as Hex);
    expect(hashTypedData(flowIntentTypedData(flow, signingDomain))).toBe(expected as Hex);
    expect(hashFlowIntent(flow, signingDomain)).not.toBe(hashIntent(flow, signingDomain));
  });
});
