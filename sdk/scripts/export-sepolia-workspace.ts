// Run from the repository root: bun sdk/scripts/export-sepolia-workspace.ts
import { writeFile } from "node:fs/promises";
import { decodeAbiParameters, type Hex, zeroHash } from "viem";
import {
  encodePolicyHash,
  hookMask,
  strategyVaultAbi,
  validateDeploymentManifest,
  validateMandateWire,
  vennorFactoryAbi,
} from "../src";
import record from "../../deployments/1301/flow-pair.json";
import fork from "../../deployments/1301/fork-input.json";

function creationArgs(role: string) {
  const entry = record.contracts.find((c) => c.role === role);
  if (!entry) throw Error("Missing deployment record for " + role);
  return entry.constructorArguments as Hex;
}

const [
  manager,
  currency0,
  currency1,
  factoryOracle,
  ClearinghouseDeployer,
  HookDeployer,
  VaultDeployer,
  buildId,
] = decodeAbiParameters(vennorFactoryAbi[0].inputs, creationArgs("VennorFactory"));
if (manager.toLowerCase() !== fork.manager || manager.toLowerCase() !== record.poolManager.toLowerCase()) {
  throw Error("Deployment and fork evidence identify different PoolManagers.");
}
const readVault = (role: string) => decodeAbiParameters(strategyVaultAbi[0].inputs, creationArgs(role));
const [, key, , , oracle] = readVault("Vault A");
const mandateFields = strategyVaultAbi[0].inputs[5].components;
const vaults = record.snapshot.vaults.map(({ role, address }) => {
  const [, , curator, , , mandate] = readVault(role);
  const policy = validateMandateWire(
    Object.fromEntries(
      mandateFields.map(({ name, type }) => [name, type === "int24" ? mandate[name] : String(mandate[name])]),
    ),
  );
  if (!policy.ok) throw Error("Invalid mandate " + role);
  return { vault: address, curator, policy: policy.value, policyHash: encodePolicyHash(policy.value) };
});
const manifest = {
  chainId: record.chainId,
  environment: "Unichain Sepolia · public testnet",
  sourceRevision: record.sourceRevision,
  blockHash: record.snapshot.blockHash,
  factory: record.factory,
  manager,
  buildId,
  factoryOracle,
  oracle,
  clearinghouse: record.clearinghouse,
  hook: record.hook,
  hookMask,
  poolId: record.poolId,
  fee: key.fee,
  tickSpacing: key.tickSpacing,
  currencies: [currency0, currency1],
  // Both deployment currencies inherit OpenZeppelin ERC20 decimals. verifyDeployment also reads both onchain.
  decimals: [18, 18],
  vaults,
  helpers: { ClearinghouseDeployer, HookDeployer, VaultDeployer },
  runtimeCodeHashes: {
    [manager]: fork.runtimeCodeHashes.manager,
    ...Object.fromEntries(record.contracts.map((c) => [c.address, c.runtimeHash])),
  },
  eip712Domain: [
    "0x0f",
    "VennorClearinghouse",
    "1",
    String(record.chainId),
    record.clearinghouse,
    zeroHash,
    [],
  ],
};
const result = validateDeploymentManifest(manifest);
if (!result.ok) throw Error("Invalid manifest field " + result.errors[0].path);
await writeFile(
  new URL("../../deployments/1301/flow-workspace.json", import.meta.url),
  JSON.stringify(manifest, null, 2) + "\n",
);
