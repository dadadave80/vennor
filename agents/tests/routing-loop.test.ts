import { expect, test } from "bun:test";
import { awaitExecution } from "../src/routing-loop";

test("rechecks when quotes change, with a hard original wait bound", async () => {
  let time = 1000, attempts = 0;
  const iso = (n: number) => new Date(n).toISOString();
  const clock = {
    now: () => iso(time),
    waitUntil: async (t: string) => {
      time = Date.parse(t);
    },
  };
  const decision = await awaitExecution(
    async () => {
      ++attempts;
      return { kind: "wait", reconsiderAt: iso(time + 6) };
    },
    { maxMatchWaitMs: "10" },
    clock,
  );
  expect(decision).toEqual({ kind: "reject", reasonCode: "wait-bound-exhausted" });
  expect(time).toBe(1010);
  expect(attempts).toBe(3);
});
test("stopped clock and cancellation end the wait", async () => {
  const time = "2026-11-28T13:00:00.000Z";
  const fixed = { now: () => time, waitUntil: async () => {} };
  expect(
    await awaitExecution(async () => ({ kind: "wait", reconsiderAt: time }), { maxMatchWaitMs: "10" }, fixed),
  )
    .toEqual({ kind: "reject", reasonCode: "routing-clock-did-not-advance" });
  expect(
    await awaitExecution(
      async () => {
        throw Error("unexpected request");
      },
      { maxMatchWaitMs: "10" },
      fixed,
      AbortSignal.abort(),
    ),
  )
    .toEqual({ kind: "reject", reasonCode: "routing-aborted" });
});

test("a peer arrival can interrupt the matching wait", async () => {
  let time = 1000;
  const iso = (n: number) => new Date(n).toISOString();
  const clock = {
    now: () => iso(time),
    waitUntil: async () => {
      time += 2;
    },
  };
  const result = await awaitExecution(
    async () =>
      time === 1000
        ? { kind: "wait", reconsiderAt: iso(1010) }
        : { kind: "reject", reasonCode: "peer-closed" },
    { maxMatchWaitMs: "10" },
    clock,
  );
  expect(result).toEqual({ kind: "reject", reasonCode: "peer-closed" });
  expect(time).toBe(1002);
});
