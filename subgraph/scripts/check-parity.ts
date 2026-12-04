import assert from "node:assert/strict";
import configJson from "../config/1301.json";
import { block, receipt } from "../fixtures/demo-run.json";
import clearinghouseAbi from "../probe/abis/PairClearinghouse.json";
import runnerAbi from "../probe/abis/WorkspaceRebalancer.json";
import { loadConfig, manifestHash } from "./config";

const config = loadConfig(configJson);
const events = [
  { address: config.clearinghouse.address.toLowerCase(), index: 23n, abi: clearinghouseAbi.find(event => event.name === "VaultSettled")!,
    topic: "0x682dbe37b94d28508666ba8fa1b6f78e40c1240b5d238de283503643e04f57d2" },
  { address: config.clearinghouse.address.toLowerCase(), index: 25n, abi: clearinghouseAbi.find(event => event.name === "VaultSettled")!,
    topic: "0x682dbe37b94d28508666ba8fa1b6f78e40c1240b5d238de283503643e04f57d2" },
  { address: config.clearinghouse.address.toLowerCase(), index: 26n, abi: clearinghouseAbi.find(event => event.name === "BatchSettled")!,
    topic: "0x9be7c1e038176c47b3cb9f66bedfe086c5113fb9b4c75c862c987cf71494a28a" },
  { address: config.runner.address.toLowerCase(), index: 27n, abi: runnerAbi[0]!,
    topic: "0xf6edeb568570824f191e588a88e12b9f8fc214de45807edbe3b343aa9692d9a6" },
];

function decodeWord(word: string, type: string): string | boolean {
  assert.match(word, /^[a-f\d]{64}$/i);
  if (type === "bytes32") return "0x" + word.toLowerCase();
  if (type === "address") {
    assert.match(word, /^0{24}/);
    return "0x" + word.slice(24).toLowerCase();
  }
  const value = BigInt("0x" + word);
  if (type === "bool") {
    assert(value === 0n || value === 1n);
    return value === 1n;
  }
  assert(type === "uint256" || type === "uint128", "Unexpected ABI type");
  if (type === "uint128") assert(value < 2n ** 128n);
  return value.toString();
}

type ReceiptLog = Omit<(typeof receipt.logs)[number], "blockTimestamp">;
type ReceiptRecord = Omit<typeof receipt, "logs"> & { logs: ReceiptLog[] };

export function expectedRows(current: ReceiptRecord, header: typeof block) {
  assert.equal(current.status, "0x1");
  assert.equal(current.transactionHash, receipt.transactionHash);
  assert.equal(current.from, receipt.from);
  assert.equal(current.to, config.runner.address.toLowerCase());
  assert.equal(current.blockHash, block.hash);
  assert.equal(current.blockHash, header.hash);
  assert.equal(current.blockNumber, header.number);
  assert.equal(header.timestamp, block.timestamp);
  const candidates = current.logs.filter(log => events.some(event =>
    log.address === event.address && log.topics[0] === event.topic));
  assert.deepEqual(candidates.map(log => BigInt(log.logIndex)), events.map(event => event.index));
  const [legA, legB, headerRow, run] = candidates.map((log, i) => {
    const { abi } = events[i]!;
    assert.equal(log.removed, false);
    assert.equal(log.blockHash, current.blockHash);
    assert.equal(log.blockNumber, current.blockNumber);
    assert.equal(log.transactionHash, current.transactionHash);
    assert.equal(log.logIndex, "0x" + events[i]!.index.toString(16));
    const words = log.data.slice(2).match(/.{64}/g) ?? [];
    const indexed = abi.inputs.filter(input => input.indexed).length;
    assert.equal(log.data.length, 2 + words.length * 64);
    assert.equal(words.length, abi.inputs.length - indexed);
    assert.equal(log.topics.length, indexed + 1);
    const topics = log.topics.slice(1).map(topic => topic.slice(2));
    const args = Object.fromEntries(abi.inputs.map(input =>
      [input.name, decodeWord((input.indexed ? topics : words).shift()!, input.type)]));
    const index = BigInt(log.logIndex);
    const id = Buffer.alloc(4);
    id.writeUInt32LE(Number(index));
    return {
      ...args,
      id: current.transactionHash + id.toString("hex"),
      transactionHash: current.transactionHash,
      transactionFrom: current.from,
      transactionTo: current.to,
      blockNumber: BigInt(current.blockNumber).toString(),
      blockHash: header.hash,
      timestamp: BigInt(header.timestamp).toString(),
      logIndex: index.toString(),
      position: ((BigInt(current.blockNumber) << 32n) + index).toString(),
    };
  });
  assert(headerRow && run && legA && legB);
  assert.equal(headerRow.solver, config.runner.address.toLowerCase());
  assert.equal(run.caller, current.from);
  assert.equal(run.batchId, headerRow.batchId);
  assert.deepEqual([legA.vault, legB.vault].sort(), [config.vaultA, config.vaultB].map(vault => vault.toLowerCase()).sort());
  assert.equal(legA.batchId, run.batchId);
  assert.equal(legB.batchId, run.batchId);
  const clearinghouse = config.clearinghouse.address.toLowerCase();
  const id = clearinghouse + String(run.batchId).slice(2);
  const legs = [legA, legB].map(({ batchId, ...leg }) => ({ ...leg, settlement: { id } }));
  return {
    pair: { id: clearinghouse, clearinghouse, chainId: String(config.chainId), manifestHash: manifestHash(config),
      runner: config.runner.address.toLowerCase(), vaultA: config.vaultA.toLowerCase(), vaultB: config.vaultB.toLowerCase() },
    workspaceRebalances: [{ ...run, pair: { id: clearinghouse }, settlement: { id }, runner: config.runner.address.toLowerCase() }],
    settlements: [{ ...headerRow, id, mode: "PAIRED", pair: { id: clearinghouse } }],
    settlementLegs: legs,
  };
}

