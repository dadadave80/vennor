// Runs only inside the isolated loopback Anvil rehearsal after the pair and single have been mined.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  type Hash,
  type Hex,
  keccak256,
  type PublicClient,
  recoverAddress,
  toHex,
  type WalletClient,
} from "viem";
import {
  hashIntent,
  type Intent,
  normalizeReceipt,
  pairClearinghouseAbi,
  type RuntimeIntent,
  strategyVaultAbi,
  type VerifiedDeployment,
} from "@vennor/sdk";

type Capture = {
  client: PublicClient;
  wallet: WalletClient;
  solver: Address;
  deployment: VerifiedDeployment;
  file: string;
  manifest: {
    chainId: number;
    sourceRevision: string;
    sourceDirty: boolean;
    receipts: { transactionHash: Hash }[];
    vaults: { vault: Address; receiver: Address }[];
  };
  pair: Hash;
  single: Hash;
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const strings = (xs: readonly bigint[]) => xs.map(String);
const requireFact = (condition: boolean, why: string) => {
  if (!condition) throw Error(why);
};

export async function captureLifecycle(
  { client, wallet, solver, deployment: d, file, manifest, pair, single }: Capture,
) {
  const currencies = d.currencies;
  const both = d.vaults.map((v) => v.vault);
  const holders = both.map((v) => {
    const h = manifest.vaults.find((w) => same(v, w.vault));
    if (!h) throw Error("Missing holder");
    return h.receiver;
  });
  async function state(hash: Hash) {
    const pin = { blockHash: hash, requireCanonical: true } as const;
    const block = await client.getBlock({ blockHash: hash });
    async function balances(owner: Address) {
      return strings(
        await Promise.all(currencies.map((address) =>
          client.readContract({
            address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [owner],
            ...pin,
          })
        )),
      );
    }
    const vaults = await Promise.all(both.map(async (vault, n) => {
      const holder = holders[n], v = { address: vault, abi: strategyVaultAbi, ...pin } as const;
      const [holderBalances, vaultBalances, assets, shares, supply, phase, epoch, budget, p] =
        await Promise.all([
          balances(holder),
          balances(vault),
          client.readContract({ ...v, functionName: "totalAssets" }),
          client.readContract({ ...v, functionName: "balanceOf", args: [holder] }),
          client.readContract({ ...v, functionName: "totalSupply" }),
          client.readContract({ ...v, functionName: "phase" }),
          client.readContract({ ...v, functionName: "positionEpoch" }),
          client.readContract({ ...v, functionName: "remainingBudgetQuote" }),
          client.readContract({ ...v, functionName: "position" }),
        ]);
      return {
        vault,
        holder,
        holderBalances,
        vaultBalances,
        totalAssets: strings(assets),
        shares: String(shares),
        supply: String(supply),
        phase,
        epoch: String(epoch),
        remainingBudgetQuote: String(budget),
        liquidity: String(p.liquidity),
        lower: p.lower,
        upper: p.upper,
      };
    }));
    return {
      block: { hash, number: String(block.number), timestamp: String(block.timestamp) },
      vaults,
      solver,
      solverBalances: await balances(solver),
    };
  }
  type StageKind = "seed" | "activate" | "paired" | "single" | "exit";
  async function capture(kind: StageKind, hash: Hash, vaults: Address[]) {
    const [receipt, raw, tx] = await Promise.all([
      client.getTransactionReceipt({ hash }),
      client.request({ method: "eth_getTransactionReceipt", params: [hash] }),
      client.getTransaction({ hash }),
    ]);
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    requireFact(
      receipt.status === "success" && block.hash === receipt.blockHash &&
        block.transactions.length === 1 && block.transactions[0] === hash &&
        receipt.transactionIndex === 0,
      "Expected one successful transaction in canonical block",
    );
    const [pre, post] = await Promise.all([
      kind === "seed" ? null : state(block.parentHash),
      state(block.hash),
    ]);
    const authority: {
      vault: Address;
      nonce: string;
      digest: Hash;
      recoveredCurator: Address;
      method: "ECDSA";
    }[] = [];
    async function signer(i: RuntimeIntent, sig: Hex) {
      const wire = Object.fromEntries(
        Object.entries(i).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v]),
      ) as Intent;
      const digest = hashIntent(wire, d.domain);
      const recoveredCurator = await recoverAddress({ hash: digest, signature: sig });
      requireFact(
        d.vaults.some((v) => same(v.vault, i.vault) && same(v.curator, recoveredCurator)),
        "Mined authorization recovery failed",
      );
      authority.push({
        vault: i.vault,
        nonce: String(i.nonce),
        digest,
        recoveredCurator,
        method: "ECDSA",
      });
    }
    let input = tx.input;
    const inputSanitized = kind === "paired" || kind === "single";
    if (inputSanitized) {
      const decoded = decodeFunctionData({ abi: pairClearinghouseAbi, data: input });
      if (decoded.functionName === "execute" && kind === "paired") {
        const [a, b, sa, sb, p] = decoded.args;
        await signer(a, sa);
        await signer(b, sb);
        input = encodeFunctionData({
          abi: pairClearinghouseAbi,
          functionName: "execute",
          args: [a, b, "0x", "0x", p],
        });
      } else if (decoded.functionName === "executeSingle" && kind === "single") {
        const [a, sig, p] = decoded.args;
        await signer(a, sig);
        input = encodeFunctionData({
          abi: pairClearinghouseAbi,
          functionName: "executeSingle",
          args: [a, "0x", p],
        });
      } else throw Error("Unexpected settlement entrypoint");
    }
    const result = normalizeReceipt(d, manifest.sourceRevision, { ...receipt, chainId: d.chainId }, {
      ...tx,
      input,
    });
    if (!result.ok) throw Error(JSON.stringify(result.errors));
    if (inputSanitized) {
      requireFact(
        result.value.kind === kind && result.value.reconciliation.status === "reconciled",
        "Missing transaction-local settlement reconciliation",
      );
    }
    const transaction = {
      hash,
      from: tx.from,
      to: tx.to,
      input,
      inputHash: keccak256(tx.input),
      blockHash: block.hash,
      transactionIndex: toHex(receipt.transactionIndex),
    };
    return { kind, vaults, receipt: raw, transaction, inputSanitized, authority, pre, post };
  }
  const stages = [await capture("seed", manifest.receipts.at(-1)!.transactionHash, both)];
  const activationLogs = await client.getLogs({
    address: both,
    event: getAbiItem({ abi: strategyVaultAbi, name: "Activated" }),
    fromBlock: 0n,
    toBlock: "latest",
    strict: true,
  });
  requireFact(activationLogs.length === 2, "Expected both activations");
  for (const v of both) {
    const log = activationLogs.find((l) => same(l.address, v));
    if (!log) throw Error("Missing activation");
    stages.push(await capture("activate", log.transactionHash, [v]));
  }
  stages.push(await capture("paired", pair, both), await capture("single", single, [both[0]]));
  for (const [n, vault] of both.entries()) {
    const latest = await client.getBlock(), opening = await state(latest.hash);
    const owner = opening.vaults[n], shares = BigInt(owner.shares);
    requireFact(
      shares > 0n && owner.shares === owner.supply && owner.phase === 1,
      "Expected whole active cohort holding",
    );
    const preview = await client.simulateContract({
      account: owner.holder,
      address: vault,
      abi: strategyVaultAbi,
      functionName: "exit",
      args: [shares, owner.holder, 0n, 0n],
    });
    const hash = await wallet.writeContract({
      chain: wallet.chain ?? null,
      account: owner.holder,
      address: vault,
      abi: strategyVaultAbi,
      functionName: "exit",
      args: [shares, owner.holder, ...preview.result],
      gas: 8_000_000n,
    });
    await client.waitForTransactionReceipt({ hash });
    const exit = await capture("exit", hash, [vault]);
    const closed = exit.post.vaults[n];
    requireFact(
      closed.supply === "0" && closed.shares === "0" && closed.phase === 2 && closed.liquidity === "0" &&
        closed.remainingBudgetQuote === "0" && closed.totalAssets.every((v) => v === "0"),
      "Cohort did not fully close",
    );
    for (const i of [0, 1]) {
      requireFact(
        BigInt(closed.holderBalances[i]) - BigInt(exit.pre!.vaults[n].holderBalances[i]) ===
          preview.result[i],
        "In-kind payment mismatch",
      );
    }
    stages.push(exit);
  }
  const seedManifestSha256 = createHash("sha256").update(await Bun.file(file).bytes()).digest("hex");
  const report = {
    schema: "vennor.local-lifecycle.v1",
    environment: "ephemeral local Anvil with canonical v4 core, controlled tokens and test oracle",
    chainId: d.chainId,
    genesisHash: (await client.getBlock({ blockNumber: 0n })).hash,
    sourceRevision: manifest.sourceRevision,
    sourceDirty: manifest.sourceDirty,
    seedManifestSha256,
    buildId: d.buildId,
    clearinghouse: d.clearinghouse,
    stages,
  };
  await Bun.write(join(dirname(file), "lifecycle.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(
    "Verified atomic seed, both activations, paired and standalone settlement, and both terminal in-kind withdrawals.",
  );
}
