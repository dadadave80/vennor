// Independently replay the recorded local Anvil receipts and compare their events to block-pinned reads.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  type Address,
  concatHex,
  decodeFunctionData,
  encodeAbiParameters,
  formatTransactionReceipt,
  getAbiItem,
  getContractAddress,
  type Hash,
  type Hex,
  isHash,
  keccak256,
  parseAbiParameters,
  type RpcTransactionReceipt,
  stringToHex,
  zeroAddress,
} from "viem";
import type historicalSeed from "../../deployments/31337/seeded-pair.json";
import { pairClearinghouseAbi, strategyVaultAbi, vennorFactoryAbi } from "../src/abi";
import { type DeploymentManifest, validateDeploymentManifest } from "../src/deployment";
import { type NormalizedReceipt, normalizeReceipt } from "../src/receipt";
import { humanPriceToAtomicWad } from "../src/units";

type LifecycleProvenance = {
  coreCommit: string;
  submodules?: string[];
  scaffoldDependencies?: Record<string, string>;
  tools: Record<"forge" | "cast" | "anvil" | "bun", { version: string; sha256: string }> &
    Partial<Record<"solar" | "solc", { version: string; sha256: string }>>;
  pythonVersion: string;
};
type Seed = typeof historicalSeed & { lifecycleProvenance?: LifecycleProvenance };
type VaultState = {
  vault: Address;
  holder: Address;
  holderBalances: string[];
  vaultBalances: string[];
  totalAssets: string[];
  shares: string;
  supply: string;
  phase: number;
  epoch: string;
  remainingBudgetQuote: string;
  liquidity: string;
  lower: number;
  upper: number;
};
type State = {
  block: { number: string; hash: Hash; timestamp: string };
  vaults: VaultState[];
  solver: Address;
  solverBalances: string[];
};
type Stage = {
  kind: string;
  vaults: Address[];
  pre: State | null;
  post: State;
  receipt: RpcTransactionReceipt;
  transaction: {
    hash: Hash;
    blockHash: Hash;
    from: Address;
    to: Address;
    input: Hex;
    transactionIndex: Hex;
    inputHash: Hash;
  };
  inputSanitized: boolean;
  authority?: { vault: Address; nonce: string; digest: Hash; recoveredCurator: Address; method: string }[];
};
type Lifecycle = {
  schema: string;
  chainId: number;
  genesisHash: Hash;
  sourceDirty: boolean;
  sourceRevision: string;
  seedManifestSha256: string;
  buildId: Hash;
  clearinghouse: Address;
  stages: Stage[];
};
const root = new URL("../../", import.meta.url);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const same = (left: unknown, right: unknown) =>
  typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error("Evidence mismatch: " + label);
}
function uint(value: unknown): bigint {
  check(typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value), "noncanonical unsigned integer");
  return BigInt(value);
}
function mined(raw: RpcTransactionReceipt) {
  const r = formatTransactionReceipt(raw);
  check(
    r.status === "success" && isHash(r.transactionHash) && isHash(r.blockHash) &&
      r.blockNumber > 0n && r.gasUsed > 0n && Number.isSafeInteger(r.transactionIndex),
    "mined transaction",
  );
  let prev = -1;
  for (const log of r.logs) {
    check(
      !log.removed && log.transactionHash === r.transactionHash && log.blockHash === r.blockHash &&
        log.blockNumber === r.blockNumber && log.transactionIndex === r.transactionIndex &&
        log.logIndex !== null && log.logIndex > prev,
      "mined log identity",
    );
    prev = log.logIndex;
  }
  return r;
}
function event(n: NormalizedReceipt, name: string, emitter: string, vault?: string) {
  const rows = n.events.filter((e) =>
    e.name === name && same(e.address, emitter) && (!vault || same(e.args.vault, vault))
  );
  check(rows.length === 1, name + " event");
  return rows[0].args;
}

