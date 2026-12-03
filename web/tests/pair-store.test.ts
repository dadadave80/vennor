import { expect, test } from "bun:test";
import { createPairStore } from "../components/pair-store";

function harness() {
  const urls: string[] = [];
  let clock = 1_000;
  let reply = (url: string): Response => Response.json({ pair: new URL(url, "http://x").searchParams.get("pair") ?? "trading", n: urls.length });
  const store = createPairStore({
    fetcher: async (url) => (urls.push(url), reply(url)),
    now: () => clock,
    interval: () => () => {},
  });
  return { store, urls, tick: (ms: number) => (clock += ms), fail: (r: typeof reply) => (reply = r) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("two subscribers to one key share one fetch and one result", async () => {
  const { store, urls } = harness();
  let a = 0, b = 0;
  const stopA = store.subscribe("trading", () => a++);
  const stopB = store.subscribe("trading", () => b++);
  await settle();
  expect(urls).toEqual(["/api/pair"]);
  expect(store.get("trading").snapshot).toMatchObject({ pair: "trading" });
  expect(store.get("trading").loading).toBe(false);
  expect(a).toBeGreaterThan(0);
  expect(b).toBe(a);
  stopA();
  stopB();
});

test("refreshPair updates every subscriber, and a busting refresh bypasses caches", async () => {
  const { store, urls, tick } = harness();
  const seen: unknown[] = [];
  const stopA = store.subscribe("trading", () => seen.push(store.get("trading").snapshot));
  const stopB = store.subscribe("trading", () => {});
  await settle();
  tick(10);
  await store.refresh("trading", true);
  expect(urls[1]).toBe("/api/pair?t=1010");
  expect(store.get("trading").snapshot).toMatchObject({ n: 2 });
  expect(seen.at(-1)).toBe(store.get("trading").snapshot);
  stopA();
  stopB();
});

test("a busting refresh is not satisfied by an older read in flight", async () => {
  const { store, urls } = harness();
  const stop = store.subscribe("trading", () => {});
  await store.refresh("trading", true);
  await settle();
  expect(urls.length).toBe(2);
  expect(store.get("trading").snapshot).toMatchObject({ n: 2 });
  stop();
});

test("different keys fetch separately", async () => {
  const { store, urls } = harness();
  const stops = [store.subscribe("trading", () => {}), store.subscribe("cohort", () => {})];
  await settle();
  expect(urls.sort()).toEqual(["/api/pair", "/api/pair?pair=cohort"]);
  expect(store.get("cohort").snapshot).toMatchObject({ pair: "cohort" });
  stops.forEach((stop) => stop());
});

test("polls every 20 s, backs off after failures, keeps the last snapshot and turns stale", async () => {
  const { store, urls, tick, fail } = harness();
  const stop = store.subscribe("trading", () => {});
  await settle();
  tick(5_000);
  store.poll("trading");
  expect(urls.length).toBe(1);
  tick(15_000);
  store.poll("trading");
  await settle();
  expect(urls.length).toBe(2);
  fail(() => Response.json({ error: "Current chain state could not be verified. Refresh to try again." }, { status: 503 }));
  tick(20_000);
  store.poll("trading");
  await settle();
  const failed = store.get("trading");
  expect(failed.error).toBe("Current chain state could not be verified. Refresh to try again.");
  expect(failed.snapshot).toMatchObject({ n: 2 });
  expect(failed.stale).toBe(false);
  tick(4_000);
  store.poll("trading");
  expect(urls.length).toBe(3);
  tick(1_000);
  store.poll("trading");
  await settle();
  expect(urls.length).toBe(4);
  expect(store.get("trading").stale).toBe(true);
  tick(9_000);
  store.poll("trading");
  expect(urls.length).toBe(4);
  stop();
});
