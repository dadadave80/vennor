import { expect, test } from "bun:test";
import { getAddress, type Address, type Hash } from "viem";
import { readSubgraphConfig, subgraphRuns } from "../lib/subgraph";
import fixture from "./fixtures/workspace-run.json";

const runner = getAddress(fixture.receipt.to);
const clearinghouse = getAddress("0xA020CA9bd75b00dB22334deC47ec1E433c45E311");
const caller = fixture.receipt.from as Address;
const deployment = "QmZk1ATpSq29EuveX2of8Ddoz6zxPchioenNBKJYDW2X9m";
const manifestHash = "0xdfbc1b7652a012beac448ea9c2236abd11036fd257243f786a500d831ae83dc3";
const endpoint = "https://api.goldsky.com/subgraphs/demo";
const env = { VENNOR_SUBGRAPH_URL: endpoint, VENNOR_SUBGRAPH_DEPLOYMENT: deployment };
const config = () => readSubgraphConfig(env)!;
const block = BigInt(fixture.block.number);
const timestamp = BigInt(fixture.block.timestamp);
const transactionHash = fixture.receipt.transactionHash as Hash;
const log = fixture.positive.result[0];
const chain = {
  getChainId: async () => 1301,
  getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({
    number: blockNumber ?? block, hash: fixture.block.hash as Hash, timestamp,
  }),
};

function eventAt(index: number) {
  const suffix = Buffer.alloc(4);
  suffix.writeInt32LE(index);
  return {
    id: transactionHash + suffix.toString("hex"), caller, runner: runner.toLowerCase(), batchId: log.topics[2] as Hash,
    transactionHash, blockNumber: String(block), blockHash: fixture.block.hash as Hash, timestamp: String(timestamp),
    logIndex: String(index), position: String((block << 32n) + BigInt(index)),
  };
}

const event = eventAt(27);
const response = (rows: unknown[] = [event]) => ({
  data: {
    workspaceRebalances: rows,
    pair: { id: clearinghouse, chainId: "1301", manifestHash, clearinghouse, runner },
    _meta: { deployment, hasIndexingErrors: false,
      block: { number: Number(block) + 1, hash: fixture.block.hash, timestamp: Number(timestamp) } },
  },
});
const read = (body: unknown, cursor?: bigint, rpc = chain) =>
  subgraphRuns(caller, cursor, { runner, clearinghouse }, rpc as never, config(), async () => Response.json(body));
const differentHash = "0x" + "ab".repeat(32) as Hash;