export function verifySeedReceipts(seed: Seed): DeploymentManifest {
  const parsed = validateDeploymentManifest(seed);
  check(parsed.ok, "seed manifest");
  const d = parsed.value;
  const atomic = humanPriceToAtomicWad({ numerator: "2000", denominator: "1" }, ...d.decimals);
  const observed = BigInt(seed.oracleObservation[0]);
  check(
    d.chainId === 31337 && d.decimals[0] === 18 && d.decimals[1] === 6 &&
      (d.referenceSource === "hook"
        // The hook reports the price at the floor of the initial tick: at most one tick below.
        ? observed <= atomic && atomic * 10000n < observed * 10001n
        : observed === atomic),
    "local token identity and atomic price",
  );
  check(seed.receiptCount === seed.receipts.length, "seed receipt count");
  const receipts = seed.receipts.map((r) => mined(r as unknown as RpcTransactionReceipt));
  const deployments = [d.manager, ...d.currencies, d.factoryOracle, ...Object.values(d.helpers), d.factory];
  for (const contract of deployments) {
    check(
      receipts.filter((r) => same(r.contractAddress, contract) && same(r.from, seed.payer) && r.to === null)
        .length === 1,
      "mined creation " + contract,
    );
  }
  check(
    new Set(receipts.map((r) => r.transactionHash)).size === receipts.length,
    "duplicate seed transactions",
  );
  const last = receipts.at(-1)!;
  check(
    last.blockHash === seed.blockHash && same(last.to, d.factory) && same(last.from, seed.payer),
    "atomic seed transaction",
  );
  const result = normalizeReceipt(d, seed.sourceRevision, { ...last, chainId: d.chainId });
  check(
    result.ok &&
      result.value.reconciliation.missing.every((e) => e === "subscription-post-assets-and-supply"),
    "seed transfer reconciliation",
  );
  const pair = event(result.value, "PairCreated", d.factory);
  for (
    const [key, value] of Object.entries({
      deploymentId: seed.deploymentId,
      payer: seed.payer,
      hook: d.hook,
      clearinghouse: d.clearinghouse,
      poolId: d.poolId,
      vaultA: d.vaults[0].vault,
      vaultB: d.vaults[1].vault,
    })
  ) {
    check(same(pair[key], value), "PairCreated." + key);
  }
  for (const v of seed.vaults) {
    const deposit = event(result.value, "Subscribed", v.vault),
      seeded = event(result.value, "VaultSeeded", d.factory, v.vault);
    check(
      same(seeded.receiver, v.receiver) && same(deposit.receiver, v.receiver) &&
        same(deposit.account, d.factory) &&
        deposit.shares === v.shares && uint(v.shares) > 0n,
      "seed share recipient",
    );
    for (const i of [0, 1]) {
      const amount = i === 0 ? v.amount0 : v.amount1;
      check(
        uint(amount) > 0n && deposit["amount" + i] === amount && seeded["amount" + i] === amount &&
          seeded["donated" + i] === v.donatedBeforeCreation[i] &&
          uint(v.assets[i]) === uint(amount) + uint(v.donatedBeforeCreation[i]),
        "seed assets",
      );
    }
  }
  check(isDeepStrictEqual(seed.factoryBalancesAfter, seed.factoryBalancesBefore), "factory balances");
  return d;
}

// Require the tool paths present at the recorded revision, including pre-consolidation manifests.
function recordedToolDirectory(revision: string): "script" | "scripts" {
  const path = execFileSync("git", ["ls-tree", "--name-only", revision, "script/rehearse_deployment.py"], { cwd: root });
  return path.length ? "script" : "scripts";
}

