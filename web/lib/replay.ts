import { compareRuns, flowScenarioId, formatAmount, numberLabel, parseEvidence, type Scenario } from "./evidence";

export interface ReplayVault {
  name: string;
  sellAsset: "WETH" | "USDC";
  buyAsset: "WETH" | "USDC";
  sold: string;
  matchedSell: string;
  matchedBuy: string;
  residualSell: string;
  residualBuy: string;
  chargedUsdc: string;
  sizeShare: number;
  matchedShare: number;
}

export interface ReplayRoute {
  id: string;
  matchedWeth: string;
  externalWeth: string; // Gross external sales across both vaults, expressed in WETH equivalent.
  callGas: string;
  vaults: [ReplayVault, ReplayVault];
}

export interface ReplayCase {
  enabled: ReplayRoute;
  disabled: ReplayRoute;
  externalReduction: string;
  gasDelta: string;
}

export interface ReplayFlow {
  id: string;
  flowIntentDigest: string; // Labels the flow badge only; comparisons keep using objectiveDigests.
  sellAsset: "WETH" | "USDC";
  buyAsset: "WETH" | "USDC";
  requested: string;
  flowSell: string;
  flowBuy: string;
  sold: string;
  residualSell: string;
  residualBuy: string;
  chargedUsdc: string;
  received: string;
  publicShare: number;
  publicSaleDisplay: string;
  residualSaleDisplay: string;
  signedMinimum?: string;
  rangeBefore?: [number, number];
  rangeAfter?: [number, number];
}

export interface Replay {
  runId: string;
  opposing: ReplayCase;
  sameDirection: ReplayCase;
  flow?: ReplayFlow;
}

/** A charge for display: two decimals, "<0.01" for a non-zero charge below a cent. The exact value stays in the data. */
export function chargeDisplay(exact: string) {
  const [whole = "0", fraction = ""] = exact.replace(/,/g, "").split(".");
  const cents = BigInt(whole + (fraction + "00").slice(0, 2)) + (Number(fraction[2] ?? "0") >= 5 ? 1n : 0n);
  if (cents === 0n) return /[1-9]/.test(fraction) ? "<0.01" : "0.00";
  const s = cents.toString().padStart(3, "0");
  return s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + s.slice(-2);
}

function chartShare(part: bigint, total: bigint): number {
  return total === 0n ? 0 : Number((part * 1_000_000n + total / 2n) / total) / 1_000_000;
}

// The requested size of a leg is what settlement sold plus what public flow filled first.
function requested(fill: NonNullable<Scenario["fills"]>[number]): bigint {
  return BigInt(fill.sold) + BigInt(fill.flowSell ?? 0);
}

function replayRoute(scenario: Scenario): ReplayRoute | null {
  const { fills, matched0, matched1, externalBaseEquivalent0, grossRequestedBase0, priceWad, gasUsed } = scenario;
  if (scenario.executionMode !== "paired" || !fills || fills.length !== 2 ||
      !matched0 || !matched1 || !externalBaseEquivalent0 || !grossRequestedBase0 || !priceWad || gasUsed === undefined ||
      scenario.gasScope !== "clearinghouse-call-execution-only") return null;
  if ((!scenario.crossingEnabled || fills[0].sellToken0 === fills[1].sellToken0) &&
      (BigInt(matched0) !== 0n || BigInt(matched1) !== 0n)) return null;
  const price = BigInt(priceWad);
  // Express both assets at the recorded mark before dividing, preserving sub-atom remainders.
  const quoteWeight = fills.map(f => f.sellToken0 ? price : 10n ** 18n);
  const size = fills.map((f, i) => requested(f) * quoteWeight[i]);
  const gross = size[0] + size[1];
  const external = fills.reduce((sum, f, i) => sum + BigInt(f.residualSell) * quoteWeight[i], 0n);
  if (price === 0n || gross === 0n || BigInt(grossRequestedBase0) !== gross / price ||
      BigInt(externalBaseEquivalent0) !== external / price) return null;

  function vault(fill: NonNullable<Scenario["fills"]>[number], index: number): ReplayVault | null {
    const recorded = scenario.vaults[index];
    if (!recorded.chargedCostQuote ||
        BigInt(fill.sold) !== BigInt(fill.matchedSell) + BigInt(fill.residualSell) ||
        fill.matchedSell !== (fill.sellToken0 ? matched0 : matched1) ||
        fill.matchedBuy !== (fill.sellToken0 ? matched1 : matched0)) return null;
    const sellDecimals = fill.sellToken0 ? 18 : 6;
    const buyDecimals = fill.sellToken0 ? 6 : 18;
    return {
      name: recorded.name,
      sellAsset: fill.sellToken0 ? "WETH" : "USDC",
      buyAsset: fill.sellToken0 ? "USDC" : "WETH",
      sold: formatAmount(fill.sold, sellDecimals, sellDecimals),
      matchedSell: formatAmount(fill.matchedSell, sellDecimals, sellDecimals),
      matchedBuy: formatAmount(fill.matchedBuy, buyDecimals, buyDecimals),
      residualSell: formatAmount(fill.residualSell, sellDecimals, sellDecimals),
      residualBuy: formatAmount(fill.residualBuy, buyDecimals, buyDecimals),
      chargedUsdc: formatAmount(recorded.chargedCostQuote, 6),
      sizeShare: chartShare(size[index], gross),
      matchedShare: chartShare(BigInt(fill.matchedSell), BigInt(fill.sold)),
    };
  }

  const a = vault(fills[0], 0), b = vault(fills[1], 1);
  if (!a || !b) return null;
  return {
    id: scenario.id,
    matchedWeth: formatAmount(matched0, 18, 18),
    externalWeth: formatAmount(externalBaseEquivalent0, 18, 18),
    callGas: numberLabel(gasUsed),
    vaults: [a, b],
  };
}

