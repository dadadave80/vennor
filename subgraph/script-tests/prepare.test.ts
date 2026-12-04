import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { loadConfig, manifestHash } from "../scripts/config";
import { renderArtifacts } from "../scripts/prepare";

const directory = process.env.VENNOR_SOLAR_ARTIFACTS ?? resolve(import.meta.dir, "../../out");
const artifact = (name: string) => Bun.file(resolve(directory, `${name}.sol/${name}.json`)).json();
const [WorkspaceRebalancer, PairClearinghouse] = await Promise.all([artifact("WorkspaceRebalancer"), artifact("PairClearinghouse")]);
const artifacts = { WorkspaceRebalancer, PairClearinghouse };
const config = loadConfig();

test("renders just the two verified static sources and their complete event ABIs", () => {
  const rendered = renderArtifacts(config, artifacts);
  expect(rendered).toEqual(renderArtifacts(config, artifacts));
  expect([...rendered.keys()]).toEqual(["abis/WorkspaceRebalancer.json", "abis/PairClearinghouse.json", "subgraph.yaml"]);
  const manifest = JSON.parse(rendered.get("subgraph.yaml")!);
  expect(manifest.specVersion).toBe("1.3.0");
  expect(manifest.templates).toBeUndefined();
  expect(manifest.dataSources.map(source => [source.name, source.network, source.source.address, source.source.startBlock])).toEqual([
    ["WorkspaceRebalancer", config.network, config.runner.address, config.runner.startBlock],
    ["PairClearinghouse", config.network, config.clearinghouse.address, config.clearinghouse.startBlock],
  ]);
  for (const source of manifest.dataSources) {
    expect(source.mapping.apiVersion).toBe("0.0.9");
    expect(source.mapping.blockHandlers).toBeUndefined();
    expect(source.mapping.callHandlers).toBeUndefined();
    expect(source.context.manifestHash).toEqual({ type: "Bytes", data: manifestHash(config) });
    expect(source.context.startBlock.data).toEqual(String(config.clearinghouse.startBlock));
  }
  expect(manifest.dataSources.flatMap(source => source.mapping.eventHandlers.map(handler => handler.handler))).toEqual([
    "handleRebalanced", "handleBatchSettled", "handleSingleSettled", "handleVaultSettled",
  ]);
});

test("refuses compiler output and event ABI drift", () => {
  const modified = structuredClone(artifacts);
  modified.WorkspaceRebalancer.abi.find(event => event.name === "Rebalanced").inputs[0].indexed = false;
  expect(() => renderArtifacts(config, modified)).toThrow("event ABI differs from deployment evidence");

  const wrongBytecode = structuredClone(artifacts);
  wrongBytecode.PairClearinghouse.deployedBytecode.object = "0x00";
  expect(() => renderArtifacts(config, wrongBytecode)).toThrow("runtime bytecode differs from deployment evidence");
});