export function verifyLifecycleProvenance(seed: Seed) {
  const provenance = seed.lifecycleProvenance;
  check(provenance && /^[a-f0-9]{40}$/.test(seed.sourceRevision), "missing lifecycle source provenance");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root }).toString().trim();
  const toolDir = recordedToolDirectory(seed.sourceRevision);
  const pins = git("show", seed.sourceRevision + ":DEPENDENCIES.md");
  function pinned(component: string) {
    const row = pins.split("\n").find((line) => line.startsWith("| " + component + " |"));
    check(row, "dependency pin " + component);
    return [...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  }
  check(provenance.coreCommit === pinned("Uniswap v4 core")[0], "core dependency");
  if (git("ls-tree", seed.sourceRevision, "foundry.lock")) {
    const lock = JSON.parse(git("show", seed.sourceRevision + ":foundry.lock")) as Record<string, { rev: string }>;
    const recorded = provenance.scaffoldDependencies;
    check(recorded && Object.entries(lock).every(([path, pin]) => recorded[path] === pin.rev),
      "scaffold dependency lock");
    const installed = JSON.parse(execFileSync("python3", ["script/scaffold_dependencies.py"], { cwd: root }).toString());
    check(isDeepStrictEqual(installed, recorded) && recorded["lib/uniswap-hooks/lib/v4-core"] === provenance.coreCommit,
      "installed scaffold dependencies");
    for (const name of ["foundry.lock", ".gitmodules", `${toolDir}/scaffold_dependencies.py`]) {
      check(name in seed.sourceFileSha256, "missing scaffold input " + name);
    }
  } else {
    check(provenance.submodules, "missing historical core submodules");
    const submodules = new Map<string, string>();
    for (const line of provenance.submodules) {
      const match = /^([0-9a-f]{40}) (lib\/[a-zA-Z0-9_/-]+)(?: \(.*\))?$/.exec(line);
      check(match && !submodules.has(match[2]), "submodule identity");
      submodules.set(match[2], match[1]);
    }
    for (
      const [name, path] of [["forge-std", "forge-std"], ["OpenZeppelin contracts", "openzeppelin-contracts"], [
        "Solmate",
        "solmate",
      ]]
    ) {
      check(submodules.get("lib/" + path) === pinned(name + " (v4 submodule)")[0], "dependency " + name);
    }
    // Nested gitlinks are pinned by their parent commits. Verify the entire recursive path/commit inventory.
    const installed = git("-C", "lib/v4-core", "submodule", "status", "--recursive").split("\n").map((s) =>
      s.trim().split(/\s+/).slice(0, 2)
    );
    check(
      git("-C", "lib/v4-core", "rev-parse", "HEAD") === provenance.coreCommit &&
        installed.length === submodules.size &&
        installed.every(([commit, path]) => submodules.get(path) === commit),
      "installed dependency checkout",
    );
  }
  const [foundry, commit] = pinned("Foundry");
  const compiler = pins.includes("| Solar |") ? "solar" : "solc";
  for (const tool of ["forge", "cast", "anvil", compiler, "bun"] as const) {
    const entry = provenance.tools[tool];
    check(entry && /^[a-f0-9]{64}$/.test(entry.sha256), "tool binary digest " + tool);
    if (tool === "solar") {
      const [version, commit] = pinned("Solar");
      check(entry.version.split("\n")[0] === "solar " + version + "+commit." + commit.slice(0, 8) &&
        entry.version.split("\n").includes("Commit SHA: " + commit), "Solar compiler identity");
    } else if (tool === "solc") {
      const version = /targets Solidity (\d+\.\d+\.\d+)/.exec(pins)?.[1];
      check(
        version && entry.version.includes("Version: " + version + "+commit."),
        "Solidity compiler version",
      );
    } else if (tool === "bun") check(entry.version === pinned("Bun")[0], "Bun version");
    else {check(
        entry.version.split("\n")[0] === tool + " Version: " + foundry.replace(/^v/, "") &&
          entry.version.split("\n").includes("Commit SHA: " + commit),
        "Foundry tool identity " + tool,
      );}
  }
  check(
    provenance.tools.forge.version === seed.foundry && /^3\.\d+\.\d+/.test(provenance.pythonVersion),
    "compiler runner versions",
  );
  const sourceFiles = Object.keys(seed.sourceFileSha256);
  const libs = git("ls-tree", "-r", "--name-only", seed.sourceRevision, "sdk/src", "agents/src").split("\n")
    .filter((p) => p.endsWith(".ts"));
  for (
    const path of [
      ...libs,
      "DEPENDENCIES.md",
      "remappings.txt",
      "package.json",
      "bun.lock",
      "sdk/package.json",
      "agents/package.json",
      "agents/scripts/capture-lifecycle.ts",
      "agents/scripts/rehearse-rfq.ts",
      "agents/scripts/local-context.ts",
      "agents/fixtures/local-rfq.ts",
      "sdk/scripts/verify-lifecycle.ts", "sdk/scripts/verify-local.ts",
      `${toolDir}/resolve-forge.sh`,
      `${toolDir}/export_sdk_abi.py`,
      "agents/scripts/export-preflight.py",
      "script/AgentPreflight.sol",
      ...(git("ls-tree", seed.sourceRevision, `${toolDir}/evidence_run.py`) ? [`${toolDir}/evidence_run.py`] : []),
    ]
  ) {
    check(sourceFiles.includes(path), "lifecycle source " + path);
  }
}