test("posts one caller/runner-scoped query over a fixed endpoint and marks the indexed watermark", async () => {
  const blocks: bigint[] = [];
  const rpc = { ...chain, getBlock: async (params: { blockNumber: bigint }) => {
    blocks.push(params.blockNumber);
    return chain.getBlock(params);
  } };
  const page = await subgraphRuns(caller, undefined, { runner, clearinghouse }, rpc as never,
    { ...config(), authorization: "Bearer test-token" }, async (url: URL, init: RequestInit) => {
      expect(url.href).toBe(endpoint);
      expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" } });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const { query, variables } = JSON.parse(String(init.body));
      expect(query).toContain("workspaceRebalances(first: 26, orderBy: position, orderDirection: desc, where: $where)");
      expect(query).toContain("batchId");
      expect(query).not.toMatch(/settlement\s*\{/);
      expect(variables).toEqual({ where: { caller, runner: runner.toLowerCase() }, pair: clearinghouse.toLowerCase() });
      return Response.json(response());
    });
  const { runner: _runner, ...expectedRow } = event;
  expect(page.rows).toEqual([{ ...expectedRow, caller: getAddress(caller) }]);
  expect(page.nextCursor).toBeNull();
  expect(page.index).toEqual({ source: "subgraph", state: "ready", deployment, indexedBlock: String(block + 1n),
    coveredFrom: "69472419", coveredThrough: String(block + 1n) });
  expect(blocks.sort()).toEqual([block, block + 1n]);
});

test("uses the last position as an exclusive cursor without dropping rows in the same block", async () => {
  const rows = Array.from({ length: 26 }, (_, i) => eventAt(27 - i));
  const page = await read(response(rows));
  expect(page.rows.map(row => Number(row.logIndex))).toEqual(Array.from({ length: 25 }, (_, i) => 27 - i));
  expect(page.nextCursor).toBe(page.rows.at(-1)?.position ?? null);
  const cursor = BigInt(page.nextCursor!);
  const next = await subgraphRuns(caller, cursor, { runner, clearinghouse }, chain as never, config(),
    async (_url: URL, init: RequestInit) => {
      expect(JSON.parse(String(init.body)).variables.where.position_lt).toBe(String(cursor));
      return Response.json(response([eventAt(2), eventAt(1), eventAt(0)]));
    });
  expect(next.rows.map(row => row.logIndex)).toEqual(["2", "1", "0"]);
  expect(next.nextCursor).toBeNull();
  expect(next.index.coveredThrough).toBe(String(block));
  await expect(read(response([eventAt(3)]), cursor)).rejects.toThrow();
  await expect(read(response([eventAt(2), eventAt(3)]))).rejects.toThrow();
  await expect(read(response([eventAt(2), eventAt(2)]))).rejects.toThrow();
  await expect(read(response([...rows, eventAt(1)]))).rejects.toThrow();
});

test("empty pages still require a valid deployment and canonical indexed watermark", async () => {
  expect((await read(response([]))).rows).toEqual([]);
  for (const data of [
    { ...response().data, pair: null },
    { ...response().data, _meta: null },
    { ...response().data, pair: { ...response().data.pair, chainId: "1" } },
    { ...response().data, pair: { ...response().data.pair, manifestHash: differentHash } },
    { ...response().data, pair: { ...response().data.pair, id: runner } },
    { ...response().data, pair: { ...response().data.pair, runner: clearinghouse } },
    { ...response().data, _meta: { ...response().data._meta, deployment: "foreign" } },
    { ...response().data, _meta: { ...response().data._meta, hasIndexingErrors: true } },
    { ...response().data, _meta: { ...response().data._meta, block: { number: Number(block) + 1, hash: differentHash, timestamp: Number(timestamp) } } },
  ]) await expect(read({ data: { ...data, workspaceRebalances: [] } })).rejects.toThrow();
  await expect(read(response([]), undefined, { ...chain, getChainId: async () => 1 })).rejects.toThrow();
});

test("rejects foreign and malformed rows and canonicality mismatches", async () => {
  for (const change of [
    { caller: clearinghouse }, { runner: clearinghouse }, { id: differentHash },
    { transactionHash: "0x" }, { batchId: "0x" }, { blockHash: differentHash },
    { blockNumber: String(block + 1n) }, { timestamp: String(timestamp + 1n) },
    { logIndex: "2147483648" }, { position: "0" },
  ]) await expect(read(response([{ ...event, ...change }]))).rejects.toThrow();
});

test("bounded transport rejects HTTP, GraphQL, JSON and timeout errors", async () => {
  for (const reply of [
    new Response(null, { status: 302 }), new Response(null, { status: 429 }), new Response(null, { status: 503 }),
    new Response("invalid JSON"), new Response("x".repeat(512 * 1024 + 1)),
    Response.json({ ...response(), errors: [{ message: "Query failed" }] }),
    Response.json({ ...response(), errors: "Query failed" }),
  ]) {
    await expect(subgraphRuns(caller, undefined, { runner, clearinghouse }, chain as never,
      config(), async () => reply)).rejects.toThrow();
  }
  await expect(subgraphRuns(caller, undefined, { runner, clearinghouse }, chain as never, config(), async () => {
    throw new DOMException("Timed out", "TimeoutError");
  })).rejects.toThrow();
});

test("server configuration requires deployment identity and a safe fixed URL", () => {
  expect(readSubgraphConfig({})).toBeNull();
  expect(() => readSubgraphConfig({ VENNOR_SUBGRAPH_URL: endpoint })).toThrow();
  for (const VENNOR_SUBGRAPH_URL of ["http://api.goldsky.com", "ftp://example.com", "https://user:pass@example.com",
    "http://127.0.0.1:5000", endpoint + "#secret"]) {
    expect(() => readSubgraphConfig({ ...env, VENNOR_SUBGRAPH_URL, NODE_ENV: "production" })).toThrow();
  }
  expect(readSubgraphConfig({ ...env, VENNOR_SUBGRAPH_URL: "http://127.0.0.1:5000",
    NODE_ENV: "development" })?.url.href).toBe("http://127.0.0.1:5000/");
});
