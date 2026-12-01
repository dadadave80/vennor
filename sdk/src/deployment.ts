import {
  type Abi,
  type Address,
  encodeAbiParameters,
  erc20Abi,
  getAbiItem,
  getAddress,
  type Hash,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type PublicClient,
  zeroAddress,
  zeroHash,
} from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, vennorFactoryAbi, vennorHookAbi } from "./abi";
import { encodePolicyHash, type MandateWire, validateMandateWire } from "./policy";
import { isAddress, isHash, isInt24, type ValidationResult } from "./validation";

import { hasVennorPermissions, hookMask } from "./hookPermissions";

const helperNames = ["ClearinghouseDeployer", "HookDeployer", "VaultDeployer"] as const;
const helperAbi = parseAbi(["function factory() view returns (address)"]);

type VaultIdentity = { vault: Address; curator: Address; policyHash: Hash; policy: MandateWire };
export interface DeploymentManifest {
  chainId: number;
  factory: Address;
  buildId: Hash;
  manager: Address;
  /** The vaults' price reference: the pair's own hook on a hook-referenced pair, else the factory's oracle. */
  oracle: Address;
  /** The factory's constructor oracle. It stays deployed on a hook-referenced pair. */
  factoryOracle: Address;
  /** Derived from `oracle`, never read from the manifest file. */
  referenceSource: "external" | "hook";
  clearinghouse: Address;
  hook: Address;
  poolId: Hash;
  fee: number;
  tickSpacing: number;
  blockHash: Hash;
  currencies: [Address, Address];
  decimals: [number, number];
  vaults: [VaultIdentity, VaultIdentity];
  helpers: Record<typeof helperNames[number], Address>;
  runtimeCodeHashes: Record<string, Hash>;
}
export interface VerifiedDeployment extends DeploymentManifest {
  blockNumber: bigint;
  verifiedBlockHash: Hash;
  domain: { name: "VennorClearinghouse"; version: "1"; chainId: bigint; verifyingContract: Address };
}