export function verifySources(seed: Seed) {
  check(!seed.sourceDirty && /^[a-f0-9]{40}$/.test(seed.sourceRevision), "clean source revision");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  const entries = Object.entries(seed.sourceFileSha256).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const names = new Set(entries.map(([name]) => name));
  const expected = git("ls-tree", "-r", "--name-only", seed.sourceRevision, "src").toString().trim().split(
    "\n",
  ).filter((s) => s.endsWith(".sol"));
  for (
    const name of [
      ...expected,
      "foundry.toml",
      "script/DeployVennor.s.sol",
      "test/helpers/NativeFixture.sol",
      `${recordedToolDirectory(seed.sourceRevision)}/rehearse_deployment.py`,
    ]
  ) {
    check(names.has(name), "missing source " + name);
  }
  const deployScript = git("show", seed.sourceRevision + ":script/DeployVennor.s.sol").toString();
  if (deployScript.includes("contract DeployVennor is BaseScript")) {
    for (const path of ["script/base/BaseScript.sol", "test/utils/Deployers.sol"]) {
      check(names.has(path), "missing deployment base source " + path);
    }
  }
  for (const [path, digest] of entries) {
    check(
      /^[a-zA-Z0-9_./-]+$/.test(path) && !path.split("/").includes("..") &&
        sha(git("show", seed.sourceRevision + ":" + path)) === digest,
      "source " + path,
    );
  }
  const pythonSortedJson = "{" +
    entries.map(([k, v]) => JSON.stringify(k) + ": " + JSON.stringify(v)).join(", ") + "}";
  check(sha(pythonSortedJson) === seed.sourceTreeSha256, "source tree SHA-256");
}

export function verifyArtifacts(seed: Seed) {
  const names = [
    "ClearinghouseDeployer",
    "HookDeployer",
    "VaultDeployer",
    "VennorFactory",
    "VennorHook",
    "StrategyVault",
    "PairClearinghouse",
  ] as const;
  const hashes = names.map((name) => {
    const compiled = JSON.parse(
      readFileSync(new URL("out/" + name + ".sol/" + name + ".json", root), "utf8"),
    );
    const digest = keccak256(compiled.bytecode.object);
    check(digest === seed.buildCreationCodeHashes[name], "compiled creation code " + name);
    if (name === "VennorHook") {
      const args = encodeAbiParameters(parseAbiParameters("address,address"), [
        seed.manager as Address,
        seed.factory as Address,
      ]);
      check(
        keccak256(concatHex([compiled.bytecode.object, args])) === seed.hookInitCodeHash,
        "hook init code",
      );
    }
    return digest;
  });
  check(keccak256(concatHex(hashes)) === seed.buildId, "compiled build identity");
  check(
    same(
      getContractAddress({
        from: seed.helpers.HookDeployer as Address,
        opcode: "CREATE2",
        salt: seed.componentSalts.hook as Hex,
        bytecodeHash: seed.hookInitCodeHash as Hex,
      }),
      seed.hook,
    ),
    "CREATE2 hook",
  );
}

function checkState(state: State, d: DeploymentManifest, seed: Seed) {
  check(isHash(state.block.hash) && state.vaults.length === 2, "state block and vaults");
  uint(state.block.number);
  uint(state.block.timestamp);
  check(state.solverBalances.length === 2, "solver balances");
  state.solverBalances.forEach(uint);
  for (const [i, v] of state.vaults.entries()) {
    check(
      same(v.vault, d.vaults[i].vault) && same(v.holder, seed.vaults[i].receiver),
      "vault state identity",
    );
    for (const balances of [v.holderBalances, v.vaultBalances, v.totalAssets]) {
      check(balances.length === 2, "currency balance pair");
      balances.forEach(uint);
    }
    check(
      [0, 1, 2].includes(v.phase) && Number.isInteger(v.lower) && Number.isInteger(v.upper),
      "position state",
    );
    for (const amount of [v.shares, v.supply, v.remainingBudgetQuote, v.epoch, v.liquidity]) uint(amount);
  }
}

