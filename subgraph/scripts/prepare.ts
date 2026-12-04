import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadConfig, manifestHash, sha256 } from "./config";

type EventInput = { name: string; type: string; indexed: boolean };
type Event = { name: string; type: "event"; anonymous: boolean; inputs: EventInput[] };
type Artifact = {
  metadata?: { compiler?: { version?: string } };
  deployedBytecode?: { object?: string };
  abi?: Event[];
};
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export function renderArtifacts(
  config: ReturnType<typeof loadConfig>,
  artifacts: { WorkspaceRebalancer: Artifact; PairClearinghouse: Artifact },
) {
  const files = new Map<string, string>();
  const context = {
    chainId: { type: "BigInt", data: String(config.chainId) },
    manifestHash: { type: "Bytes", data: manifestHash(config) },
    sourceRevision: { type: "String", data: config.sourceRevision },
    clearinghouse: { type: "Bytes", data: config.clearinghouse.address },
    runner: { type: "Bytes", data: config.runner.address },
    vaultA: { type: "Bytes", data: config.vaultA },
    vaultB: { type: "Bytes", data: config.vaultB },
    startBlock: { type: "BigInt", data: String(config.clearinghouse.startBlock) },
  };
  const sources = [
    { name: "WorkspaceRebalancer", role: "runner", eventNames: ["Rebalanced"], entities: ["Pair", "WorkspaceRebalance"] },
    { name: "PairClearinghouse", role: "clearinghouse", eventNames: ["BatchSettled", "SingleSettled", "VaultSettled"],
      entities: ["Pair", "Settlement", "SettlementLeg"] },
  ] as const;
  const dataSources = sources.map(({ name, role, eventNames, entities }) => {
    const artifact = artifacts[name];
    const source = config[role];
    assert.equal(artifact.metadata?.compiler?.version, config.compilerVersion, `${name} compiler differs from deployment evidence`);
    assert(artifact.deployedBytecode?.object && sha256(artifact.deployedBytecode.object) === source.artifactRuntimeDigest,
      `${name} runtime bytecode differs from deployment evidence`);
    assert(Array.isArray(artifact.abi), `Missing ${name} ABI`);

    const events = eventNames.map(eventName => {
      const matches = artifact.abi!.filter(event => event.type === "event" && event.name === eventName);
      assert.equal(matches.length, 1, `Expected one ${name}.${eventName} event`);
      const { type, anonymous, inputs } = matches[0];
      assert(anonymous === false && Array.isArray(inputs) && inputs.every(input => typeof input.indexed === "boolean"),
        `Invalid ${eventName} ABI flags`);
      return { name: eventName, type, anonymous, inputs: inputs.map(({ name, type, indexed }) => ({ name, type, indexed })) };
    });
    assert.equal(sha256(JSON.stringify(events)), source.eventAbiDigest, `${name} event ABI differs from deployment evidence`);
    files.set(`abis/${name}.json`, json(events));

    return {
      kind: "ethereum/contract",
      name,
      network: config.network,
      source: { address: source.address, abi: name, startBlock: source.startBlock },
      context,
      mapping: {
        kind: "ethereum/events",
        apiVersion: "0.0.9",
        language: "wasm/assemblyscript",
        entities,
        abis: [{ name, file: `./abis/${name}.json` }],
        eventHandlers: events.map(({ name, inputs }) => ({
          event: name + "(" + inputs.map(input => (input.indexed ? "indexed " : "") + input.type).join(",") + ")",
          handler: `handle${name}`,
        })),
        file: `./src/${role}.ts`,
      },
    };
  });
  files.set("subgraph.yaml", json({ specVersion: "1.3.0", schema: { file: "./schema.graphql" }, dataSources }));
  return files;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  if (check) args.shift();
  assert(args.length <= 1, "Usage: bun run prepare:manifest [--check] [artifact directory]");
  const root = resolve(import.meta.dir, "..");
  const artifactDir = args[0] ? resolve(args[0]) : resolve(root, "../out");
  const readArtifact = async (name: string) =>
    JSON.parse(await readFile(join(artifactDir, `${name}.sol`, `${name}.json`), "utf8")) as Artifact;
  const [WorkspaceRebalancer, PairClearinghouse] = await Promise.all([
    readArtifact("WorkspaceRebalancer"), readArtifact("PairClearinghouse"),
  ]);
  const files = renderArtifacts(loadConfig(), { WorkspaceRebalancer, PairClearinghouse });
  for (const [relative, content] of files) {
    const path = join(root, relative);
    if (check) {
      assert.equal(await readFile(path, "utf8").catch(() => undefined), content, `Generated ${relative} is missing or stale`);
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
  }
}
