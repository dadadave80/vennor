import {
  type Address,
  decodeEventLog,
  decodeFunctionData,
  domainSeparator,
  encodeAbiParameters,
  erc20Abi,
  getAbiItem,
  type Hash,
  type Hex,
  keccak256,
  type PublicClient,
  toEventSelector,
  type TransactionReceipt,
  zeroAddress,
} from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, vennorFactoryAbi } from "./abi";
import type { DeploymentManifest, VerifiedDeployment } from "./deployment";
import { settlementTransfersMatch } from "./receipt-transfers";
import { hashIntent, type Intent, type RuntimeIntent } from "./intent";
import { isHash, type ValidationResult } from "./validation";

const settlementEvents = ["VaultSettled", "SingleSettled", "BatchSettled"].map((name) =>
  getAbiItem({
    abi: pairClearinghouseAbi,
    name: name as "VaultSettled" | "SingleSettled" | "BatchSettled",
  })
);
const topics = new Set(settlementEvents.map(toEventSelector));
type Context = Pick<VerifiedDeployment, "chainId" | "clearinghouse" | "vaults">;
export type SettlementLeg = {
  batchId: Hash;
  vault: Address;
  nonce: bigint;
  sold: bigint;
  matchedSell: bigint;
  matchedBuy: bigint;
  residualSell: bigint;
  residualBuy: bigint;
  explicitFeeQuote: bigint;
  chargedCostQuote: bigint;
  before0: bigint;
  before1: bigint;
  after0: bigint;
  after1: bigint;
  liquidity: bigint;
};
type Completion =
  | { mode: "single"; vault: Address; batchId: Hash; solver: Address; priceWad: bigint }
  | {
    mode: "paired";
    batchId: Hash;
    solver: Address;
    priceWad: bigint;
    matched0: bigint;
    matched1: bigint;
    crossingEnabled: boolean;
  };

export type SettlementReceipt = Completion & {
  chainId: number;
  clearinghouse: Address;
  transactionHash: Hash;
  blockHash: Hash;
  blockNumber: bigint;
  legs: SettlementLeg[];
};
const invalid = (code: string, path: string) => ({ ok: false as const, errors: [{ code, path }] });
type MinedReceipt = Pick<
  TransactionReceipt,
  "status" | "logs" | "transactionHash" | "blockHash" | "blockNumber"
>;

/** Decode only the selected clearinghouse's transaction logs. No end-of-block balance reads enter the receipt. */
export function decodeSettlementReceipt(
  deployment: Context,
  receipt: MinedReceipt & { chainId: number },
): ValidationResult<SettlementReceipt> {
  if (receipt.chainId !== deployment.chainId) return invalid("wrong-chain", "chainId");
  if (receipt.status !== "success") return invalid("transaction-reverted", "status");
  const legs: SettlementLeg[] = [];
  let completion: Completion | undefined;
  let previousIndex = -1;
  for (const [i, log] of receipt.logs.entries()) {
    if (
      log.address.toLowerCase() !== deployment.clearinghouse.toLowerCase() || !log.topics[0] ||
      !topics.has(log.topics[0])
    ) continue;
    const path = "logs." + i;
    if (
      log.removed || log.transactionHash !== receipt.transactionHash ||
      log.blockHash !== receipt.blockHash ||
      log.blockNumber !== receipt.blockNumber || log.logIndex === null || log.logIndex <= previousIndex
    ) {
      return invalid("inconsistent-log", path);
    }
    previousIndex = log.logIndex;
    if (completion) return invalid("unexpected-settlement-event", path);
    try {
      const event = decodeEventLog({
        abi: pairClearinghouseAbi,
        data: log.data,
        topics: log.topics,
        strict: true,
      });
      if (event.eventName === "VaultSettled") {
        const leg = event.args;
        if (
          !deployment.vaults.some((v) => v.vault.toLowerCase() === leg.vault.toLowerCase()) ||
          legs.some((v) => v.vault === leg.vault) || leg.sold !== leg.matchedSell + leg.residualSell ||
          (leg.residualSell === 0n) !== (leg.residualBuy === 0n) ||
          leg.chargedCostQuote < leg.explicitFeeQuote || leg.liquidity === 0n
        ) {
          return invalid("invalid-settlement-leg", path);
        }
        legs.push(leg);
      } else if (event.eventName === "SingleSettled") {
        completion = { mode: "single", ...event.args };
      } else if (event.eventName === "BatchSettled") {
        completion = { mode: "paired", ...event.args };
      }
    } catch {
      return invalid("invalid-event-encoding", path);
    }
  }
  if (!completion || completion.priceWad === 0n || legs.some((l) => l.batchId !== completion?.batchId)) {
    return invalid("incomplete-settlement", "logs");
  }
  if (completion.mode === "single") {
    if (
      legs.length !== 1 || legs[0]!.vault !== completion.vault || legs[0]!.matchedSell !== 0n ||
      legs[0]!.matchedBuy !== 0n
    ) {
      return invalid("invalid-single-settlement", "logs");
    }
  } else {
    if (legs.length !== 2) return invalid("invalid-paired-settlement", "logs");
    const [a, b] = legs as [SettlementLeg, SettlementLeg];
    if (
      a.vault.toLowerCase() !== deployment.vaults[0].vault.toLowerCase() ||
      b.vault.toLowerCase() !== deployment.vaults[1].vault.toLowerCase() ||
      a.matchedSell !== b.matchedBuy || a.matchedBuy !== b.matchedSell ||
      !((a.matchedSell === completion.matched0 && a.matchedBuy === completion.matched1) ||
        (a.matchedSell === completion.matched1 && a.matchedBuy === completion.matched0)) ||
      (!completion.crossingEnabled && (completion.matched0 !== 0n || completion.matched1 !== 0n))
    ) {
      return invalid("invalid-paired-settlement", "logs");
    }
  }
  return {
    ok: true,
    value: {
      ...completion,
      chainId: deployment.chainId,
      clearinghouse: deployment.clearinghouse,
      transactionHash: receipt.transactionHash,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      legs,
    },
  };
}

