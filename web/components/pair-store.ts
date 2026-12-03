import { useCallback, useSyncExternalStore } from "react";
import type { PairSnapshot } from "../lib/pair-observer";
import type { PairKey } from "../lib/workspace-roles";
import { startVisibleInterval } from "./use-visible-interval";

export type PairState = {
  snapshot: PairSnapshot | null;
  error: string | null;
  loading: boolean;
  /** Client clock (ms) of the last successful read. */
  updatedAt: number | null;
  /** Two polls in a row have failed, or the last success is older than two poll periods. */
  stale: boolean;
};

const pollMs = 20_000;
const tickMs = 5_000;
const backoffMs = [5_000, 10_000, 20_000];
const unavailable = "Current chain state could not be verified.";
const initial: PairState = { snapshot: null, error: null, loading: true, updatedAt: null, stale: false };

type Entry = {
  state: PairState;
  listeners: Set<() => void>;
  seq: number;
  inflight?: Promise<void>;
  attemptAt: number;
  failures: number;
  stop?: () => void;
};

export function createPairStore({
  fetcher = (url: string) => fetch(url),
  now = Date.now,
  interval = startVisibleInterval,
}: {
  fetcher?: (url: string) => Promise<Response>;
  now?: () => number;
  interval?: (fn: () => void, ms: number) => () => void;
} = {}) {
  const entries = new Map<PairKey, Entry>();
  const entry = (key: PairKey) => {
    let e = entries.get(key);
    if (!e) entries.set(key, e = { state: initial, listeners: new Set(), seq: 0, attemptAt: 0, failures: 0 });
    return e;
  };
  const set = (e: Entry, patch: Partial<PairState>) => {
    e.state = { ...e.state, ...patch };
    for (const listener of e.listeners) listener();
  };

  /** A busting refresh supersedes any read already in flight. */
  function refresh(key: PairKey, bust = false): Promise<void> {
    const e = entry(key);
    if (e.inflight && !bust) return e.inflight;
    const seq = ++e.seq;
    e.attemptAt = now();
    if (!e.state.loading) set(e, { loading: true });
    const query = [key === "trading" ? "" : "pair=" + key, bust ? "t=" + now() : ""].filter(Boolean).join("&");
    const url = "/api/pair" + (query && "?" + query);
    const run = Promise.resolve().then(async () => {
      try {
        const response = await fetcher(url);
        const body = await response.json().catch(() => null);
        if (!response.ok || !body) throw Error(typeof body?.error === "string" ? body.error : unavailable);
        if (seq !== e.seq) return;
        e.failures = 0;
        set(e, { snapshot: body as PairSnapshot, error: null, loading: false, updatedAt: now(), stale: false });
      } catch (error) {
        if (seq !== e.seq) return;
        e.failures++;
        const message = error instanceof Error && error.message !== "" && !(error instanceof TypeError) ? error.message : unavailable;
        set(e, { error: message, loading: false, stale: e.state.stale || e.failures >= 2 });
      } finally {
        if (seq === e.seq) e.inflight = undefined;
      }
    });
    e.inflight = run;
    return run;
  }

  function poll(key: PairKey) {
    const e = entry(key);
    const { updatedAt, stale } = e.state;
    if (updatedAt !== null && !stale && now() - updatedAt > 2 * pollMs) set(e, { stale: true });
    if (e.inflight) return;
    const wait = e.failures ? backoffMs[Math.min(e.failures, backoffMs.length) - 1]! : pollMs;
    if (e.attemptAt && now() - e.attemptAt < wait) return;
    void refresh(key);
  }

  function subscribe(key: PairKey, listener: () => void) {
    const e = entry(key);
    e.listeners.add(listener);
    if (e.listeners.size === 1) {
      e.stop = interval(() => poll(key), tickMs);
      poll(key);
    }
    return () => {
      e.listeners.delete(listener);
      if (e.listeners.size === 0) {
        e.stop?.();
        e.stop = undefined;
      }
    };
  }

  return { get: (key: PairKey) => entry(key).state, subscribe, refresh, poll };
}

const store = createPairStore();

/** Every consumer of a key shares one fetch and one result. */
export function refreshPair(pairKey: PairKey, bust = false) {
  return store.refresh(pairKey, bust);
}

export function usePair(pairKey: PairKey = "trading") {
  const subscribe = useCallback((listener: () => void) => store.subscribe(pairKey, listener), [pairKey]);
  const state = useSyncExternalStore(subscribe, () => store.get(pairKey), () => initial);
  const refresh = useCallback((bust?: boolean) => store.refresh(pairKey, bust), [pairKey]);
  return { ...state, refresh };
}
