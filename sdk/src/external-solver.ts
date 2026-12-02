import {
  type Address,
  getAddress,
  type Hash,
  hashTypedData,
  type Hex,
  type PublicClient,
  zeroAddress,
} from "viem";
import type { VerifiedDeployment } from "./deployment";
import { hashFlowIntent, hashIntent, type Intent, validateIntentWire } from "./intent";
import { verifyCuratorSignature } from "./signature";
import type { BlockRef } from "./types";
import type { SettlementCall } from "./simulation";
import { isAddress, isHash, isUint, requireValid } from "./validation";

export type ExternalRfq = {
  schema: "vennor-rfq/1";
  chainId: number;
  clearinghouse: Address;
  deploymentBlockHash: Hash;
  intent: Intent;
  intentDigest: Hash;
  signature: Hex;
};
export type ExternalQuote = {
  schema: "vennor-quote/1";
  deploymentBlockHash: Hash;
  intentDigest: Hash;
  solver: Address;
  remainingSell: string;
  offeredBuy: string;
  expiresAt: string;
  signature: Hex;
};
export type ExternalAward = {
  schema: "vennor-award/1";
  intentDigest: Hash;
  quoteDigest: Hash;
  signature: Hex;
  awardSignature: Hex;
};
type Deployment = VerifiedDeployment;
type SigningVenue = Pick<Deployment, "chainId" | "clearinghouse">;
export type ExternalSolverDomain = Pick<Deployment, "chainId" | "domain" | "blockHash" | "clearinghouse" | "vaults" | "poolId">;
const common = [{ name: "deploymentBlockHash", type: "bytes32" }, {
  name: "intentDigest",
  type: "bytes32",
}] as const;
const quoteFields = [
  ...common,
  { name: "solver", type: "address" },
  { name: "remainingSell", type: "uint256" },
  { name: "offeredBuy", type: "uint256" },
  { name: "expiresAt", type: "uint48" },
] as const;
const awardFields = [...common, { name: "quoteDigest", type: "bytes32" }] as const;
export const externalSolverTypes = {
  VennorRfq: common,
  VennorQuote: quoteFields,
  VennorAward: awardFields,
} as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const domain = (d: SigningVenue) => ({
  name: "Vennor Solver RFQ",
  version: "1",
  chainId: BigInt(d.chainId),
  verifyingContract: d.clearinghouse,
});
const commonMessage = (r: Pick<ExternalRfq, "intentDigest" | "deploymentBlockHash">) => ({
  deploymentBlockHash: r.deploymentBlockHash,
  intentDigest: r.intentDigest,
});
export function externalRfqTypedData(
  r: Pick<ExternalRfq, "intentDigest" | "deploymentBlockHash">,
  d: SigningVenue,
) {
  return {
    domain: domain(d),
    types: { VennorRfq: common },
    primaryType: "VennorRfq",
    message: commonMessage(r),
  } as const;
}
export function externalQuoteTypedData(q: Omit<ExternalQuote, "signature">, d: SigningVenue) {
  return {
    domain: domain(d),
    types: { VennorQuote: quoteFields },
    primaryType: "VennorQuote",
    message: {
      ...commonMessage(q),
      solver: q.solver,
      remainingSell: BigInt(q.remainingSell),
      offeredBuy: BigInt(q.offeredBuy),
      expiresAt: Number(q.expiresAt),
    },
  } as const;
}
export function externalQuoteDigest(q: Omit<ExternalQuote, "signature">, d: SigningVenue) {
  return hashTypedData(externalQuoteTypedData(q, d));
}
export function externalAwardTypedData(r: ExternalRfq, q: ExternalQuote, d: SigningVenue) {
  return {
    domain: domain(d),
    types: { VennorAward: awardFields },
    primaryType: "VennorAward",
    message: { ...commonMessage(r), quoteDigest: externalQuoteDigest(q, d) },
  } as const;
}
function fields(raw: unknown, schema: string, keys: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Expected a Vennor RFQ document.");
  const row = raw as Record<string, unknown>;
  if (
    row.schema !== schema || Object.keys(row).length !== keys.length + 1 ||
    !keys.every((key) => Object.hasOwn(row, key))
  ) throw Error("Unexpected fields in " + schema + ".");
  return row;
}
function signature(raw: unknown): Hex {
  if (typeof raw !== "string" || raw.length > 65538 || !/^0x(?:[0-9a-f]{2})*$/i.test(raw)) {
    throw Error("Invalid signature encoding.");
  }
  return raw as Hex;
}
function curator(d: ExternalSolverDomain, i: Intent) {
  const vault = d.vaults.find((v) => same(v.vault, i.vault));
  if (!vault || !same(i.poolId, d.poolId) || !same(i.policyHash, vault.policyHash)) {
    throw Error("The RFQ belongs to another vault, pool or mandate.");
  }
  return vault.curator;
}
export function parseExternalRfq(raw: unknown, d: ExternalSolverDomain): ExternalRfq {
  const r = fields(raw, "vennor-rfq/1", [
    "chainId",
    "clearinghouse",
    "deploymentBlockHash",
    "intent",
    "intentDigest",
    "signature",
  ]);
  const i = requireValid(validateIntentWire(r.intent));
  curator(d, i);
  const digest = hashIntent(i, d.domain);
  if (
    r.chainId !== d.chainId || !isAddress(r.clearinghouse) || !same(r.clearinghouse, d.clearinghouse) ||
    !isHash(r.deploymentBlockHash) || !same(r.deploymentBlockHash, d.blockHash) || !isHash(r.intentDigest) ||
    !same(r.intentDigest, digest) || i.sellAmount === "0"
  ) throw Error("RFQ deployment or intent mismatch.");
  return {
    schema: "vennor-rfq/1",
    chainId: d.chainId,
    clearinghouse: d.clearinghouse,
    deploymentBlockHash: d.blockHash,
    intentDigest: digest,
    intent: i,
    signature: signature(r.signature),
  };
}
/** executeSingle takes a full-leg quote and rounds the actual payment up after each public fill. */
export function externalQuoteAmounts(full: bigint, observed: bigint, offered: bigint, remaining = observed) {
  if (
    full <= 0n || observed <= 0n || observed > full || remaining < 0n || remaining > observed || offered <= 0n
  ) {
    throw Error("The remaining sale or offered output is invalid. Request a fresh quote.");
  }
  const planBuy = offered * full / observed;
  if (planBuy >= 1n << 256n) throw Error("Quoted output exceeds the clearinghouse uint256 range.");
  return { planBuy, required: (planBuy * remaining + full - 1n) / full };
}
export function parseExternalQuote(raw: unknown, r: ExternalRfq, d: ExternalSolverDomain): ExternalQuote {
  const q = fields(raw, "vennor-quote/1", [
    "deploymentBlockHash",
    "intentDigest",
    "solver",
    "remainingSell",
    "offeredBuy",
    "expiresAt",
    "signature",
  ]);
  if (
    !isHash(q.deploymentBlockHash) || !same(q.deploymentBlockHash, d.blockHash) ||
    !isHash(q.intentDigest) || !same(q.intentDigest, r.intentDigest) || !isAddress(q.solver) ||
    same(q.solver, zeroAddress) ||
    !isUint(q.remainingSell) || !isUint(q.offeredBuy) || !isUint(q.expiresAt, 48) ||
    BigInt(q.expiresAt) > BigInt(r.intent.deadline)
  ) throw Error("Quote binding, amount or deadline is invalid.");
  const sold = BigInt(r.intent.sellAmount),
    remaining = BigInt(q.remainingSell),
    offered = BigInt(q.offeredBuy);
  externalQuoteAmounts(sold, remaining, offered);
  if (offered * sold < BigInt(r.intent.minBuyAmount) * remaining) {
    throw Error("Quote misses the curator’s minimum output.");
  }
  return {
    schema: "vennor-quote/1",
    deploymentBlockHash: d.blockHash,
    intentDigest: r.intentDigest,
    solver: getAddress(q.solver),
    remainingSell: q.remainingSell,
    offeredBuy: q.offeredBuy,
    expiresAt: q.expiresAt,
    signature: signature(q.signature),
  };
}
export function parseExternalAward(
  raw: unknown,
  r: ExternalRfq,
  q: ExternalQuote,
  d: Deployment,
): ExternalAward {
  const a = fields(raw, "vennor-award/1", ["intentDigest", "quoteDigest", "signature", "awardSignature"]);
  const digest = externalQuoteDigest(q, d);
  if (
    !isHash(a.intentDigest) || !same(a.intentDigest, r.intentDigest) || !isHash(a.quoteDigest) ||
    !same(a.quoteDigest, digest)
  ) throw Error("Award does not select this intent and quote.");
  return {
    schema: "vennor-award/1",
    intentDigest: r.intentDigest,
    quoteDigest: digest,
    signature: signature(a.signature),
    awardSignature: signature(a.awardSignature),
  };
}
/** After verifyExternalAward, simulate this exact call from the quoted solver. Gas is paid separately. */
export function externalSettlementCall(
  r: ExternalRfq,
  q: ExternalQuote,
  a: ExternalAward,
  d: Deployment,
): Extract<SettlementCall, { mode: "single" }> {
  const request = parseExternalRfq(r, d), quote = parseExternalQuote(q, request, d);
  const award = parseExternalAward(a, request, quote, d);
  const { planBuy } = externalQuoteAmounts(
    BigInt(request.intent.sellAmount),
    BigInt(quote.remainingSell),
    BigInt(quote.offeredBuy),
  );
  return {
    mode: "single",
    leg: { intent: request.intent, signature: award.signature },
    plan: { residualBuy: planBuy, feeQuote: 0n },
  };
}
export async function verifyExternalRfq(
  c: PublicClient,
  d: Deployment,
  input: ExternalRfq,
): Promise<BlockRef> {
  const r = parseExternalRfq(input, d);
  const head = await c.getBlock({ blockHash: d.verifiedBlockHash });
  if (
    head.number !== d.blockNumber || head.timestamp < BigInt(r.intent.validAfter) ||
    head.timestamp > BigInt(r.intent.deadline)
  ) throw Error("RFQ is outside its signed execution window.");
  const block = {
    chainId: String(d.chainId),
    number: String(head.number),
    hash: d.verifiedBlockHash,
    timestamp: String(head.timestamp),
  };
  if (
    !await verifyCuratorSignature(
      c,
      d.clearinghouse,
      curator(d, r.intent),
      hashTypedData(externalRfqTypedData(r, d)),
      r.signature,
      block,
    )
  ) {
    throw Error("RFQ signature does not verify for the vault curator.");
  }
  // ERC-1271 wallets choose their own digest rules. Never publish a proof that could open or settle this leg.
  const owner = curator(d, r.intent);
  const code = await c.getBytecode({ address: owner, blockHash: block.hash, requireCanonical: true });
  if (code && code !== "0x") {
    const executable = await Promise.all(
      [r.intentDigest, hashFlowIntent(r.intent, d.domain)].map((digest) =>
        verifyCuratorSignature(c, d.clearinghouse, owner, digest, r.signature, block)
      ),
    );
    if (executable.some(Boolean)) {
      throw Error("This contract-wallet RFQ proof also authorizes execution. Keep it private.");
    }
  }
  return block;
}
export async function verifyExternalQuote(
  c: PublicClient,
  d: Deployment,
  r: ExternalRfq,
  quote: ExternalQuote,
) {
  const q = parseExternalQuote(quote, r, d);
  const block = await verifyExternalRfq(c, d, r);
  if (BigInt(q.expiresAt) <= BigInt(block.timestamp)) throw Error("This solver quote has expired.");
  if (
    !await verifyCuratorSignature(c, d.clearinghouse, q.solver, externalQuoteDigest(q, d), q.signature, block)
  ) {
    throw Error("The quoted solver did not sign these amounts and expiry.");
  }
  return block;
}
export async function verifyExternalAward(
  c: PublicClient,
  d: Deployment,
  r: ExternalRfq,
  q: ExternalQuote,
  award: ExternalAward,
) {
  const a = parseExternalAward(award, r, q, d);
  const block = await verifyExternalQuote(c, d, r, q);
  const owner = curator(d, r.intent);
  const valid = await Promise.all([
    verifyCuratorSignature(c, d.clearinghouse, owner, r.intentDigest, a.signature, block),
    verifyCuratorSignature(
      c,
      d.clearinghouse,
      owner,
      hashTypedData(externalAwardTypedData(r, q, d)),
      a.awardSignature,
      block,
    ),
  ]);
  if (valid.includes(false)) throw Error("Curator did not authorize both the settlement and selected quote.");
  return block;
}
