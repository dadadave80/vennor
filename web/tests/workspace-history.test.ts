import { expect, test } from "bun:test";
import { pad, toHex, type Address } from "viem";
import fixture from "./fixtures/workspace-run.json";
import { explorerRuns, parseHistoryCursor } from "../lib/workspace-history";

const runner = "0xb3A4cd20f9457D7dB4309Ef1Fc1fff94C9E9ccB3";
const caller = "0xdadada4e8038641212262fd94e816d4a57cdc751";
const other = "0x1111111111111111111111111111111111111111";
const start = 69_472_419n;
const block = 69_473_992n;
const sig = "0xf6edeb568570824f191e588a88e12b9f8fc214de45807edbe3b343aa9692d9a6";
const hash = (n: bigint) => toHex(n, { size: 32 });
const tx = "0xf9d315bcca73909c39f70fbd594f82af7f1df60b79d8084a9bc460d76600db88";
const batch = "0x415b5241a0ac42ecf49a6e80a220445ac4024981b22d248a14f742e3966f266b";
const row = { address: runner, topics: [sig, pad(caller), batch, null], data: hash(1n), blockNumber: toHex(block), logIndex: "0x1b", transactionHash: tx, timeStamp: "0x6b11c414" };
const list = Array.from({length: 28}, (_, i) => ({...row, logIndex: toHex(i)}));
const chain = {
  getChainId: async () => 1301,
  getBlockNumber: async () => block,
  getBlock: async () => ({number: block, hash: hash(block), timestamp: BigInt(row.timeStamp)}),
  getTransactionReceipt: async () => ({ status: "success", transactionHash: tx, blockNumber: block, blockHash: hash(block), logs: list.map(l => ({address: runner, data: l.data, logIndex: Number(l.logIndex), topics: l.topics.slice(0, 3)})) }),
};
function read(body: unknown, cursor?: bigint, overrides = {}, who: Address = caller) {
  return explorerRuns(who, cursor, runner, {...chain, ...overrides} as never, async (url: string | URL | Request) => {
    const query = new URL(String(url)).searchParams;
    expect(query.get("address")).toEqual(runner);
    expect(query.get("topic1")).toEqual(pad(who));
    expect(query.get("topic0_1_opr")).toEqual("and");
    return Response.json(body);
  });
}
const ok = (result: unknown[]) => ({status: "1", message: "OK", result});
const empty = {status: "0", message: "No logs found", result: []};

test("real event shape, canonical hash, little-endian Graph ID and precise position", async () => {
  const captured = fixture.positive.result[0];
  const page = await read(ok([captured, captured]), undefined, {
    getBlock: async () => ({number: block, hash: fixture.block.hash, timestamp: BigInt(fixture.block.timestamp)}),
    getTransactionReceipt: async () => ({...fixture.receipt, status: "success", blockNumber: block, logs: fixture.receipt.logs.map(l => ({...l, logIndex: Number(l.logIndex)}))}),
  });
  expect(page.rows).toHaveLength(1);
  expect(page.rows[0]).toMatchObject({id: tx + "1b000000", batchId: batch, transactionHash: tx, blockHash: fixture.block.hash, position: String((block << 32n) + 27n)});
  expect(page.nextCursor).toBeNull();
  expect(page.index).toMatchObject({source: "blockscout", indexedBlock: null, coveredFrom: String(start), coveredThrough: String(block)});
});
test("descending same-block pagination uses the last position as exclusive cursor", async () => {
  const first = await read(ok(list));
  expect(first.rows.map(r => +r.logIndex)).toEqual(Array.from({length: 25}, (_,i) => 27-i));
  expect(first.nextCursor).toBe(first.rows.at(-1)!.position);
  const next = await read(ok(list), BigInt(first.nextCursor!));
  expect(next.rows.map(r => +r.logIndex)).toEqual([2,1,0]);
  expect(next.nextCursor).toBeNull();
});
test("concurrent accounts, known empty versus provider failure", async () => {
  const [a,b] = await Promise.all([read(ok([row])), read(empty, undefined, {}, other)]);
  expect(a.rows[0].caller.toLowerCase()).toBe(caller);
  expect(b.rows).toEqual([]);
  for (const bad of [{...empty, message:"rate limited"}, {...empty, status:"1"}, {status:"0", message:"No logs found", result:""}]) await expect(read(bad)).rejects.toThrow();
});
test("an explorer filter, receipt, or header mismatch fails closed", async () => {
  for (const bad of [{address: other}, {topics:[sig,pad(other),batch,null]}, {topics:[hash(0n),pad(caller),batch,null]}, {topics:[sig,pad(caller),batch,hash(0n)]}, {data:hash(2n)}, {transactionHash:"0x1"}, {blockNumber:toHex(block+1n)}, {logIndex:"0x80000000"}, {timeStamp:"0xff"}]) await expect(read(ok([{...row,...bad}]))).rejects.toThrow();
  await expect(read(ok([row]), undefined, {getBlock: async () => ({number:block, hash:hash(3n), timestamp:BigInt(row.timeStamp)})})).rejects.toThrow();
  await expect(read(ok([row]), undefined, {getTransactionReceipt: async () => ({...await chain.getTransactionReceipt(), logs: []})})).rejects.toThrow();
  await expect(read(empty, undefined, {getChainId: async () => 1})).rejects.toThrow();
});
test("cursor is canonical bounded decimal, including zero", () => {
  expect(parseHistoryCursor(null)).toBeUndefined();
  expect(parseHistoryCursor("0")).toBe(0n);
  expect(parseHistoryCursor("299002234999100001")).toBe(299002234999100001n);
  for (const v of ["01", "-5", "0x12", "", "1e3", "9".repeat(40)]) expect(() => parseHistoryCursor(v)).toThrow();
});

test("silent truncation and oversized bodies split the range newest first", async () => {
  const mid = (start + block) / 2n;
  for (const capped of [Response.json(ok(Array(1000).fill(row))), new Response("x".repeat(512 * 1024 + 1))]) {
    const ranges: [string | null, string | null][] = [];
    const page = await explorerRuns(caller, undefined, runner, chain as never, async url => {
      ranges.push([url.searchParams.get("fromBlock"), url.searchParams.get("toBlock")]);
      return ranges.length === 1 ? capped : Response.json(ok(list));
    });
    expect(ranges).toEqual([[String(start),String(block)],[String(mid+1n),String(block)]]);
    expect(page.rows).toHaveLength(25);
    expect(page.index.coveredFrom).toBe(String(mid+1n));
    expect(page.nextCursor).toBe(page.rows.at(-1)!.position);
  }
});
test("an incomplete dense block cannot silently end a page or skip older runs", async () => {
  const rpc = {...chain, getBlockNumber: async () => start};
  await expect(explorerRuns(caller, undefined, runner, rpc as never, async () => Response.json(ok(Array(1000).fill(row))))).rejects.toThrow();
});
test("HTTP throttling cannot masquerade as an empty result", async () => {
  await expect(explorerRuns(caller, undefined, runner, chain as never, async () => new Response(null, {status:429}))).rejects.toThrow();
});
