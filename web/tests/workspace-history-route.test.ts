import { expect, spyOn, test } from "bun:test";
import type { RunsPage } from "../lib/workspace-history";
import { GET } from "../app/api/workspace-runs/route";
import fixture from "./fixtures/workspace-run.json";

const caller = "0xdadada4e8038641212262fd94e816d4a57cdc751";
const request = (q: string) => GET(new Request("http://localhost/api/workspace-runs?"+q));
test("bad caller, cursor or scope overrides are 400 with no-store", async () => {
  for (const q of ["", "caller=invalid", `caller=${caller}&cursor=00`, `caller=${caller}&chain=1`, `caller=${caller}&runner=${caller}`, `caller=${caller}&caller=${caller}`]) {
    const res = await request(q);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
});
test("fork configuration cannot return public history", async () => {
  const previous = process.env.VENNOR_WEB_DEPLOYMENT;
  try {
    process.env.VENNOR_WEB_DEPLOYMENT = "../deployments/1301/flow-workspace.json";
    const res = await request(`caller=${caller}`);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(await res.json())).not.toContain("http");
  } finally {
    if (previous===undefined) delete process.env.VENNOR_WEB_DEPLOYMENT; else process.env.VENNOR_WEB_DEPLOYMENT = previous;
  }
});

test("healthy Graph and explorer fallback serve the same receipt and cursor contract", async () => {
  const configKeys = ["VENNOR_WEB_DEPLOYMENT", "VENNOR_READ_RPC_URL", "VENNOR_SUBGRAPH_URL",
    "VENNOR_SUBGRAPH_DEPLOYMENT", "VENNOR_SUBGRAPH_AUTHORIZATION"];
  const previous = configKeys.map(key => process.env[key]);
  for (const key of configKeys) delete process.env[key];
  const endpoint = "https://graph.example/gn";
  const deployment = "QmZk1ATpSq29EuveX2of8Ddoz6zxPchioenNBKJYDW2X9m";
  const clearinghouse = "0xa020ca9bd75b00db22334dec47ec1e433c45e311";
  const { receipt, block } = fixture;
  const number = BigInt(block.number), timestamp = BigInt(block.timestamp);
  const row = {
    id: receipt.transactionHash + "1b000000", transactionHash: receipt.transactionHash, caller, runner: receipt.to,
    batchId: fixture.positive.result[0].topics[2], blockNumber: String(number), blockHash: block.hash,
    timestamp: String(timestamp), logIndex: "27", position: String((number << 32n) + 27n),
  };
  const rpcResults: Record<string, unknown> = {
    eth_chainId: "0x515", eth_blockNumber: block.number, eth_getBlockByNumber: block, eth_getTransactionReceipt: receipt,
  };
  let graphStatus = 200, indexedDeployment = deployment;
  const hits: string[] = [];
  type RpcRequest = { id: number; method: string };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === endpoint) {
      hits.push("subgraph");
      return Response.json({ data: {
        workspaceRebalances: [row],
        pair: { id: clearinghouse, clearinghouse, runner: receipt.to, chainId: "1301",
          manifestHash: "0xdfbc1b7652a012beac448ea9c2236abd11036fd257243f786a500d831ae83dc3" },
        _meta: { deployment: indexedDeployment, hasIndexingErrors: false,
          block: { number: Number(number), hash: block.hash, timestamp: Number(timestamp) } },
      } }, { status: graphStatus });
    }
    if (url.hostname === "unichain-sepolia.blockscout.com") {
      hits.push("blockscout");
      return Response.json(fixture.positive);
    }
    const body = JSON.parse(String(init?.body)) as RpcRequest | RpcRequest[];
    const respond = ({ id, method }: RpcRequest) => ({ jsonrpc: "2.0", id, result: rpcResults[method] });
    return Response.json(Array.isArray(body) ? body.map(respond) : respond(body));
  }) as typeof fetch);
  async function page() {
    const res = await request(`caller=${caller}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return await res.json() as RunsPage;
  }
  try {
    const explorer = await page();
    expect(explorer.index.source).toBe("blockscout");
    expect(String(explorer.rows[0]?.transactionHash)).toBe(receipt.transactionHash);
    process.env.VENNOR_SUBGRAPH_URL = endpoint;
    process.env.VENNOR_SUBGRAPH_DEPLOYMENT = deployment;
    const graph = await page();
    expect(graph.rows).toEqual(explorer.rows);
    expect(graph.nextCursor).toBe(explorer.nextCursor);
    expect(graph.index).toMatchObject({ source: "subgraph", deployment, indexedBlock: String(number) });
    graphStatus = 503;
    expect(await page()).toEqual(explorer);
    graphStatus = 200;
    indexedDeployment = "unexpected";
    expect(await page()).toEqual(explorer);
    expect(hits).toEqual(["blockscout", "subgraph", "subgraph", "blockscout", "subgraph", "blockscout"]);
  } finally {
    fetchMock.mockRestore();
    configKeys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}, 15_000);