class Mismatch extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}
function requireField(condition: unknown, path: string): asserts condition {
  if (!condition) throw new Mismatch(path);
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function address(value: unknown, path: string): Address {
  requireField(isAddress(value) && value.toLowerCase() !== zeroAddress, path);
  return getAddress(value.toLowerCase());
}
function hash(value: unknown, path: string): Hash {
  requireField(isHash(value), path);
  return value.toLowerCase() as Hash;
}
function tuple<T>(value: unknown, path: string, parse: (v: unknown, path: string) => T): [T, T] {
  requireField(Array.isArray(value) && value.length === 2, path);
  return [parse(value[0], path + "[0]"), parse(value[1], path + "[1]")];
}
function same(a: unknown, b: string) {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}
function domainMatches(d: unknown, chainId: number, clearinghouse: Address) {
  return Array.isArray(d) && d.length === 7 && d[0] === "0x0f" && d[1] === "VennorClearinghouse" &&
    d[2] === "1" && String(d[3]) === String(chainId) && same(d[4], clearinghouse) &&
    d[5] === zeroHash && Array.isArray(d[6]) && d[6].length === 0;
}
function parseVault(value: unknown, path: string): VaultIdentity {
  requireField(object(value) && object(value.policy), path);
  // Foundry serializes narrow unsigned return values as safe JSON numbers in the rehearsal manifest.
  const fields = getAbiItem({ abi: strategyVaultAbi, name: "mandate" }).outputs[0].components;
  const normalized = { ...value.policy };
  for (const { name, type } of fields) {
    const n = normalized[name];
    if (type.startsWith("uint") && typeof n === "number" && Number.isSafeInteger(n)) {
      normalized[name] = String(n);
    }
  }
  const policy = validateMandateWire(normalized);
  requireField(policy.ok, path + ".policy");
  const policyHash = hash(value.policyHash, path + ".policyHash");
  requireField(same(encodePolicyHash(policy.value), policyHash), path + ".policyHash");
  return {
    vault: address(value.vault, path + ".vault"),
    curator: address(value.curator, path + ".curator"),
    policyHash,
    policy: policy.value,
  };
}

export function validateDeploymentManifest(input: unknown): ValidationResult<DeploymentManifest> {
  try {
    requireField(object(input), "manifest");
    const m = input;
    requireField(
      typeof m.chainId === "number" && Number.isSafeInteger(m.chainId) && m.chainId > 0,
      "chainId",
    );
    const clearinghouse = address(m.clearinghouse, "clearinghouse");
    requireField(domainMatches(m.eip712Domain, m.chainId, clearinghouse), "eip712Domain");
    const currencies = tuple(m.currencies, "currencies", address);
    requireField(BigInt(currencies[0]) < BigInt(currencies[1]), "currencies");
    const decimals = tuple(m.decimals, "decimals", (value, path) => {
      requireField(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255, path);
      return value;
    });
    const hook = address(m.hook, "hook");
    requireField(m.hookMask === hookMask && hasVennorPermissions(hook), "hookMask");
    requireField(
      typeof m.fee === "number" && Number.isInteger(m.fee) && m.fee >= 0 && m.fee <= 1_000_000,
      "fee",
    );
    requireField(isInt24(m.tickSpacing) && m.tickSpacing > 0 && m.tickSpacing <= 32767, "tickSpacing");
    requireField(object(m.helpers), "helpers");
    const helpers = {} as DeploymentManifest["helpers"];
    for (const name of helperNames) helpers[name] = address(m.helpers[name], "helpers." + name);
    const vaults = tuple(m.vaults, "vaults", parseVault);
    const manager = address(m.manager, "manager");
    const oracle = address(m.oracle, "oracle");
    const factoryOracle = address(m.factoryOracle, "factoryOracle");
    const factory = address(m.factory, "factory");
    const referenceSource = oracle === hook ? "hook" : "external";
    requireField(referenceSource === "hook" || oracle === factoryOracle, "oracle");
    const expected = [
      manager,
      factoryOracle,
      ...currencies,
      factory,
      ...Object.values(helpers),
      clearinghouse,
      hook,
      ...vaults.map((v) => v.vault),
    ];
    requireField(new Set(expected).size === expected.length, "addresses");
    requireField(object(m.runtimeCodeHashes), "runtimeCodeHashes");
    const runtimeCodeHashes: Record<string, Hash> = {};
    for (const [key, value] of Object.entries(m.runtimeCodeHashes)) {
      const normalized = address(key, "runtimeCodeHashes");
      requireField(!(normalized in runtimeCodeHashes), "runtimeCodeHashes." + key);
      runtimeCodeHashes[normalized] = hash(value, "runtimeCodeHashes." + key);
    }
    for (const a of expected) requireField(a in runtimeCodeHashes, "runtimeCodeHashes." + a);
    const poolId = hash(m.poolId, "poolId");
    requireField(
      same(
        keccak256(
          encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
            currencies[0],
            currencies[1],
            m.fee,
            m.tickSpacing,
            hook,
          ]),
        ),
        poolId,
      ),
      "poolId",
    );
    return {
      ok: true,
      value: {
        chainId: m.chainId,
        factory,
        buildId: hash(m.buildId, "buildId"),
        manager,
        oracle,
        factoryOracle,
        referenceSource,
        clearinghouse,
        hook,
        poolId,
        fee: m.fee,
        tickSpacing: m.tickSpacing,
        blockHash: hash(m.blockHash, "blockHash"),
        currencies,
        decimals,
        vaults,
        helpers,
        runtimeCodeHashes,
      },
    };
  } catch (error) {
    return {
      ok: false,
      errors: [{
        code: "invalid-deployment-manifest",
        path: error instanceof Mismatch ? error.path : "manifest",
      }],
    };
  }
}