export async function readSettlementReceipt(
  client: PublicClient,
  deployment: Context,
  transactionHash: Hash,
): Promise<ValidationResult<SettlementReceipt>> {
  try {
    const chainId = await client.getChainId();
    if (chainId !== deployment.chainId) return invalid("wrong-chain", "chainId");
    const receipt = await client.getTransactionReceipt({ hash: transactionHash });
    const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (canonical.hash !== receipt.blockHash || receipt.transactionHash !== transactionHash) {
      return invalid("receipt-reorg", "blockHash");
    }
    return decodeSettlementReceipt(deployment, { ...receipt, chainId });
  } catch {
    return invalid("receipt-unavailable", "transactionHash");
  }
}

type ReceiptEvent = {
  name: string;
  address: Address;
  logIndex: number;
  args: Record<string, string | number | boolean>;
};
export type ReceiptLeg =
  & { [K in keyof SettlementLeg]: SettlementLeg[K] extends bigint ? string : SettlementLeg[K] }
  & {
    lower: number | null;
    upper: number | null;
    remainingBudgetQuote: string | null;
    positionEpoch: string | null;
    intentDigest: Hash | null;
  };
export type NormalizedReceipt = {
  schema: "vennor.receipt.v1";
  chainId: string;
  blockNumber: string;
  blockHash: Hash;
  transactionHash: Hash;
  transactionIndex: number;
  kind: "single" | "paired" | "lifecycle" | "cancellation" | "fragment" | "reverted";
  vaults: Address[];
  events: ReceiptEvent[];
  legs: ReceiptLeg[];
  buildId: Hash;
  sourceRevision: string;
  clearinghouse: Address;
  reconciliation: { status: "reconciled" | "partial" | "reverted"; missing: string[] };
};
type TxBinding = {
  to: Address | null;
  from: Address;
  input: Hex;
  hash: Hash;
  blockHash: Hash | null;
  transactionIndex: number | null;
};
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const vaultEvents = strategyVaultAbi.filter((e) => e.type === "event" && e.name !== "Approval");
const clearingEvents = pairClearinghouseAbi.filter((e) =>
  e.type === "event" &&
  ["VaultSettled", "SingleSettled", "BatchSettled", "PairRegistered", "NonceCancelled"].includes(e.name)
);
const factoryEvents = vennorFactoryAbi.filter((e) => e.type === "event");
const factoryTopics = new Set(factoryEvents.map(toEventSelector));
const vaultTopics = new Set(vaultEvents.map(toEventSelector));
const clearingTopics = new Set(
  clearingEvents.map((e) => toEventSelector(e as typeof settlementEvents[number])),
);
function toWire(obj: object): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v]),
  );
}

