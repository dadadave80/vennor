// Reads web/public/flow-coverage.json, exported by research/flow-coverage/export_web.py.

interface Cost {
  legs: number;
  legUsd: number;
  weightedBps: number;
}

export interface CoveragePool {
  key: string;
  label: string;
  legs: number;
  legUsd: number;
  inferredLegs: number;
  inferredLegUsdShare: number;
  peerNetting: Record<number, number>;
  swapFlowCoverage: Record<number, number>;
  placeboCoverage: Record<number, number>;
  medianSecondsToFullCover: number;
  samePoolCost: Cost;
}

export interface FlowCoverage {
  chain: string;
  venue: string;
  fromBlock: number;
  toBlock: number;
  fromUtc: string;
  toUtc: string;
  days: number;
  totals: {
    rebalances: number;
    managers: number;
    managersWithLegs: number;
    legs: number;
    legUsd: number;
    inferredLegs: number;
    inferredLegUsdShare: number;
  };
  windows: number[];
  pools: CoveragePool[];
  placeboHigher: number;
  cells: number;
  caveats: string[];
  generatedFrom: string;
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`${name} must be an object.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw Error(`${name} must be a nonempty string.`);
  return value;
}

function count(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error(`${name} must be a whole number.`);
  return value;
}

function finite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw Error(`${name} must be a number.`);
  return value;
}

function share(value: unknown, name: string): number {
  const result = finite(value, name);
  if (result < 0 || result > 1) throw Error(`${name} must be a share from 0 to 1.`);
  return result;
}

function utc(value: unknown, name: string): string {
  const result = text(value, name);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(result) || !Number.isFinite(Date.parse(result))) {
    throw Error(`${name} must be a UTC instant.`);
  }
  return result;
}

function byWindow(value: unknown, windows: number[], name: string): Record<number, number> {
  const item = object(value, name);
  const keys = Object.keys(item);
  if (keys.length !== windows.length || windows.some(w => !(String(w) in item))) {
    throw Error(`${name} must cover the same windows as every other measure.`);
  }
  return Object.fromEntries(windows.map(w => [w, share(item[String(w)], `${name} ${w}`)]));
}

export function readFlowCoverage(value: unknown): FlowCoverage {
  const file = object(value, "The study file");
  if (file.schema !== "vennor.flow-coverage.v1") throw Error("Use the flow coverage export, schema vennor.flow-coverage.v1.");
  if (!Array.isArray(file.caveats) || file.caveats.length === 0 ||
      !file.caveats.every(c => typeof c === "string" && c.trim())) {
    throw Error("The study file must list its caveats.");
  }
  const source = object(file.source, "source");
  const labels = new Map<string, string>();
  if (!Array.isArray(source.pools) || source.pools.length === 0) throw Error("source.pools must list the study pools.");
  for (const entry of source.pools) {
    const pool = object(entry, "source pool");
    const fee = count(pool.feeTier, "source pool feeTier");
    labels.set(text(pool.key, "source pool key"), `${text(pool.pair, "source pool pair")} ${fee / 10_000}%`);
  }
  const totals = object(file.totals, "totals");
  if (!Array.isArray(file.pools) || file.pools.length !== labels.size) throw Error("pools must match source.pools.");
  const first = object(object(file.pools[0], "pool").swapFlowCoverage, "swapFlowCoverage");
  const windows = Object.keys(first).map(Number).sort((a, b) => a - b);
  if (windows.length === 0 || windows.some(w => !Number.isSafeInteger(w) || w <= 0)) {
    throw Error("Windows must be whole minutes.");
  }
  const seen = new Set<string>();
  const pools = file.pools.map((entry): CoveragePool => {
    const pool = object(entry, "pool");
    const key = text(pool.key, "pool key");
    const label = labels.get(key);
    if (!label || seen.has(key)) throw Error(`Pool ${key} is not listed once in source.pools.`);
    seen.add(key);
    const cost = object(object(pool.costPaid, `${key} costPaid`).samePool, `${key} costPaid.samePool`);
    return {
      key,
      label,
      legs: count(pool.legs, `${key} legs`),
      legUsd: count(pool.legUsd, `${key} legUsd`),
      inferredLegs: count(pool.inferredLegs, `${key} inferredLegs`),
      inferredLegUsdShare: share(pool.inferredLegUsdShare, `${key} inferredLegUsdShare`),
      peerNetting: byWindow(pool.peerNetting, windows, `${key} peerNetting`),
      swapFlowCoverage: byWindow(pool.swapFlowCoverage, windows, `${key} swapFlowCoverage`),
      placeboCoverage: byWindow(pool.placeboCoverage, windows, `${key} placeboCoverage`),
      medianSecondsToFullCover: count(pool.medianSecondsToFullCover, `${key} medianSecondsToFullCover`),
      samePoolCost: {
        legs: count(cost.legs, `${key} same-pool cost legs`),
        legUsd: count(cost.legUsd, `${key} same-pool cost legUsd`),
        weightedBps: finite(cost.weightedBps, `${key} same-pool cost weightedBps`),
      },
    };
  });
  const result: FlowCoverage = {
    chain: text(source.chain, "source.chain"),
    venue: text(source.venue, "source.venue"),
    fromBlock: count(source.fromBlock, "source.fromBlock"),
    toBlock: count(source.toBlock, "source.toBlock"),
    fromUtc: utc(source.fromUtc, "source.fromUtc"),
    toUtc: utc(source.toUtc, "source.toUtc"),
    days: finite(source.days, "source.days"),
    totals: {
      rebalances: count(totals.rebalances, "totals.rebalances"),
      managers: count(totals.managers, "totals.managers"),
      managersWithLegs: count(totals.managersWithLegs, "totals.managersWithLegs"),
      legs: count(totals.legs, "totals.legs"),
      legUsd: count(totals.legUsd, "totals.legUsd"),
      inferredLegs: count(totals.inferredLegs, "totals.inferredLegs"),
      inferredLegUsdShare: share(totals.inferredLegUsdShare, "totals.inferredLegUsdShare"),
    },
    windows,
    pools,
    placeboHigher: pools.reduce((sum, p) => sum + windows.filter(w => p.placeboCoverage[w] > p.swapFlowCoverage[w]).length, 0),
    cells: pools.length * windows.length,
    caveats: file.caveats as string[],
    generatedFrom: text(file.generatedFrom, "generatedFrom"),
  };
  if (result.totals.managersWithLegs > result.totals.managers || result.totals.inferredLegs > result.totals.legs ||
      result.toBlock < result.fromBlock) throw Error("The study totals are inconsistent.");
  return result;
}

export function percent(value: number, places = 1): string {
  return (value * 100).toFixed(places) + "%";
}

export function bps(value: number): string {
  return value.toFixed(1) + " bps";
}

export function whole(value: number): string {
  return value.toLocaleString("en-US");
}

export function usd(value: number): string {
  return "$" + whole(value);
}

export function duration(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export function day(instant: string): string {
  return new Date(instant).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