const legFields = `vault nonce sold matchedSell matchedBuy residualSell residualBuy
  explicitFeeQuote chargedCostQuote before0 before1 after0 after1 liquidity`;
const eventFields = "id transactionHash transactionFrom transactionTo blockNumber blockHash timestamp logIndex position";
export const parityQuery = `query DemoParity($hash: Bytes!, $pair: ID!) {
  _meta { deployment hasIndexingErrors block { number } }
  pair(id: $pair) { id clearinghouse chainId manifestHash runner vaultA vaultB }
  workspaceRebalances(first: 2, where: {transactionHash: $hash}) {
    ${eventFields} runner caller batchId vaultASoldToken0 pair { id } settlement { id }
  }
  settlements(first: 2, where: {transactionHash: $hash}) {
    ${eventFields} mode solver batchId priceWad matched0 matched1 crossingEnabled pair { id }
  }
  settlementLegs(first: 3, where: {transactionHash: $hash}, orderBy: position, orderDirection: asc) {
    ${eventFields} ${legFields} settlement { id }
  }
}`;

type ParityResponse = {
  errors?: unknown[];
  data?: { _meta?: { deployment: string; hasIndexingErrors: boolean; block: { number: number } } } &
    Partial<ReturnType<typeof expectedRows>>;
};

export function checkParity(expected: ReturnType<typeof expectedRows>, response: ParityResponse, deployment: string) {
  assert(!response.errors?.length, "GraphQL rejected the parity query");
  const { _meta: meta, ...rows } = response.data ?? {};
  assert(meta && meta.deployment === deployment && meta.hasIndexingErrors === false, "Wrong or unhealthy Goldsky deployment");
  assert(Number.isInteger(meta.block.number) && BigInt(meta.block.number) >= BigInt(block.number),
    "The Goldsky deployment has not reached the receipt block");
  assert.deepEqual(rows, expected, "Goldsky rows differ from the canonical receipt");
  return { deployment, indexedBlock: meta.block.number, manifestHash: expected.pair.manifestHash, receipt: receipt.transactionHash };
}

async function post(url: string, body: unknown, authorization?: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization && { authorization }) },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  assert(response.ok, "Parity endpoint HTTP " + response.status);
  return response.json();
}

if (import.meta.main) {
  const [endpoint, deployment] = process.argv.slice(2);
  assert(endpoint && deployment, "Usage: bun run check:parity <Goldsky endpoint> <deployment CID>");
  const url = process.env.VENNOR_READ_RPC_URL ?? "https://sepolia.unichain.org";
  async function rpc(method: string, params: (string | boolean)[]) {
    const answer = await post(url, { jsonrpc: "2.0", id: 1, method, params });
    assert(!answer.error && answer.result, method + " did not return a result");
    return answer.result;
  }
  const [chain, current, header, graph] = await Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_getTransactionReceipt", [receipt.transactionHash]),
    rpc("eth_getBlockByNumber", [block.number, false]),
    post(endpoint, { query: parityQuery, variables: { hash: receipt.transactionHash, pair: config.clearinghouse.address.toLowerCase() } },
      process.env.VENNOR_SUBGRAPH_AUTHORIZATION),
  ]);
  assert.equal(BigInt(chain), BigInt(config.chainId));
  console.log(checkParity(expectedRows(current, header), graph, deployment));
}