function settlementCall(deployment: DeploymentManifest, tx: TxBinding) {
  const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
  const domain = {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(deployment.chainId),
    verifyingContract: deployment.clearinghouse,
  } as const;
  const separator = domainSeparator({ domain }),
    kind = { type: "uint8" } as const,
    digest = { type: "bytes32" } as const,
    sender = { type: "address" } as const;
  const leg = (i: RuntimeIntent, buy: bigint, fee: bigint) => ({
    i,
    buy,
    fee,
    intentDigest: hashIntent(toWire(i) as Intent, domain),
  });
  if (call.functionName === "executeSingle") {
    const [i, , p] = call.args,
      inputs = getAbiItem({ abi: pairClearinghouseAbi, name: "executeSingle" }).inputs;
    return {
      mode: "single",
      legs: [leg(i, p.residualBuy, p.feeQuote)],
      cross: false,
      batchId: keccak256(
        encodeAbiParameters([kind, digest, inputs[0], inputs[2], sender], [1, separator, i, p, tx.from]),
      ),
    } as const;
  }
  if (call.functionName === "execute") {
    const [a, b, , , p] = call.args,
      inputs = getAbiItem({ abi: pairClearinghouseAbi, name: "execute" }).inputs;
    return {
      mode: "paired",
      legs: [leg(a, p.residualBuyA, p.feeAQuote), leg(b, p.residualBuyB, p.feeBQuote)],
      cross: p.enableCross,
      batchId: keccak256(
        encodeAbiParameters([kind, digest, inputs[0], inputs[1], inputs[4], sender], [
          0,
          separator,
          a,
          b,
          p,
          tx.from,
        ]),
      ),
    } as const;
  }
  throw Error("not-settlement");
}

function reconcileCall(
  d: DeploymentManifest,
  tx: TxBinding,
  settlement: SettlementReceipt,
  legs: ReceiptLeg[],
): false | boolean[] {
  const call = settlementCall(d, tx);
  if (
    call.mode !== settlement.mode || call.batchId !== settlement.batchId ||
    !sameAddress(tx.from, settlement.solver)
  ) return false;
  const wad = 10n ** 18n, p = settlement.priceWad;
  const positive = (v: bigint) => v > 0n ? v : 0n;
  let m0 = 0n, m1 = 0n;
  if (settlement.mode === "paired") {
    if (call.cross !== settlement.crossingEnabled) return false;
    const [a, b] = call.legs;
    if (call.cross && b && a.i.sellToken0 !== b.i.sellToken0) {
      const zero = a.i.sellToken0 ? a.i : b.i, one = a.i.sellToken0 ? b.i : a.i;
      const affordable = one.sellAmount * wad / p;
      m0 = zero.sellAmount < affordable ? zero.sellAmount : affordable;
      m1 = (m0 * p + wad - 1n) / wad;
    }
    if (settlement.matched0 !== m0 || settlement.matched1 !== m1) return false;
  }
  for (let n = 0; n < call.legs.length; n++) {
    const { i, buy, fee } = call.legs[n], v = settlement.legs[n], record = legs[n];
    const policy = d.vaults.find((v) => sameAddress(v.vault, i.vault));
    const cost = (sold: bigint, bought: bigint) =>
      positive(i.sellToken0 ? (sold * p + wad - 1n) / wad - bought : sold - bought * p / wad);
    const expense = cost(v.matchedSell, v.matchedBuy) + cost(v.residualSell, v.residualBuy) + fee;
    const before = v.before0 * p / wad + v.before1, after = v.after0 * p / wad + v.after1;
    const loss = positive(before - after), charged = loss > expense ? loss : expense;
    if (
      !policy || !sameAddress(policy.policyHash, i.policyHash) || !sameAddress(d.poolId, i.poolId) ||
      !sameAddress(v.vault, i.vault) ||
      i.nonce !== v.nonce || i.sellAmount !== v.sold || buy !== v.residualBuy ||
      fee !== v.explicitFeeQuote || charged !== v.chargedCostQuote ||
      v.matchedSell !== (i.sellToken0 ? m0 : m1) || v.matchedBuy !== (i.sellToken0 ? m1 : m0) ||
      i.minBuyAmount > v.matchedBuy + buy ||
      i.minLiquidity > v.liquidity || fee > i.maxExplicitFeeQuote || charged > i.maxActionCostQuote ||
      p < i.minPriceWad || p > i.maxPriceWad ||
      (record.positionEpoch !== null && BigInt(record.positionEpoch) !== i.positionEpoch + 1n)
    ) return false;
  }
  for (const [n, leg] of call.legs.entries()) {
    Object.assign(legs[n], { lower: leg.i.lower, upper: leg.i.upper, intentDigest: leg.intentDigest });
  }
  return call.legs.map((l) => l.i.sellToken0);
}