function compareTransfers(n: NormalizedReceipt, d: DeploymentManifest, pre: State, post: State) {
  for (const i of [0, 1]) {
    const ledger = new Map<string, bigint>();
    const add = (a: string, delta: bigint) =>
      ledger.set(a.toLowerCase(), (ledger.get(a.toLowerCase()) ?? 0n) + delta);
    for (const e of n.events.filter((e) => e.name === "TokenTransfer" && same(e.address, d.currencies[i]))) {
      const value = uint(e.args.value);
      add(String(e.args.from), -value);
      add(String(e.args.to), value);
    }
    const matches = (addr: string, before: string, after: string) =>
      check(
        uint(after) - uint(before) === (ledger.get(addr.toLowerCase()) ?? 0n),
        "ERC20 balance delta at " + addr,
      );
    matches(post.solver, pre.solverBalances[i], post.solverBalances[i]);
    for (const [index, v] of post.vaults.entries()) {
      matches(v.vault, pre.vaults[index].vaultBalances[i], v.vaultBalances[i]);
      matches(v.holder, pre.vaults[index].holderBalances[i], v.holderBalances[i]);
    }
  }
}

function bindSeedCall(stage: Stage, seed: Seed, d: DeploymentManifest) {
  const call = decodeFunctionData({ abi: vennorFactoryAbi, data: stage.transaction.input });
  check(call.functionName === "createPair", "seed calldata");
  const [cfg, seeds] = call.args;
  const inputs = getAbiItem({ abi: vennorFactoryAbi, name: "createPair" }).inputs;
  const id = keccak256(encodeAbiParameters([
    ...parseAbiParameters("bytes32,uint256,address,address"),
    ...inputs,
    { type: "bytes32" },
  ], [
    stringToHex("Vennor-v1", { size: 32 }),
    BigInt(d.chainId),
    d.factory,
    stage.transaction.from,
    cfg,
    seeds,
    d.buildId,
  ]));
  check(
    id === seed.deploymentId && cfg.salt === seed.configSalt && cfg.fee === d.fee &&
      cfg.tickSpacing === d.tickSpacing && cfg.initialSqrtPriceX96 === BigInt(seed.initialSqrtPriceX96) &&
      same(cfg.manager, d.manager) && same(cfg.oracle, d.referenceSource === "hook" ? zeroAddress : d.oracle) && same(cfg.currency0, d.currencies[0]) &&
      same(cfg.currency1, d.currencies[1]),
    "seed configuration",
  );
  for (const component of ["clearinghouse", "hook", "vaultA", "vaultB"] as const) {
    check(
      seed.componentSalts[component] ===
        keccak256(
          encodeAbiParameters(parseAbiParameters("bytes32,bytes32"), [
            id,
            stringToHex(component, { size: 32 }),
          ]),
        ),
      "component salt",
    );
  }
  for (const [i, v] of stage.post.vaults.entries()) {
    const s = seed.vaults[i];
    const encodedPolicy = keccak256(encodeAbiParameters([
      getAbiItem({ abi: strategyVaultAbi, name: "mandate" }).outputs[0],
    ], [cfg.mandates[i]]));
    check(
      same(seeds[i].receiver, v.holder) && seeds[i].amount0 === uint(s.amount0) &&
        seeds[i].amount1 === uint(s.amount1) && same(cfg.curators[i], d.vaults[i].curator) &&
        encodedPolicy === d.vaults[i].policyHash,
      "seed authorities and mandate",
    );
    check(
      v.phase === 0 && v.epoch === "0" && v.liquidity === "0" && v.shares === s.shares &&
        v.supply === v.shares && isDeepStrictEqual(v.totalAssets, s.assets) &&
        isDeepStrictEqual(v.totalAssets, v.vaultBalances) &&
        v.remainingBudgetQuote === d.vaults[i].policy.sessionBudgetQuote,
      "seeded state",
    );
  }
}

