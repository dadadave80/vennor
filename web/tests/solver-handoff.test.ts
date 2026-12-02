import { expect, test } from "bun:test";
import type { ExternalRfq } from "@vennor/sdk";
import { readHandoffFile, readSolverInvitation, solverInvitation } from "../lib/solver-handoff";

test("a portable invitation keeps the request in the URL fragment and points to the correct vault", () => {
  const request = { fixture: "VDA / VDB" } as unknown as ExternalRfq;
  const url = new URL(solverInvitation("https://solver.example", "B", request));
  expect(url.pathname + url.search).toBe("/workspace?role=solver&vault=B");
  expect(readSolverInvitation(url.hash)).toEqual({ request });
  expect(readSolverInvitation("#external-solvers")).toBeUndefined();
  const room = "7b".repeat(24);
  const invite = new URL(solverInvitation("https://solver.example", "A", request, room));
  expect(invite.hash).toBe("#invite=" + room);
  expect(readSolverInvitation(invite.hash)).toEqual({ room });
});

test("foreign data, oversized requests and broken invite IDs are refused", () => {
  for (const hash of ["#invite=../../../x", "#rfq=", "#rfq=0", "#rfq=not+url/safe", "#rfq=" + "A".repeat(50000)]) {
    expect(() => readSolverInvitation(hash)).toThrow();
  }
});

test("contract-wallet proofs can travel by file when they exceed the link budget", async () => {
  const proof = "0x" + "7e".repeat(32 * 1024);
  const request = { signature: proof } as unknown as ExternalRfq;
  expect(solverInvitation("https://solver.example", "A", request)).toBe("");
  const packet = { request, quote: { signature: proof }, award: { awardSignature: proof, signature: proof } };
  expect(await readHandoffFile(new File([JSON.stringify(packet)], "private.json"))).toEqual(packet);
  await expect(readHandoffFile(new File(["x".repeat(321 * 1024)], "large.json"))).rejects.toThrow("320 KiB");
});
