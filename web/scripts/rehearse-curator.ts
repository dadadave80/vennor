import { currentDeployment } from "../lib/client";
// Called only by the disposable, funded local Anvil deployment rehearsal.
import { type Address, erc20Abi, type PublicClient, type WalletClient } from "viem";
import { pairClearinghouseAbi, readSettlementReceipt, strategyVaultAbi, withGasMargin } from "@vennor/sdk";
import { localContext } from "../../agents/scripts/local-context";
import {
  approveSolver,
  curatorControl,
  draftIntent,
  executeReviewed,
  managementState,
  reviewInstruction,
  SessionDesk,
  signInstruction,
  solverReview,
} from "../lib/curator";

const [url, file] = process.argv.slice(2);
const { client, wallet, d, solver, mined, testClient, store } = await localContext(url, file, true);
const c: PublicClient = client, w: WalletClient = wallet;
const desk = new SessionDesk();
try {
  const drafts = async (index: 0 | 1, nonce: bigint) => {
    const v = d.vaults[index], snapshot = await managementState(c, await currentDeployment(c, d), v.vault);
    const draft = draftIntent(d, snapshot, nonce);
    // Keep a residual on the base seller so the solver must authorize actual token1 inventory.
    if (index === 1) {
      draft.sellAmount = String(BigInt(draft.sellAmount) / 2n);
      draft.minBuyAmount = String(BigInt(draft.minBuyAmount) / 2n);
    }
    await reviewInstruction(c, d, draft);
    return signInstruction(c, w, v.curator, d, draft, solver, "match");
  };
  const curators = d.vaults.map((v) => v.curator);
  if (curators.includes(solver)) throw Error("solver must differ from curators");
  for (const token of d.currencies) {
    await mined(
      wallet.writeContract({
        address: token,
        abi: erc20Abi,
        account: solver,
        functionName: "approve",
        args: [d.clearinghouse, 0n],
      }),
    );
  }
  const allowances = async (owner: Address) =>
    Promise.all(
      d.currencies.map((address) =>
        c.readContract({ address, abi: erc20Abi, functionName: "allowance", args: [owner, d.clearinghouse] })
      ),
    );
  const curatorBefore = await Promise.all(curators.map(allowances));
  desk.submit(d, await drafts(0, 41n));
  let matchingWait = false;
  try {
    await solverReview(c, d, desk.inbox(d, solver), solver);
  } catch (e) {
    if (e instanceof Error && e.message.includes("Matching window open")) matchingWait = true;
    else throw e;
  }
  if (!matchingWait) throw Error("match-first request did not wait for eligible peer");
  desk.submit(d, await drafts(1, 42n));
  if (desk.inbox(d, curators[0]).length) throw Error("private instruction leaked across solver accounts");
  async function settle(rows: ReturnType<SessionDesk["inbox"]>, mode: "single" | "paired") {
    const quote = await solverReview(c, d, rows, solver);
    const approvals = [];
    for (const [index, f] of quote.funding.entries()) {
      if (f.allowance < f.required) {
        const approval = await mined(approveSolver(c, w, d, solver, quote, index));
        if (approval.from.toLowerCase() !== solver.toLowerCase()) throw Error("approval came from curator");
        approvals.push({
          token: f.address,
          amount: String(f.required),
          transaction: approval.transactionHash,
        });
      }
    }
    const receipt = await mined(executeReviewed(c, w, d, solver, quote));
    const result = await readSettlementReceipt(c, d, receipt.transactionHash);
    if (
      !result.ok || result.value.mode !== mode ||
      result.value.solver.toLowerCase() !== solver.toLowerCase() ||
      receipt.from.toLowerCase() !== solver.toLowerCase()
    ) throw Error("solver receipt mismatch");
    for (const row of rows) desk.remove(row.digest);
    return {
      mode,
      solver,
      transaction: receipt.transactionHash,
      networkFeeWei: String(receipt.gasUsed * receipt.effectiveGasPrice),
      approvals,
      legs: result.value.legs.map((l) => ({
        vault: l.vault,
        nonce: String(l.nonce),
        sold: String(l.sold),
        matchedSell: String(l.matchedSell),
        residualSell: String(l.residualSell),
      })),
      requestDigests: rows.map((r) => r.digest),
    };
  }
  const pair = await settle(desk.inbox(d, solver), "paired");
  if (pair.approvals.length === 0) throw Error("expected funded residual");
  const fund = (await wallet.getAddresses())[4];
  const peer = d.vaults[1],
    shares = await c.readContract({
      address: peer.vault,
      abi: strategyVaultAbi,
      functionName: "balanceOf",
      args: [fund],
    });
  if (shares === 0n) throw Error("missing peer seed shares");
  const peerExit = {
    address: peer.vault,
    abi: strategyVaultAbi,
    account: fund,
    functionName: "exit",
    args: [shares, fund, 0n, 0n],
  } as const;
  await mined(wallet.writeContract({ ...peerExit, gas: withGasMargin(await c.estimateContractGas(peerExit)) }));
  if (await c.readContract({ address: peer.vault, abi: strategyVaultAbi, functionName: "phase" }) !== 2) {
    throw Error("peer did not close");
  }
  await testClient.setNextBlockTimestamp({ timestamp: (await c.getBlock()).timestamp + 65n });
  await testClient.mine({ blocks: 1 });
  const single = await drafts(0, 43n);
  desk.submit(d, single);
  const solo = await settle(desk.inbox(d, solver), "single");
  const after = await Promise.all(curators.map(allowances));
  if (curatorBefore.some((a, i) => a.some((v, n) => v !== after[i][n]))) {
    throw Error("curator allowance changed");
  }
  const cancellation = await mined(curatorControl(c, w, d, curators[0], d.vaults[0].vault, "cancel", 44n));
  if (
    !await c.readContract({
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "nonceUsed",
      args: [d.vaults[0].vault, 44n],
    })
  ) throw Error("cancellation did not consume nonce");
  const pause = await mined(curatorControl(c, w, d, curators[0], d.vaults[0].vault, "pause"));
  console.log(
    JSON.stringify({
      environment: "ephemeral local Anvil",
      curators,
      pair,
      solo,
      peerClosed: true,
      curatorAllowancesUnchanged: true,
      matchingWait,
      cancellation: cancellation.transactionHash,
      pause: pause.transactionHash,
    }),
  );
} finally {
  store.close();
}
