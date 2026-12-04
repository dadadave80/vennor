import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import pinned from "../config/1301.json";
import { block, chainId, receipt } from "../fixtures/demo-run.json";

type Config = typeof pinned;
type Datasource = Config["runner"];
const address = /^0x[0-9a-f]{40}$/;
const hash = /^0x[0-9a-f]{64}$/;
const indexes = [22, 23, 24, 25, 26, 27];

function validateSource(source: Datasource, startBlock: number, emitter: string, role: string) {
  assert(source && address.test(source.address) && source.address === emitter, `Invalid ${role} address`);
  assert.equal(source.startBlock, startBlock, `Invalid ${role} start block`);
  assert.equal(source.creationStatus, "success", `Unsuccessful ${role} creation receipt`);
  for (const key of ["creationTransactionHash", "creationBlockHash", "runtimeHash",
    "normalizedRuntimeHash", "artifactRuntimeDigest", "eventAbiDigest"] as const) {
    assert(hash.test(source[key]), `Invalid ${role} ${key}`);
  }
  return {
    address: source.address, startBlock: source.startBlock,
    creationTransactionHash: source.creationTransactionHash, creationBlockHash: source.creationBlockHash,
    runtimeHash: source.runtimeHash, normalizedRuntimeHash: source.normalizedRuntimeHash,
    creationStatus: source.creationStatus, artifactRuntimeDigest: source.artifactRuntimeDigest, eventAbiDigest: source.eventAbiDigest,
  };
}

export function loadConfig(value: unknown = pinned): Config {
  assert(value && typeof value === "object", "Missing demo datasource configuration");
  const config = value as Config;
  assert(config.chainId === 1301 && chainId === 1301 && config.network === "unichain-sepolia", "Invalid demo network");
  assert.equal(config.kind, "WORKSPACE_DEMO", "Invalid demo pair kind");
  assert.match(config.sourceRevision, /^[0-9a-f]{40}$/, "Invalid source revision");
  assert.equal(config.compilerVersion, "0.8.39+commit.a849fe3d.solar.0.3.1", "Unexpected Solar compiler");
  assert(receipt.status === "0x1" && receipt.blockHash === block.hash && receipt.blockNumber === block.number,
    "Invalid canonical demo receipt");
  assert.deepEqual(receipt.logs.map(log => Number(log.logIndex)), indexes, "Invalid demo receipt log positions");

  const [sessionA, legA, sessionB, legB, batch, rebalanced] = receipt.logs;
  assert(batch.address === legA.address && batch.address === legB.address && rebalanced.address === receipt.to,
    "Invalid demo receipt emitters");
  assert(config.vaultA === sessionA.address && config.vaultB === sessionB.address &&
    address.test(config.vaultA) && address.test(config.vaultB), "Invalid ordered demo vaults");

  const runner = validateSource(config.runner, 69472419, rebalanced.address, "runner");
  const clearinghouse = validateSource(config.clearinghouse, 69472428, batch.address, "clearinghouse");
  assert.equal(new Set([runner.address, clearinghouse.address, config.vaultA, config.vaultB]).size, 4,
    "Demo contract addresses must be distinct");
  return {
    chainId: config.chainId, network: config.network, kind: config.kind, sourceRevision: config.sourceRevision,
    compilerVersion: config.compilerVersion, vaultA: config.vaultA, vaultB: config.vaultB, runner, clearinghouse,
  };
}

export function sha256(value: string): `0x${string}` {
  return `0x${createHash("sha256").update(value).digest("hex")}`;
}

export function manifestHash(config: Config) {
  return sha256(JSON.stringify(loadConfig(config)));
}
