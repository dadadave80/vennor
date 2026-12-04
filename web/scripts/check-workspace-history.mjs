// Read-only acceptance probe. Run with node web/scripts/check-workspace-history.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pad, toEventSelector } from "viem";

const fixture = JSON.parse(await readFile(new URL("../tests/fixtures/workspace-run.json", import.meta.url), "utf8"));
const { receipt, block } = fixture;
const runnerFilter = {
  address: receipt.to,
  topic0: toEventSelector("Rebalanced(address,bytes32,bool)"),
  topic0_1_opr: "and",
  fromBlock: "69472419",
  toBlock: "69473992",
};
const transferFilter = {
  topic0: toEventSelector("Transfer(address,address,uint256)"),
  fromBlock: "69473992",
  toBlock: "69473992",
};

async function json(url, options) {
  const res = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(25000) });
  if (res.status === 429) {
    const milliseconds = Number(res.headers.get("x-ratelimit-reset"));
    const retry = milliseconds > 0 ? new Date(Date.now() + milliseconds).toISOString() : "the next quota window";
    throw Error(`Read quota exhausted at ${new URL(url).hostname}. Retry after ${retry}.`);
  }
  assert.equal(res.status, 200, `HTTP ${res.status} from ${new URL(url).hostname}`);
  return res.json();
}

function logs(filter) {
  const url = new URL("https://unichain-sepolia.blockscout.com/api");
  url.search = new URLSearchParams({ module: "logs", action: "getLogs", ...filter }).toString();
  return json(url);
}

async function rpc(method, params) {
  const { result, error } = await json("https://sepolia.unichain.org", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.ifError(error);
  assert.ok(result, `Missing result from ${method}`);
  return result;
}

const [positive, negative, canonical, head] = await Promise.all([
  logs({ ...runnerFilter, topic1: pad(receipt.from) }),
  logs({ ...runnerFilter, topic1: pad("0x1111111111111111111111111111111111111111") }),
  rpc("eth_getTransactionReceipt", [receipt.transactionHash]),
  rpc("eth_getBlockByNumber", [block.number, false]),
]);
assert.deepEqual(positive, fixture.positive);
assert.deepEqual(negative, fixture.negative);
assert.equal(head.hash, block.hash);
assert.equal(head.timestamp, block.timestamp);
for (const key of ["status", "blockHash", "transactionHash", "from", "to", "blockNumber"])
  assert.equal(canonical[key], receipt[key], `Receipt changed at ${key}`);
for (const [i, log] of receipt.logs.entries()) {
  const actual = canonical.logs[i];
  for (const key of ["address", "logIndex", "data", "topics", "transactionHash", "blockHash", "removed"])
    assert.deepEqual(actual[key], log[key], `Receipt log ${log.logIndex} changed at ${key}`);
}
assert.equal(canonical.logs.length, receipt.logs.length);

// The single-block control contains 12 transfers. This host ignores v1 page/offset.
const single = await logs(transferFilter);
assert.equal(single.status, "1");
assert.equal(single.result.length, 12);
for (const page of ["1", "2"])
  assert.deepEqual(await logs({ ...transferFilter, page, offset: "1" }), single);

// This range ends in the control block but silently truncates before reaching it.
const capped = await logs({ ...transferFilter, fromBlock: "69460000" });
assert.equal(capped.status, "1");
assert.equal(capped.message, "OK");
assert.equal(capped.result.length, 1000);
assert.ok(BigInt(capped.result.at(-1).blockNumber) < BigInt(block.number));
let last = -1n;
for (const row of capped.result) {
  const position = (BigInt(row.blockNumber) << 64n) + BigInt(row.logIndex);
  assert.ok(position > last, "Provider log order changed");
  last = position;
}
console.log(`Verified caller filters and canonical receipt ${receipt.transactionHash} at log 27. Blockscout v1 capped results at 1,000 and ignored page/offset within the control block.`);
