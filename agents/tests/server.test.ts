import { expect, test } from "bun:test";
import type { VerifiedDeployment } from "@vennor/sdk";
import { receiptHandler } from "../src/server";
import { managerFixture } from "./fixtures";

test("HTTP serves bounded read-only pages and distinguishes a stale index from current custody", async () => {
  const { snapshot: s } = managerFixture();
  const deployment = {
    chainId: 31337,
    vaults: [{ vault: s.vault }],
    blockHash: s.market.block.hash,
  } as unknown as VerifiedDeployment;
  const seen: unknown[] = [];
  const index = {
    cursor: () => null,
    receipts: (page: unknown) => {
      seen.push(page);
      return [];
    },
    receipt: () => null,
    vault: () => null,
    requests: () => [],
    request: () => null,
  };
  const request = receiptHandler(
    deployment,
    "a".repeat(40),
    index,
    undefined,
    () => "stale",
    async (h) => h === s.market.block.hash ? "pending" : null,
  );
  const call = (path: string, method = "GET") => request(new Request("http://127.0.0.1" + path, { method }));
  expect((await request(new Request("http://unrelated.example/v1/requests"))).status).toBe(403);
  const response = await call("/v1/receipts?limit=3&offset=2");
  expect(await response.json()).toEqual({ data: [], cursor: null, syncState: "stale" });
  expect(seen).toEqual([{ limit: 3, offset: 2 }]);
  for (
    const path of [
      "/v1/receipts?limit=0",
      "/v1/requests?limit=101",
      "/v1/receipts?offset=-1",
      "/v1/receipts?limit=2&limit=3",
      "/v1/deployment?rpc=x",
    ]
  ) expect((await call(path)).status).toBe(400);
  expect((await call("/v1/vaults/" + s.vault)).status).toBe(200);
  expect((await call("/v1/receipts/" + s.market.block.hash)).status).toBe(202);
  expect((await call("/v1/execute")).status).toBe(404);
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const rejected = await call("/v1/requests", method);
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("allow")).toBe("GET");
  }
  expect((await (await call("/v1/requests")).json()).data.operator).toBeNull();
});
