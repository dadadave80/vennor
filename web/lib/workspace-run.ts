import {
  encodeFunctionData, erc20Abi, isAddressEqual, keccak256, parseAbi, parseEventLogs, zeroAddress,
  type Address, type Hash, type PublicClient, type TransactionReceipt,
} from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, withGasMargin } from "@vennor/sdk";
import { currentDeployment, type WorkspaceSession } from "./client";
import { publicChain } from "./chain";

export type RunDeployment = { runner: Address; clearinghouse: Address; runtimeHash: Hash };
export type VaultLeg = { sends: { symbol: string; amount: bigint }; receives: { symbol: string; amount: bigint } };
export type RunFlow = { vaultA: VaultLeg; vaultB: VaultLeg };
export type RunPreview = { block: bigint; epoch: bigint; flow: RunFlow };
export type ConfirmedRun = { block: bigint; hash: Hash; batchId: Hash; fee: bigint; flow: RunFlow };

export const runAbi = parseAbi([
  "function rebalance() returns (bytes32 batchId)",
  "function clearinghouse() view returns (address)",
  "function LOT() view returns (uint256)",
  "event Rebalanced(address indexed caller, bytes32 indexed batchId, bool vaultASoldToken0)",
]);

export class StaleRunPreviewError extends Error {
  constructor() {
    super("Another rebalance changed the vaults. Refresh the preview and review both vaults before signing.");
    this.name = "StaleRunPreviewError";
  }
}

async function runPair(client: PublicClient, d: RunDeployment, blockHash: Hash) {
  const pin = { blockHash, requireCanonical: true } as const;
  const runner = { address: d.runner, abi: runAbi, ...pin } as const;
  const clearing = { address: d.clearinghouse, abi: pairClearinghouseAbi, ...pin } as const;
  const [chain, code, clearinghouse, lot, vaultA, vaultB] = await Promise.all([
    client.getChainId(), client.getCode({ address: d.runner, ...pin }),
    client.readContract({ ...runner, functionName: "clearinghouse" }),
    client.readContract({ ...runner, functionName: "LOT" }),
    client.readContract({ ...clearing, functionName: "vaultA" }),
    client.readContract({ ...clearing, functionName: "vaultB" }),
  ]);
  if (chain !== publicChain.id) throw Error("Select Unichain Sepolia to view this rebalance.");
  if (!code || keccak256(code) !== d.runtimeHash || !isAddressEqual(clearinghouse, d.clearinghouse) ||
      lot === 0n || vaultA === zeroAddress || vaultB === zeroAddress || isAddressEqual(vaultA, vaultB)) {
    throw Error("The workspace contracts could not be verified. Refresh before signing.");
  }
  return { vaultA, vaultB, lot, pin };
}

async function tokenSymbols(client: PublicClient, pair: Awaited<ReturnType<typeof runPair>>) {
  // registerPair validates that both vaults have the same ordered currencies.
  const vault = { address: pair.vaultA, abi: strategyVaultAbi, ...pair.pin } as const;
  const symbol = async (name: "token0" | "token1") => {
    const address = await client.readContract({ ...vault, functionName: name });
    return client.readContract({ address, abi: erc20Abi, functionName: "symbol", ...pair.pin });
  };
  return Promise.all([symbol("token0"), symbol("token1")] as const);
}

function vaultLeg(sell: string, buy: string, sold: bigint, bought: bigint): VaultLeg {
  return { sends: { symbol: sell, amount: sold }, receives: { symbol: buy, amount: bought } };
}

export async function readRunPreview(client: PublicClient, d: RunDeployment): Promise<RunPreview> {
  const head = await client.getBlock({ blockTag: "latest" });
  const pair = await runPair(client, d, head.hash);
  const [epoch, symbols] = await Promise.all([
    client.readContract({ address: pair.vaultA, abi: strategyVaultAbi, functionName: "positionEpoch", ...pair.pin }),
    tokenSymbols(client, pair),
  ]);
  const [sell, buy] = epoch % 2n === 1n ? symbols : [symbols[1], symbols[0]];
  return { block: head.number, epoch, flow: {
    vaultA: vaultLeg(sell, buy, pair.lot, pair.lot),
    vaultB: vaultLeg(buy, sell, pair.lot, pair.lot),
  } };
}