function replayCase(scenarios: Scenario[], enabledId: string, disabledId: string, opposing: boolean): ReplayCase | null {
  const on = scenarios.find(s => s.id === enabledId);
  const off = scenarios.find(s => s.id === disabledId);
  const difference = compareRuns(on, off);
  if (!on || !off || !difference.comparable || difference.gasDelta === undefined) return null;
  const enabled = replayRoute(on), disabled = replayRoute(off);
  if (!enabled || !disabled || (enabled.vaults[0].sellAsset !== enabled.vaults[1].sellAsset) !== opposing ||
      enabled.vaults.some((v, i) => v.sellAsset !== disabled.vaults[i].sellAsset || v.sold !== disabled.vaults[i].sold)) return null;
  const externalReduction = difference.reduction ?? (difference.increase && "-" + difference.increase);
  if (!externalReduction) return null;
  return {
    enabled,
    disabled,
    externalReduction,
    gasDelta: (BigInt(difference.gasDelta) > 0n ? "+" : "") + numberLabel(difference.gasDelta),
  };
}

export function replayFlow(scenario: Scenario): ReplayFlow | null {
  const fill = scenario.fills?.[0], recorded = scenario.vaults[0];
  const { grossRequestedBase0, priceWad, flowIntentDigest } = scenario;
  if (scenario.executionMode !== "single" || scenario.fills?.length !== 1 || !fill?.flowSell || !fill.flowBuy ||
      !flowIntentDigest || !grossRequestedBase0 || !priceWad || !recorded?.chargedCostQuote) return null;
  const price = BigInt(priceWad);
  const quoteWeight = fill.sellToken0 ? price : 10n ** 18n;
  if (!scenario.success || BigInt(fill.matchedSell) !== 0n || BigInt(fill.matchedBuy) !== 0n ||
      BigInt(fill.flowSell) === 0n || BigInt(fill.flowBuy) === 0n || price === 0n || BigInt(fill.sold) !== BigInt(fill.matchedSell) + BigInt(fill.residualSell) ||
      BigInt(grossRequestedBase0) !== requested(fill) * quoteWeight / price) return null;
  const sellDecimals = fill.sellToken0 ? 18 : 6;
  const buyDecimals = fill.sellToken0 ? 6 : 18;
  return {
    id: scenario.id,
    flowIntentDigest,
    sellAsset: fill.sellToken0 ? "WETH" : "USDC",
    buyAsset: fill.sellToken0 ? "USDC" : "WETH",
    requested: formatAmount(String(requested(fill)), sellDecimals, sellDecimals),
    flowSell: formatAmount(fill.flowSell, sellDecimals, sellDecimals),
    flowBuy: formatAmount(fill.flowBuy, buyDecimals, buyDecimals),
    sold: formatAmount(fill.sold, sellDecimals, sellDecimals),
    residualSell: formatAmount(fill.residualSell, sellDecimals, sellDecimals),
    residualBuy: formatAmount(fill.residualBuy, buyDecimals, buyDecimals),
    chargedUsdc: formatAmount(recorded.chargedCostQuote, 6),
    received: formatAmount(String(BigInt(fill.flowBuy) + BigInt(fill.residualBuy)), buyDecimals, buyDecimals),
    publicShare: chartShare(BigInt(fill.flowSell), requested(fill)),
    publicSaleDisplay: replayDisplayAmount(fill.flowSell, sellDecimals),
    residualSaleDisplay: replayDisplayAmount(fill.residualSell, sellDecimals),
    // The benchmark signs this minimum in FlowBenchmark.t.sol. Other signatures carry their own terms.
    signedMinimum: flowIntentDigest.toLowerCase() === "0x500fe50fc6e2b4f27f59387bd5c05e3a0dbff053b1f04b0b766ab61ab79770a7" ? "1,990" : undefined,
    rangeBefore: recorded.beforeLower !== undefined && recorded.beforeUpper !== undefined
      ? [recorded.beforeLower, recorded.beforeUpper] : undefined,
    rangeAfter: recorded.lower !== undefined && recorded.upper !== undefined ? [recorded.lower, recorded.upper] : undefined,
  };
}

function replayDisplayAmount(value: string, decimals: number) {
  const places = Math.min(5, decimals);
  const unit = 10n ** BigInt(decimals - places);
  const atoms = BigInt(value);
  const rounded = (atoms + unit / 2n) / unit;
  const display = formatAmount(String(rounded), places, places);
  if (atoms === rounded * unit) return display;
  return rounded === 0n ? "<0.00001" : "≈ " + display;
}

// Compact, serializable readout of the two controlled benchmarks for the public replay.
export function buildReplay(raw: unknown): Replay | null {
  let evidence;
  try {
    evidence = parseEvidence(raw);
  } catch {
    return null;
  }
  if (evidence.schemaVersion !== 2 || !evidence.runId || evidence.evidenceLevel !== "local-canonical-core") return null;
  const opposing = replayCase(evidence.scenarios, "crossed", "crossing-disabled", true);
  const sameDirection = replayCase(evidence.scenarios, "same-direction-enabled", "same-direction-disabled", false);
  const flowScenario = evidence.scenarios.find(s => s.id === flowScenarioId);
  const flow = flowScenario && replayFlow(flowScenario);
  return opposing && sameDirection ? { runId: evidence.runId, opposing, sameDirection, ...(flow && { flow }) } : null;
}
