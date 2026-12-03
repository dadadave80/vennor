import { expect, test } from "bun:test";
import { amountAtoms, assertFreshExit, floorAmount, maxSubscription, previewSubscription, subscriptionBasket } from "../lib/lp";

test("proportional basket rounds both payments upward and never exceeds the entered token amount", () => {
  expect(subscriptionBasket(6n, [10n, 17n], 4n)).toEqual({ max0: 5n, max1: 9n, minShares: 2n });
  expect(() => subscriptionBasket(1n, [10n, 17n], 4n)).toThrow();
});
test("input preserves token decimals without rounding away precision", () => {
  expect(amountAtoms("0.000001", 6)).toBe(1n);
  expect(() => amountAtoms("1.0000001", 6)).toThrow();
  expect(() => amountAtoms("1e5", 18)).toThrow();
  expect(() => amountAtoms("-2", 18)).toThrow();
});
test("max subscription is the largest token0 amount, up to the token0 balance, whose basket fits both balances", () => {
  const assets = [1000n, 2500n] as const, supply = 400n;
  const fits = (a: bigint, b: readonly [bigint, bigint]) => {
    const { max0, max1 } = subscriptionBasket(a, assets, supply);
    return max0 <= b[0] && max1 <= b[1];
  };
  for (const balances of [[10_000n, 10_000n], [10_000n, 100n], [37n, 10_000n], [3n, 10_000n], [0n, 10_000n], [10_000n, 0n]] as const) {
    const max = maxSubscription(balances, assets, supply);
    if (max === 0n) {
      expect(fits((assets[0] + supply - 1n) / supply, balances)).toBe(false);
      continue;
    }
    expect(fits(max, balances)).toBe(true);
    expect(max <= balances[0] || !fits(balances[0], balances)).toBe(true);
    expect(max === balances[0] || !fits(max + 1n, balances)).toBe(true);
  }
  expect(maxSubscription([10_000n, 100n], assets, supply)).toBeLessThan(maxSubscription([10_000n, 10_000n], assets, supply));
  expect(maxSubscription([1n, 1n], assets, supply)).toBe(0n);
  expect(maxSubscription([10n, 10n], assets, 0n)).toBe(0n);
});
test("Max rounds down to six decimals and never above the balance", () => {
  expect(floorAmount(5_000_000_000_000_009_999n, 18)).toBe(5_000_000_000_000_000_000n);
  expect(floorAmount(123n, 18)).toBe(123n);
  expect(floorAmount(1_234_567n, 6)).toBe(1_234_567n);
});
test("disconnected preview prices a basket from the pair snapshot strings", () => {
  const basket = previewSubscription("2", ["10", "17"], "4");
  expect(basket.minShares).toBe(amountAtoms("0.8", 18));
  expect(basket.max0).toBe(amountAtoms("2", 18));
  expect(basket.max1).toBe(amountAtoms("3.4", 18));
  expect(basket.shareBps).toBe(1666);
  expect(() => previewSubscription("2", ["10", "17"], "0")).toThrow("Cohort getting ready.");
  expect(() => previewSubscription("abc", ["10", "17"], "4")).toThrow();
});
test("withdrawal keeps both independently reviewed minimum outputs", () => {
  expect(() => assertFreshExit([5n, 9n], [6n, 8n])).toThrow();
  expect(() => assertFreshExit([5n, 9n], [5n, 10n])).not.toThrow();
});