/** Normalize transaction-local facts. Missing trace evidence stays explicit, especially for redemptions. */
export function normalizeReceipt(
  d: DeploymentManifest,
  sourceRevision: string,
  r: MinedReceipt & { chainId: number; transactionIndex: number },
  tx?: TxBinding,
): ValidationResult<NormalizedReceipt> {
  if (
    r.chainId !== d.chainId || !isHash(r.blockHash) || !isHash(r.transactionHash) ||
    !Number.isSafeInteger(r.transactionIndex) ||
    r.transactionIndex < 0 || r.blockNumber < 0n || !/^[a-f0-9]{40}$/i.test(sourceRevision)
  ) return invalid("invalid-identity", "receipt");
  if (
    tx &&
    (tx.hash !== r.transactionHash || tx.blockHash !== r.blockHash ||
      tx.transactionIndex !== r.transactionIndex)
  ) return invalid("transaction-binding", "tx");
  const output: NormalizedReceipt = {
    schema: "vennor.receipt.v1",
    chainId: String(d.chainId),
    blockNumber: String(r.blockNumber),
    blockHash: r.blockHash,
    transactionHash: r.transactionHash,
    transactionIndex: r.transactionIndex,
    sourceRevision,
    buildId: d.buildId,
    clearinghouse: d.clearinghouse,
    kind: "lifecycle",
    vaults: [],
    legs: [],
    events: [],
    reconciliation: { status: "reconciled", missing: [] },
  };
  const touched = (address: Address) => {
    if (!output.vaults.some((v) => sameAddress(v, address))) output.vaults.push(address);
  };
  const miss = (reason: string) => {
    if (!output.reconciliation.missing.includes(reason)) output.reconciliation.missing.push(reason);
    output.reconciliation.status = "partial";
  };
  const related = tx?.to &&
    [d.clearinghouse, ...d.vaults.map((v) => v.vault), d.factory].some((a) => sameAddress(a, tx.to!));
  if (r.status === "reverted") {
    if (!related) return invalid("unrelated-transaction", "to");
    if (r.logs.length) return invalid("reverted-with-logs", "logs");
    output.kind = "reverted";
    output.reconciliation.status = "reverted";
    return { ok: true, value: output };
  }
  const transferTopic = toEventSelector("Transfer(address,address,uint256)");
  let last = -1;
  for (const log of r.logs) {
    const vault = d.vaults.find((v) => sameAddress(v.vault, log.address));
    const factory = sameAddress(d.factory, log.address);
    const currency = d.currencies.some((a) => sameAddress(a, log.address)) &&
      log.topics[0] === transferTopic;
    const ch = sameAddress(d.clearinghouse, log.address);
    if (
      (!vault && !ch && !factory && !currency) || !log.topics[0] ||
      (!currency && !(vault ? vaultTopics : factory ? factoryTopics : clearingTopics).has(log.topics[0]))
    ) continue;
    if (
      log.removed || log.logIndex === null || !Number.isSafeInteger(log.logIndex) ||
      log.logIndex <= last ||
      log.blockHash !== r.blockHash || log.transactionHash !== r.transactionHash ||
      log.blockNumber !== r.blockNumber ||
      log.transactionIndex !== r.transactionIndex
    ) return invalid("inconsistent-log", "logs");
    last = log.logIndex;
    try {
      const e = decodeEventLog({
        abi: currency
          ? erc20Abi
          : vault
          ? strategyVaultAbi
          : factory
          ? vennorFactoryAbi
          : pairClearinghouseAbi,
        topics: log.topics,
        data: log.data,
        strict: true,
      });
      const args = toWire(e.args ?? {});
      if (
        factory &&
        ((e.eventName === "VaultSeeded" &&
          !d.vaults.some((v) => sameAddress(v.vault, String(args.vault)))) ||
          (e.eventName === "PairCreated" && !sameAddress(d.clearinghouse, String(args.clearinghouse))))
      ) continue;
      if (currency) {
        const participants = d.vaults.filter((v) =>
          sameAddress(v.vault, String(args.from)) || sameAddress(v.vault, String(args.to))
        );
        if (!participants.length) continue;
        for (const participant of participants) touched(participant.vault);
      }
      output.events.push({
        name: currency ? "TokenTransfer" : e.eventName,
        address: log.address,
        logIndex: last,
        args,
      });
      if (vault) touched(vault.vault);
      else {
        for (const field of ["vault", "vaultA", "vaultB"]) {
          if (args[field] === undefined) continue;
          const known = d.vaults.find((v) => sameAddress(v.vault, String(args[field])));
          if (!known) return invalid("foreign-vault", "logs");
          touched(known.vault);
        }
      }
      if (e.eventName === "VaultSettled") {
        output.legs.push(
          {
            ...args,
            lower: null,
            upper: null,
            remainingBudgetQuote: null,
            positionEpoch: null,
            intentDigest: null,
          } as ReceiptLeg,
        );
      }
    } catch {
      return invalid("invalid-event-encoding", "logs");
    }
  }
  const management = output.events.some((e) =>
    ["SingleSettled", "BatchSettled", "VaultSettled", "SessionFinished"].includes(e.name)
  );
  if (!management && tx?.to && sameAddress(tx.to, d.clearinghouse)) {
    try {
      const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
      if (call.functionName === "execute" || call.functionName === "executeSingle") {
        // Currency transfers alone cannot establish completion of a settlement.
        output.kind = "fragment";
        miss("missing-clearinghouse-events");
        return { ok: true, value: output };
      }
      if (call.functionName === "cancelNonce") {
        const [vault, nonce] = call.args;
        const cancellations = output.events.filter((e) => e.name === "NonceCancelled");
        if (
          cancellations.length !== 1 || !sameAddress(String(cancellations[0].args.vault), vault) ||
          cancellations[0].args.nonce !== String(nonce)
        ) {
          output.kind = "fragment";
          miss("cancellation-event-mismatch");
          return { ok: true, value: output };
        }
      }
    } catch { /* Unknown selectors carry no direct settlement identity. */ }
  }
  if (!output.events.length) return invalid("unrelated-transaction", "logs");
  if (management) {
    const decoded = decodeSettlementReceipt(d, r);
    if (!decoded.ok) {
      output.kind = "fragment";
      for (const e of decoded.errors) miss(e.code);
    } else {
      output.kind = decoded.value.mode;
      const sessions = output.events.filter((e) => e.name === "SessionFinished");
      const settlementEvents = output.events.filter((e) => e.name === "VaultSettled");
      if (sessions.length !== output.legs.length) miss("session-count");
      for (const [n, leg] of output.legs.entries()) {
        const matches = sessions.filter((e) =>
          sameAddress(e.address, leg.vault) && e.args.batchId === leg.batchId &&
          e.args.chargedCostQuote === leg.chargedCostQuote && e.logIndex < settlementEvents[n].logIndex
        );
        if (matches.length === 1) {
          leg.positionEpoch = String(matches[0].args.positionEpoch);
          leg.remainingBudgetQuote = String(matches[0].args.remainingBudgetQuote);
        } else miss("session-budget-and-epoch");
      }
      if (!tx?.to || !sameAddress(tx.to, d.clearinghouse)) miss("settlement-calldata-or-trace");
      else {
        try {
          const directions = reconcileCall(d, tx, decoded.value, output.legs);
          if (!directions) miss("settlement-calldata-mismatch");
          else if (!settlementTransfersMatch(d, r.logs, decoded.value, directions)) {
            miss("settlement-token-transfers");
          }
        } catch {
          miss("settlement-calldata-mismatch");
        }
      }
    }
  } else if (output.events.every((e) => e.name === "NonceCancelled")) output.kind = "cancellation";
  const previousLifecycle = new Map<string, number>();
  for (const e of output.events) {
    if (e.name === "Redeemed" || e.name === "Subscribed") {
      const deposit = e.name === "Subscribed",
        vault = e.address,
        previous = previousLifecycle.get(vault.toLowerCase()) ?? -1;
      const movements = output.events.filter((m) => m.logIndex > previous && m.logIndex < e.logIndex);
      const paid = (name: string, address: Address, from: string, to: string, value: string) => {
        if (value === "0") return true;
        return movements.some((m) =>
          m.name === name && sameAddress(m.address, address) && sameAddress(String(m.args.from), from) &&
          sameAddress(String(m.args.to), to) && m.args.value === value
        );
      };
      if (
        !paid(
          "Transfer",
          vault,
          deposit ? zeroAddress : String(e.args.account),
          deposit ? String(e.args.receiver) : zeroAddress,
          String(e.args.shares),
        )
      ) miss("lifecycle-share-transfer");
      for (const [n, currency] of d.currencies.entries()) {
        if (
          !paid(
            "TokenTransfer",
            currency,
            deposit ? String(e.args.account) : vault,
            deposit ? vault : String(e.args.receiver),
            String(e.args["amount" + n]),
          )
        ) miss("lifecycle-token-transfers");
      }
      previousLifecycle.set(vault.toLowerCase(), e.logIndex);
    }
    if (e.name === "Redeemed") miss("redemption-post-assets-budget-range-liquidity-and-phase");
    if (e.name === "Subscribed") miss("subscription-post-assets-and-supply");
    if (e.name === "Activated") miss("activation-post-assets");
  }
  return { ok: true, value: output };
}