export async function submitRebalance(session: WorkspaceSession, d: RunDeployment, expectedEpoch: bigint, onWalletRequest?: () => void): Promise<Hash> {
  const { client, wallet, account } = session;
  const verified = await currentDeployment(client, session.deployment);
  if (verified.chainId !== publicChain.id) throw Error("Select Unichain Sepolia to run a rebalance.");
  const pair = await runPair(client, d, verified.verifiedBlockHash);
  const checkEpoch = async () => {
    const epoch = await client.readContract({ address: pair.vaultA, abi: strategyVaultAbi, functionName: "positionEpoch", blockTag: "latest" });
    if (epoch !== expectedEpoch) throw new StaleRunPreviewError();
  };
  await checkEpoch();
  const tx = { account, chain: publicChain, to: d.runner, data: encodeFunctionData({ abi: runAbi, functionName: "rebalance" }) };
  let gas: bigint;
  try {
    await client.simulateContract({ address: d.runner, abi: runAbi, functionName: "rebalance", account });
    gas = withGasMargin(await client.estimateGas({ account, to: tx.to, data: tx.data }));
  } catch (error) {
    await checkEpoch();
    throw error;
  }
  const [selected] = await wallet.getAddresses();
  if (!selected || !isAddressEqual(selected, account) || await wallet.getChainId() !== publicChain.id) {
    throw Error("Your wallet account or network changed. Reconnect before signing.");
  }
  await checkEpoch();
  onWalletRequest?.();
  return wallet.sendTransaction({ ...tx, gas });
}

export async function readConfirmedRun(
  client: PublicClient, receipt: TransactionReceipt, account: Address, d: RunDeployment,
): Promise<ConfirmedRun | null> {
  if (receipt.status !== "success" || !receipt.to || !isAddressEqual(receipt.to, d.runner) ||
      !isAddressEqual(receipt.from, account)) return null;
  const runs = parseEventLogs({ abi: runAbi, eventName: "Rebalanced", logs: receipt.logs.filter(log => isAddressEqual(log.address, d.runner)) });
  const logs = receipt.logs.filter(log => isAddressEqual(log.address, d.clearinghouse));
  const batches = parseEventLogs({ abi: pairClearinghouseAbi, eventName: "BatchSettled", logs });
  const fills = parseEventLogs({ abi: pairClearinghouseAbi, eventName: "VaultSettled", logs });
  if (runs.length !== 1 || batches.length !== 1 || fills.length !== 2) return null;
  const run = runs[0]!.args, batch = batches[0]!.args;
  if (!isAddressEqual(run.caller, account) || batch.batchId !== run.batchId || !isAddressEqual(batch.solver, d.runner) ||
      !batch.crossingEnabled || batch.priceWad !== 10n ** 18n) return null;
  const head = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (head.hash !== receipt.blockHash) throw Error("The chain changed while confirming. Check the receipt again.");
  const pair = await runPair(client, d, receipt.blockHash);
  if (batch.matched0 !== pair.lot || batch.matched1 !== pair.lot) return null;
  const a = fills.find(e => isAddressEqual(e.args.vault, pair.vaultA))?.args;
  const b = fills.find(e => isAddressEqual(e.args.vault, pair.vaultB))?.args;
  if (!a || !b || (a.nonce % 2n === 1n) !== run.vaultASoldToken0) return null;
  // This runner requests a full cross at 1:1 with no solver payment, residual or explicit fee.
  if ([a, b].some(f => f.batchId !== batch.batchId || f.sold !== pair.lot || f.matchedSell !== f.sold ||
      f.matchedBuy !== pair.lot || f.residualSell !== 0n || f.residualBuy !== 0n || f.explicitFeeQuote !== 0n)) return null;
  const symbols = await tokenSymbols(client, pair);
  const [sell, buy] = run.vaultASoldToken0 ? symbols : [symbols[1], symbols[0]];
  return { block: receipt.blockNumber, hash: receipt.transactionHash, batchId: batch.batchId,
    fee: receipt.gasUsed * receipt.effectiveGasPrice, flow: {
      vaultA: vaultLeg(sell, buy, a.sold, a.matchedBuy),
      vaultB: vaultLeg(buy, sell, b.sold, b.matchedBuy),
    } };
}