import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type Hash,
  type PublicClient,
} from "viem";
import { type VerifiedDeployment } from "@vennor/sdk";
import { confirmedLP, recentCollectedFees } from "../lib/lp";
const addr = (n: number) => ("0x" + n.toString(16).padStart(40, "0")) as Address;
const hash = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hash;
test("recent fee collection includes both zero-modification payments and excludes removed principal", async () => {
  const vault = addr(1),
    manager = addr(2),
    tokens = [addr(3), addr(4)],
    tx = hash(10),
    head = { number: 20n, hash: hash(20) };
  const transfer = (index: number, from: Address, amount: bigint, n: number) => ({
    address: tokens[n],
    logIndex: index,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to: vault } }),
    data: encodeAbiParameters([{ type: "uint256" }], [amount]),
  });
  const logs = [transfer(1, manager, 31n, 0), transfer(2, manager, 47n, 1), {
    address: manager,
    logIndex: 3,
    topics: [],
  }, transfer(4, manager, 250000n, 0)];
  const client = {
    getLogs: async () => [{
      args: { liquidityDelta: 0n },
      transactionHash: tx,
      logIndex: 0,
      blockHash: head.hash,
    }],
    getTransaction: async () => ({ to: vault }),
    getTransactionReceipt: async () => ({ status: "success", blockHash: head.hash, logs }),
    getBlock: async () => head,
  } as unknown as PublicClient;
  const deployment = {
    poolId: hash(4),
    manager,
    currencies: tokens,
    clearinghouse: addr(8),
  } as VerifiedDeployment;
  expect(await recentCollectedFees({ client, deployment, account: addr(9), vault }, head)).toEqual([
    31n,
    47n,
  ]);
});
test("confirmation requires canonical successful transaction identity", async () => {
  const r = { status: "success", blockNumber: 20n, blockHash: hash(20), transactionHash: hash(19) };
  const client = (status: string, canonical: Hash) =>
    ({
      waitForTransactionReceipt: async () => ({ ...r, status }),
      getBlock: async () => ({ hash: canonical }),
    }) as unknown as PublicClient;
  await expect(confirmedLP(client("success", hash(22)), r.transactionHash)).rejects.toThrow(
    "confirmation changed",
  );
  await expect(confirmedLP(client("reverted", r.blockHash), r.transactionHash)).rejects.toThrow(
    "reverted",
  );
  expect((await confirmedLP(client("success", r.blockHash), r.transactionHash)).transactionHash).toBe(
    r.transactionHash,
  );
});

test("only a gas repricing can confirm the original wallet action under another hash", async () => {
  const requested = hash(11), replacement = hash(12), canonical = hash(20);
  const walletResult = (reason: string) => ({
    waitForTransactionReceipt: async (options: { onReplaced: (value: unknown) => void }) => {
      options.onReplaced({ reason, transaction: { hash: replacement } });
      return { status: "success", blockNumber: 20n, blockHash: canonical, transactionHash: replacement };
    },
    getBlock: async () => ({ hash: canonical }),
  }) as unknown as PublicClient;
  expect((await confirmedLP(walletResult("repriced"), requested)).transactionHash).toBe(replacement);
  await expect(confirmedLP(walletResult("cancelled"), requested)).rejects.toThrow("cancelled or replaced");
  await expect(confirmedLP(walletResult("replaced"), requested)).rejects.toThrow("cancelled or replaced");
});

import { readLP, sendLP } from "../lib/lp";
import { type WalletClient } from "viem";

test("same-chain block replacement prevents reads and prevents a wallet write after successful simulation", async () => {
  const anchor = { number: 10n, hash: hash(10), timestamp: 100n },
    head = { number: 20n, hash: hash(20), timestamp: 200n };
  const vault = addr(1),
    account = addr(2),
    deployment = {
      chainId: 31337,
      blockNumber: 10n,
      verifiedBlockHash: anchor.hash,
      vaults: [{ vault, policy: { depositClose: "900", expiry: "1000", oracleMaxAge: "100" } }],
      currencies: [addr(3), addr(4)],
      oracle: addr(5),
    } as unknown as VerifiedDeployment;
  let orphaned = true, reads = 0, writes = 0;
  const client = {
    getChainId: async () => 31337,
    getBlock: async (q: { blockNumber?: bigint }) =>
      q.blockNumber === anchor.number ? { ...anchor, hash: orphaned ? hash(11) : anchor.hash } : head,
    readContract: async (q: { functionName: string }) => {
      reads++;
      const replies: Record<string, unknown> = {
        phase: 0,
        totalSupply: 10n,
        balanceOf: 100n,
        totalAssets: [100n, 200n],
        position: { liquidity: 0n },
        remainingBudgetQuote: 10n,
        managementPaused: false,
        positionEpoch: 0n,
        read: [1n, 0, 200n],
        allowance: 0n,
        symbol: "USD",
      };
      return replies[q.functionName];
    },
    simulateContract: async () => {
      orphaned = true;
      return { request: {}, result: true };
    },
  } as unknown as PublicClient;
  const wallet = {
    getChainId: async () => 31337,
    getAddresses: async () => [account],
    writeContract: async () => {
      writes++;
      return hash(22);
    },
  } as unknown as WalletClient;
  const ctx = { client, deployment, vault, account, wallet };
  await expect(readLP(ctx)).rejects.toThrow("verified chain changed");
  expect(reads).toBe(0);
  orphaned = false;
  await expect(
    sendLP(ctx, { kind: "approve", index: 0, basket: { max0: 10n, max1: 20n, minShares: 1n } }),
  ).rejects.toThrow("verified chain changed");
  expect(reads).toBeGreaterThan(0);
  expect(writes).toBe(0);
});