/** Verify identities against one block and check both the deployment anchor and the read block are canonical. */
export async function verifyDeployment(
  client: PublicClient,
  manifest: unknown,
): Promise<ValidationResult<VerifiedDeployment>> {
  const parsed = validateDeploymentManifest(manifest);
  if (!parsed.ok) return parsed;
  const m = parsed.value;
  try {
    requireField(await client.getChainId() === m.chainId, "chainId");
    const [anchor, latest] = await Promise.all([
      client.getBlock({ blockHash: m.blockHash }),
      client.getBlock({ blockTag: "latest" }),
    ]);
    requireField(
      latest.number !== null && latest.hash !== null && anchor.number !== null &&
        anchor.number <= latest.number,
      "blockHash",
    );
    const blockNumber = latest.number;
    const read = (address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
      client.readContract({ address, abi, functionName, args, blockNumber });
    const checkAddress = async (address: Address, abi: Abi, name: string, expected: string) =>
      requireField(same(await read(address, abi, name), expected), address + "." + name);
    const checks: Promise<void>[] = [];
    for (const [a, expected] of Object.entries(m.runtimeCodeHashes)) {
      checks.push((async () => {
        const code = await client.getBytecode({ address: a as Address, blockNumber });
        requireField(code && code !== "0x" && same(keccak256(code), expected), "runtimeCodeHashes." + a);
      })());
    }
    for (
      const [name, expected] of Object.entries({
        manager: m.manager,
        oracle: m.factoryOracle,
        currency0: m.currencies[0],
        currency1: m.currencies[1],
        buildId: m.buildId,
      })
    ) checks.push(checkAddress(m.factory, vennorFactoryAbi, name, expected));
    for (const name of helperNames) {
      const helper = m.helpers[name];
      checks.push(
        checkAddress(m.factory, vennorFactoryAbi, name[0]!.toLowerCase() + name.slice(1), helper),
        checkAddress(helper, helperAbi, "factory", m.factory),
      );
    }
    checks.push(
      checkAddress(m.clearinghouse, pairClearinghouseAbi, "poolManager", m.manager),
      checkAddress(m.clearinghouse, pairClearinghouseAbi, "bootstrapper", m.factory),
      checkAddress(m.hook, vennorHookAbi, "poolManager", m.manager),
      checkAddress(m.hook, vennorHookAbi, "initializer", m.factory),
    );
    checks.push(
      (async () =>
        requireField(
          domainMatches(
            await read(m.clearinghouse, pairClearinghouseAbi, "eip712Domain"),
            m.chainId,
            m.clearinghouse,
          ),
          "eip712Domain",
        ))(),
    );
    checks.push(
      (async () => requireField(await read(m.hook, vennorHookAbi, "isSealed") === true, "hook.isSealed"))(),
    );
    for (const [i, vault] of m.vaults.entries()) {
      const a = vault.vault;
      checks.push(checkAddress(m.clearinghouse, pairClearinghouseAbi, i === 0 ? "vaultA" : "vaultB", a));
      for (
        const [name, expected] of Object.entries({
          poolManager: m.manager,
          oracle: m.oracle,
          token0: m.currencies[0],
          token1: m.currencies[1],
          curator: vault.curator,
          clearinghouse: m.clearinghouse,
          bootstrapper: m.factory,
          poolId: m.poolId,
          policyHash: vault.policyHash,
        })
      ) {
        checks.push(checkAddress(a, strategyVaultAbi, name, expected));
      }
      checks.push((async () => {
        requireField(
          await read(m.hook, vennorHookAbi, "registeredVault", [a]) === true,
          "vaults." + i + ".registered",
        );
        const actual = await read(a, strategyVaultAbi, "mandate");
        requireField(
          object(actual) && Object.keys(actual).length === Object.keys(vault.policy).length &&
            Object.entries(actual).every(([k, v]) =>
              k in vault.policy && String(v) === String(vault.policy[k as keyof MandateWire])
            ),
          "vaults." + i + ".policy",
        );
        const key = await read(a, strategyVaultAbi, "poolKey");
        requireField(
          object(key) && same(key.currency0, m.currencies[0]) && same(key.currency1, m.currencies[1]) &&
            same(key.hooks, m.hook) && key.fee === m.fee && key.tickSpacing === m.tickSpacing,
          "vaults." + i + ".poolKey",
        );
        requireField(await read(m.currencies[i]!, erc20Abi, "decimals") === m.decimals[i], "decimals." + i);
      })());
    }
    await Promise.all(checks);
    const [anchorNow, readNow] = await Promise.all([
      client.getBlock({ blockNumber: anchor.number }),
      client.getBlock({ blockNumber }),
    ]);
    requireField(same(anchorNow.hash, m.blockHash) && same(readNow.hash, latest.hash), "blockHash");
    return {
      ok: true,
      value: {
        ...m,
        blockNumber,
        verifiedBlockHash: latest.hash,
        domain: {
          name: "VennorClearinghouse",
          version: "1",
          chainId: BigInt(m.chainId),
          verifyingContract: m.clearinghouse,
        },
      },
    };
  } catch (error) {
    return {
      ok: false,
      errors: [{
        code: error instanceof Mismatch ? "deployment-mismatch" : "deployment-read-failed",
        path: error instanceof Mismatch ? error.path : "rpc",
      }],
    };
  }
}