function verifyVaultTransition(stage: Stage, d: DeploymentManifest, n: NormalizedReceipt, i: number) {
  const pre = stage.pre!.vaults[i], post = stage.post.vaults[i];
  check(uint(post.epoch) === uint(pre.epoch) + 1n, "vault epoch");
  if (stage.kind === "exit") {
    const e = event(n, "Redeemed", pre.vault);
    const call = decodeFunctionData({ abi: strategyVaultAbi, data: stage.transaction.input });
    check(
      call.functionName === "exit" && same(call.args[1], post.holder) && same(e.account, post.holder) &&
        same(e.receiver, post.holder) && same(stage.transaction.from, post.holder) &&
        call.args[0] === uint(pre.shares) && pre.supply === pre.shares && e.shares === pre.shares &&
        pre.phase === 1 && uint(pre.supply) > 0n && post.phase === 2 && post.shares === "0" &&
        post.supply === "0" && post.liquidity === "0" && post.remainingBudgetQuote === "0" &&
        post.totalAssets.every((a) => a === "0") && post.vaultBalances.every((a) => a === "0"),
      "full holder exit",
    );
    for (const j of [0, 1]) {
      check(
        uint(post.holderBalances[j]) - uint(pre.holderBalances[j]) === uint(e["amount" + j]) &&
          uint(e["amount" + j]) > 0n,
        "in-kind payout",
      );
    }
    return;
  }
  check(
    post.supply === pre.supply && post.shares === pre.shares && post.phase === 1 && uint(post.liquidity) > 0n,
    "active capital",
  );
  if (stage.kind === "activate") {
    const e = event(n, "Activated", pre.vault);
    const call = decodeFunctionData({ abi: strategyVaultAbi, data: stage.transaction.input });
    const policy = d.vaults[i].policy;
    check(
      call.functionName === "activate" && uint(post.liquidity) >= call.args[0] &&
        pre.phase === 0 && e.liquidity === post.liquidity && e.positionEpoch === post.epoch &&
        pre.remainingBudgetQuote === post.remainingBudgetQuote && post.lower === policy.initialLower &&
        post.upper === policy.initialUpper && uint(stage.post.block.timestamp) >= uint(policy.depositClose),
      "activation",
    );
    return;
  }
  const leg = n.legs.find((l) => same(l.vault, post.vault));
  const authority = stage.authority?.filter((a) => same(a.vault, post.vault));
  check(
    leg && pre.phase === 1 && post.liquidity === leg.liquidity && post.lower === leg.lower &&
      post.upper === leg.upper &&
      post.remainingBudgetQuote === leg.remainingBudgetQuote && post.epoch === leg.positionEpoch &&
      uint(pre.remainingBudgetQuote) - uint(leg.chargedCostQuote) === uint(post.remainingBudgetQuote) &&
      post.totalAssets[0] === leg.after0 && post.totalAssets[1] === leg.after1,
    "settlement state",
  );
  check(
    authority?.length === 1 && authority[0].method === "ECDSA" &&
      same(authority[0].recoveredCurator, d.vaults[i].curator) &&
      authority[0].nonce === leg.nonce && same(authority[0].digest, leg.intentDigest),
    "recorded curator authorization",
  );
}

