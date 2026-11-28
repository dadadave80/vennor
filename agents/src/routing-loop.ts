import { setTimeout as sleep } from "node:timers/promises";
import { isUint, type UTC } from "@vennor/sdk";
import type { QueueRules } from "./queue";
import type { RouteResult } from "./router";

export interface RoutingClock {
  now(): UTC;
  /** May wake early when a peer or quote arrives. */
  waitUntil(time: UTC, signal?: AbortSignal): Promise<void>;
}

const wallClock: RoutingClock = {
  now: () => new Date().toISOString(),
  async waitUntil(time, signal) {
    const delay = Date.parse(time) - Date.now();
    // JS timers accept a signed 32-bit delay. A long authorized window may need multiple sleeps.
    if (delay > 0) await sleep(Math.min(delay, 2_147_483_647), undefined, { signal });
  },
};

/** Re-read the queue, chain state and quotes on every wake. The caller retains custody of signed requests. */
export async function awaitExecution(
  attempt: (signal?: AbortSignal) => Promise<RouteResult>,
  rules: Pick<QueueRules, "maxMatchWaitMs">,
  clock: RoutingClock = wallClock,
  signal?: AbortSignal,
): Promise<RouteResult> {
  if (!isUint(rules.maxMatchWaitMs, 64)) return { kind: "reject", reasonCode: "invalid-wait-bound" };
  const start = Date.parse(clock.now());
  if (!Number.isFinite(start)) return { kind: "reject", reasonCode: "invalid-routing-clock" };
  const limit = BigInt(start) + BigInt(rules.maxMatchWaitMs);
  let before = start;
  while (!signal?.aborted) {
    const outcome = await attempt(signal);
    if (signal?.aborted) break;
    if (outcome.kind !== "wait") return outcome;
    const current = Date.parse(clock.now());
    const proposed = Date.parse(outcome.reconsiderAt);
    if (!Number.isFinite(current) || !Number.isFinite(proposed) || current < before) {
      return { kind: "reject", reasonCode: "invalid-routing-clock" };
    }
    if (BigInt(current) >= limit) return { kind: "reject", reasonCode: "wait-bound-exhausted" };
    // If provider work crossed the requested wake, recheck promptly without spinning on a stalled clock.
    const wake = BigInt(Math.max(current + 1, proposed));
    try {
      await clock.waitUntil(new Date(Number(wake < limit ? wake : limit)).toISOString(), signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      break;
    }
    before = Date.parse(clock.now());
    if (!Number.isFinite(before) || before <= current) {
      return { kind: "reject", reasonCode: "routing-clock-did-not-advance" };
    }
  }
  return { kind: "reject", reasonCode: "routing-aborted" };
}
