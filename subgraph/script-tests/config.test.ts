import { expect, test } from "bun:test";
import { loadConfig, manifestHash } from "../scripts/config";
import config from "../config/1301.json";

test("the verified pair has two independent creation anchors and a deterministic identity", () => {
  const validated = loadConfig(config);
  expect(validated.runner.startBlock).toBe(69472419);
  expect(validated.clearinghouse.startBlock).toBe(69472428);
  expect(validated.runner.creationBlockHash).not.toBe(validated.clearinghouse.creationBlockHash);
  expect(validated.runner.runtimeHash).not.toBe(validated.clearinghouse.runtimeHash);
  const reordered = Object.fromEntries(Object.entries(config).reverse());
  expect(manifestHash(loadConfig(reordered))).toBe(manifestHash(validated));
});

test("rejects incomplete evidence, a different network, and contracts outside the demo receipt", () => {
  const wrongVault = { ...config, vaultA: config.vaultB, vaultB: config.vaultA };
  const oldTradingPair = { ...config, clearinghouse: { ...config.clearinghouse,
    address: "0xdc5b2ee33d278ce5e6fe796601ce818702f83c66" } };
  expect(() => loadConfig({ ...config, chainId: 130 })).toThrow("Invalid demo network");
  expect(() => loadConfig(wrongVault)).toThrow("Invalid ordered demo vaults");
  expect(() => loadConfig(oldTradingPair)).toThrow("Invalid clearinghouse address");
  expect(() => loadConfig({ ...config, runner: { ...config.runner, startBlock: 69472420 } })).toThrow("Invalid runner start block");
  expect(() => loadConfig({ ...config, runner: { ...config.runner, creationTransactionHash: undefined } }))
    .toThrow("Invalid runner creationTransactionHash");
  expect(() => loadConfig({ ...config, runner: { ...config.runner, creationStatus: "reverted" } }))
    .toThrow("Unsuccessful runner creation receipt");
});