export function verifyLifecycle(seed: Seed, life: Lifecycle, seedFileDigest: string) {
  const d = verifySeedReceipts(seed);
  check(
    life.schema === "vennor.local-lifecycle.v1" && life.chainId === d.chainId && isHash(life.genesisHash) &&
      same(d.clearinghouse, life.clearinghouse) && d.buildId === life.buildId &&
      seed.sourceRevision === life.sourceRevision && life.sourceDirty === seed.sourceDirty &&
      life.seedManifestSha256 === seedFileDigest,
    "lifecycle identity",
  );
  const sequence = ["seed", "activate", "activate", "paired", "single", "exit", "exit"];
  const selected = [[0, 1], [0], [1], [0, 1], [0], [0], [1]];
  check(life.stages.length === sequence.length, "complete lifecycle");
  const txs = new Set<string>(), nonces = new Set<string>();
  for (const [index, s] of life.stages.entries()) {
    const targets = selected[index], tx = s.transaction, r = mined(s.receipt);
    check(
      s.kind === sequence[index] && targets.length === s.vaults.length &&
        targets.every((v, j) => same(s.vaults[j], d.vaults[v].vault)),
      "stage sequence",
    );
    check(
      tx.hash === r.transactionHash && tx.blockHash === r.blockHash &&
        BigInt(tx.transactionIndex) === BigInt(r.transactionIndex) &&
        same(r.from, tx.from) && same(r.to, tx.to) && !txs.has(tx.hash),
      "stage transaction binding",
    );
    txs.add(tx.hash);
    checkState(s.post, d, seed);
    check(uint(s.post.block.number) === r.blockNumber && s.post.block.hash === r.blockHash, "post block");
    const settlement = s.kind === "single" || s.kind === "paired";
    check(
      settlement === s.inputSanitized && isHash(tx.inputHash) &&
        (settlement ? keccak256(tx.input) !== tx.inputHash : keccak256(tx.input) === tx.inputHash),
      "calldata commitment",
    );
    if (s.kind === "seed") {
      check(isDeepStrictEqual(seed.receipts.at(-1), s.receipt) && s.pre === null, "seed receipt binding");
      bindSeedCall(s, seed, d);
      continue;
    }
    check(s.pre, "missing pre-state");
    checkState(s.pre, d, seed);
    const previous = life.stages[index - 1].post;
    check(
      uint(s.pre.block.number) + 1n === r.blockNumber &&
        uint(s.pre.block.timestamp) <= uint(s.post.block.timestamp) &&
        uint(previous.block.number) <= uint(s.pre.block.number) &&
        isDeepStrictEqual(previous.vaults, s.pre.vaults) &&
        (previous.block.number !== s.pre.block.number || previous.block.hash === s.pre.block.hash) &&
        same(s.pre.solver, s.post.solver),
      "pre-state continuity",
    );
    const expectedTo = settlement ? d.clearinghouse : d.vaults[targets[0]].vault;
    check(same(tx.to, expectedTo), "call target");
    const result = normalizeReceipt(d, seed.sourceRevision, { ...r, chainId: d.chainId }, {
      ...tx,
      transactionIndex: r.transactionIndex,
    });
    check(result.ok, "normalized stage");
    const n = result.value;
    if (settlement) {
      check(
        n.kind === s.kind && n.reconciliation.status === "reconciled" && n.legs.length === targets.length &&
          s.authority?.length === targets.length && same(s.post.solver, tx.from),
        "reconciled settlement",
      );
      for (const leg of n.legs) {
        const key = leg.vault.toLowerCase() + "/" + leg.nonce;
        check(!nonces.has(key), "nonce reuse");
        nonces.add(key);
      }
      const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
      check(
        call.functionName === "execute"
          ? call.args[2] === "0x" && call.args[3] === "0x"
          : call.functionName === "executeSingle" && call.args[1] === "0x",
        "sanitized settlement calldata",
      );
    } else {
      const expectedMissing = s.kind === "exit"
        ? "redemption-post-assets-budget-range-liquidity-and-phase"
        : "activation-post-assets";
      check(
        n.kind === "lifecycle" && isDeepStrictEqual(n.reconciliation.missing, [expectedMissing]),
        "lifecycle event transfer reconciliation",
      );
    }
    compareTransfers(n, d, s.pre, s.post);
    for (const i of [0, 1]) {
      if (targets.includes(i)) verifyVaultTransition(s, d, n, i);
      else check(isDeepStrictEqual(s.pre.vaults[i], s.post.vaults[i]), "independent peer");
    }
  }
  return {
    chainId: d.chainId,
    buildId: d.buildId,
    sourceRevision: seed.sourceRevision,
    stages: sequence,
    uniqueAuthorizations: nonces.size,
  };
}

if (import.meta.main) {
  const [seedPath, lifecyclePath] = process.argv.slice(2);
  if (!seedPath || !lifecyclePath) {
    throw Error("Expected seed manifest and lifecycle JSON paths. Build matching Foundry artifacts first.");
  }
  const seedBytes = readFileSync(seedPath), seed = JSON.parse(seedBytes.toString()) as Seed;
  verifySources(seed);
  verifyLifecycleProvenance(seed);
  verifyArtifacts(seed);
  console.log(
    JSON.stringify(
      verifyLifecycle(seed, JSON.parse(readFileSync(lifecyclePath, "utf8")), sha(seedBytes)),
      null,
      2,
    ),
  );
}
