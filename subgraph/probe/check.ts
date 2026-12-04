import assert from "node:assert/strict";
import { receipt } from "../../web/tests/fixtures/workspace-run.json";

export type Probe = "runner" | "ordering";

const runnerLog = receipt.logs.find(log => log.address === receipt.to && log.topics[0] ===
  "0xf6edeb568570824f191e588a88e12b9f8fc214de45807edbe3b343aa9692d9a6")!;
const clearinghouse = "0xa020ca9bd75b00db22334dec47ec1e433c45e311";
const settlementTopics = new Set([
  "0x9be7c1e038176c47b3cb9f66bedfe086c5113fb9b4c75c862c987cf71494a28a",
  "0x682dbe37b94d28508666ba8fa1b6f78e40c1240b5d238de283503643e04f57d2",
]);

export function expectedTrace(probe: Probe) {
  const logs = probe === "runner" ? [runnerLog] : receipt.logs.filter(log =>
    log === runnerLog || (log.address === clearinghouse && settlementTopics.has(log.topics[0]!)));
  return {
    id: receipt.transactionHash,
    blockNumber: BigInt(receipt.blockNumber).toString(),
    blockHash: receipt.blockHash,
    logIndexes: logs.map(log => BigInt(log.logIndex).toString()),
    caller: "0x" + runnerLog.topics[1]!.slice(-40),
    batchId: runnerLog.topics[2],
    vaultASoldToken0: BigInt(runnerLog.data) !== 0n,
  };
}

type ProbeResponse = {
  errors?: unknown[];
  data?: {
    _meta?: { deployment: string; hasIndexingErrors: boolean; block: { number: number } };
    probeTrace?: unknown;
  };
};

export function checkResponse(probe: Probe, response: ProbeResponse) {
  assert(!response.errors?.length, "The endpoint returned GraphQL errors");
  const { _meta: meta, probeTrace: trace } = response.data ?? {};
  const expected = expectedTrace(probe);
  assert(meta && meta.hasIndexingErrors === false, "The endpoint has unavailable or unhealthy indexing metadata");
  assert(typeof meta.deployment === "string" && meta.deployment.length > 0, "Missing deployment CID");
  assert(Number.isInteger(meta.block.number) && meta.block.number >= Number(expected.blockNumber),
    "The endpoint has not indexed the receipt block");
  assert.deepEqual(trace, expected, "The hosted invocation trace differs from the canonical receipt");
  return { deployment: meta.deployment, indexedBlock: meta.block.number, logIndexes: expected.logIndexes };
}

if (import.meta.main) {
  const [probe, endpoint] = process.argv.slice(2);
  assert((probe === "runner" || probe === "ordering") && endpoint, "Usage: bun run check:probe runner|ordering https://...");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: `query Probe($id: ID!) {
        _meta { deployment hasIndexingErrors block { number } }
        probeTrace(id: $id) { id blockNumber blockHash logIndexes caller batchId vaultASoldToken0 }
      }`,
      variables: { id: receipt.transactionHash },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert(response.ok, "Probe endpoint HTTP " + response.status);
  console.log(checkResponse(probe, await response.json()));
}
