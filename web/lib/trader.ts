import { strategyVaultAbi, vennorHookAbi, type VerifiedDeployment } from "@vennor/sdk";
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  maxUint128,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  type TransactionReceipt,
} from "viem";
import { currentDeployment, sendWithMargin, type WorkspaceSession } from "./client";

// Uniswap's Unichain Sepolia deployments. Runtime hashes are pinned at block 69,363,671.
export const swapContracts = {
  router: "0xDf38F24fE153761634Be942F9d859f3DBA857E95",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  quoter: "0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f",
} as const;
const runtimeHashes = {
  router: "0x720d9135098a0523fe949d8dcdedb90da7b1c46195b6fe2e888c943c789488b5",
  permit2: "0x6df9d9804d74bce5ad57c8145936ec9cdb3d91a655da68b9b1b1c4ea8e001433",
  quoter: "0xcfaba7039aae01a5dbbdd689ffbd7c3c0ab0447e57001811f098f5484c6efe2c",
};
const manager = "0x00B036B58a818B1BC34d502D3fE730Db729e62AC";
const pool = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)" as const;
const quoterAbi = parseAbi([
  `function quoteExactInputSingle((${pool} poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)`,
]);
const routerAbi = parseAbi(["function execute(bytes commands,bytes[] inputs,uint256 deadline) payable"]);
const permitAbi = parseAbi([
  "function allowance(address user,address token,address spender) view returns (uint160 amount,uint48 expiration,uint48 nonce)",
  "function approve(address token,address spender,uint160 amount,uint48 expiration)",
]);
const params = parseAbiParameters([
  `(${pool} poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,uint256 minHopPriceX36,bytes hookData)`,
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function poolKey(d: VerifiedDeployment) {
  return {
    currency0: d.currencies[0],
    currency1: d.currencies[1],
    fee: d.fee,
    tickSpacing: d.tickSpacing,
    hooks: d.hook,
  };
}
export function swapMinimum(output: bigint) {
  if (output <= 0n || output > maxUint128) throw Error("The quoted output is outside the router’s range.");
  // Round upward so the permitted price movement never exceeds 0.5%, even for one atom.
  return (output * 995n + 999n) / 1000n;
}
export function swapCalldata(
  d: VerifiedDeployment,
  zeroForOne: boolean,
  amountIn: bigint,
  minimum: bigint,
  deadline: bigint,
) {
  if (amountIn <= 0n || amountIn > maxUint128 || minimum <= 0n || minimum > maxUint128) {
    throw Error("Invalid swap limits.");
  }
  const tokenAmount = parseAbiParameters("address,uint256");
  const arguments_ = [
    encodeAbiParameters(params, [{
      poolKey: poolKey(d),
      zeroForOne,
      amountIn,
      amountOutMinimum: minimum,
      minHopPriceX36: 0n,
      hookData: "0x",
    }]),
    encodeAbiParameters(tokenAmount, [d.currencies[zeroForOne ? 0 : 1], amountIn]),
    encodeAbiParameters(tokenAmount, [d.currencies[zeroForOne ? 1 : 0], minimum]),
  ];
  // Router 2.1.2 V4_SWAP: SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL to the caller.
  const actions = encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), ["0x060c0f", arguments_]);
  return encodeFunctionData({
    abi: routerAbi,
    functionName: "execute",
    args: ["0x10", [actions], deadline],
  });
}
export async function traderState(
  { client, deployment: d, account }: WorkspaceSession,
  zeroForOne: boolean,
) {
  if (d.chainId !== 1301 || !same(d.manager, manager)) {
    throw Error("This router is available on Unichain Sepolia.");
  }
  const current = await currentDeployment(client, d);
  const pin = { blockHash: current.verifiedBlockHash, requireCanonical: true } as const;
  const token = d.currencies[zeroForOne ? 0 : 1];
  const [head, mark, gates, balance, allowance, permit, symbols] = await Promise.all([
    client.getBlock({ blockHash: pin.blockHash }),
    client.readContract({ ...pin, address: d.hook, abi: vennorHookAbi, functionName: "mark" }),
    Promise.all(d.vaults.map(async ({ vault, policy }) => {
      const read = { ...pin, address: vault, abi: strategyVaultAbi } as const;
      const [phase, openable] = await Promise.all([
        client.readContract({ ...read, functionName: "phase" }),
        client.readContract({ ...read, functionName: "openable" }),
      ]);
      return { phase, openable, expiry: BigInt(policy.expiry) };
    })),
    client.readContract({
      ...pin,
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account],
    }),
    client.readContract({
      ...pin,
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account, swapContracts.permit2],
    }),
    client.readContract({
      ...pin,
      address: swapContracts.permit2,
      abi: permitAbi,
      functionName: "allowance",
      args: [account, token, swapContracts.router],
    }),
    Promise.all(
      d.currencies.map((address) =>
        client.readContract({ ...pin, address, abi: erc20Abi, functionName: "symbol" })
      ),
    ),
  ]);
  return {
    current,
    head,
    balance,
    allowance,
    permit,
    symbols,
    token,
    trading: mark[3],
    canOpen: gates.some((g) => g.openable) &&
      gates.every((g) => g.phase === 2 || g.openable || (g.phase === 0 && head.timestamp > g.expiry)),
  };
}
type State = Awaited<ReturnType<typeof traderState>>;
async function verifyRouter(ctx: WorkspaceSession, current: VerifiedDeployment) {
  await Promise.all((Object.keys(swapContracts) as Array<keyof typeof swapContracts>).map(async (key) => {
    const code = await ctx.client.getCode({
      address: swapContracts[key],
      blockNumber: current.blockNumber,
    });
    if (!code || keccak256(code) !== runtimeHashes[key]) {
      throw Error(`Unverified ${key} deployment. Reconnect to Unichain Sepolia.`);
    }
  }));
}
export async function traderQuote(ctx: WorkspaceSession, zeroForOne: boolean, amountIn: bigint) {
  if (amountIn <= 0n || amountIn > maxUint128) throw Error("Enter an amount the router can represent.");
  const state = await traderState(ctx, zeroForOne);
  if (!state.trading && !state.canOpen) {
    throw Error("Trading opens after both vaults are ready and the curators consent.");
  }
  await verifyRouter(ctx, state.current);
  const { result: [output] } = await ctx.client.simulateContract({
    address: swapContracts.quoter,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    account: ctx.account,
    blockNumber: state.current.blockNumber,
    args: [{ poolKey: poolKey(state.current), zeroForOne, exactAmount: amountIn, hookData: "0x" }],
  });
  if (
    (await ctx.client.getBlock({ blockNumber: state.current.blockNumber })).hash !==
      state.current.verifiedBlockHash
  ) throw Error("The quote block changed. Quote again.");
  return {
    state,
    amountIn,
    output,
    minimum: swapMinimum(output),
    zeroForOne,
    account: ctx.account,
    deadline: state.head.timestamp + 120n,
  };
}
export type SwapQuote = Awaited<ReturnType<typeof traderQuote>>;
export function approvalStep(state: Pick<State, "allowance" | "permit">, amount: bigint, deadline: bigint) {
  if (state.allowance < amount) return "token";
  if (state.permit[0] < amount || BigInt(state.permit[1]) < deadline) return "permit";
  return "swap";
}
export async function submitSwapStep(
  ctx: WorkspaceSession,
  quote: SwapQuote,
  step: ReturnType<typeof approvalStep>,
  active = () => true,
) {
  if (!same(ctx.account, quote.account) || !same(ctx.deployment.hook, quote.state.current.hook)) {
    throw Error("Wallet or pool changed. Quote again.");
  }
  const fresh = await traderQuote(ctx, quote.zeroForOne, quote.amountIn);
  if (
    (await ctx.client.getBlock({ blockNumber: quote.state.current.blockNumber })).hash !==
      quote.state.current.verifiedBlockHash
  ) throw Error("The reviewed quote block changed. Quote again.");
  if (fresh.state.head.timestamp >= quote.deadline || fresh.output < quote.minimum) {
    throw Error("The reviewed quote expired or moved past your minimum. Quote again.");
  }
  if (fresh.state.balance < quote.amountIn) throw Error("Your input token balance is too low.");
  if (approvalStep(fresh.state, quote.amountIn, quote.deadline) !== step) {
    throw Error("The allowance changed. Refresh your quote.");
  }
  const { wallet, account, client } = ctx;
  const token = fresh.state.token;
  let to: Address = swapContracts.router, data;
  if (step === "token") {
    to = token;
    data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [swapContracts.permit2, quote.amountIn],
    });
  } else if (step === "permit") {
    to = swapContracts.permit2;
    data = encodeFunctionData({
      abi: permitAbi,
      functionName: "approve",
      args: [token, swapContracts.router, quote.amountIn, Number(quote.deadline)],
    });
  } else {
    data = swapCalldata(
      ctx.deployment,
      quote.zeroForOne,
      quote.amountIn,
      quote.minimum,
      quote.deadline,
    );
  }
  await client.call({ account, to, data });
  if (
    !active() || await wallet.getChainId() !== ctx.deployment.chainId ||
    !(await wallet.getAddresses()).some((a) => same(a, account))
  ) throw Error("Wallet changed. Quote again.");
  return sendWithMargin(client, wallet, { account, chain: wallet.chain ?? null, to, data });
}
export function tradeOutcome(
  receipt: TransactionReceipt,
  d: VerifiedDeployment,
  account: Address,
  zeroForOne: boolean,
) {
  const fills = parseEventLogs({
    abi: vennorHookAbi,
    eventName: "OrderFilled",
    logs: receipt.logs.filter((l) => same(l.address, d.hook)),
  });
  const out = d.currencies[zeroForOne ? 1 : 0];
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: "Transfer",
    logs: receipt.logs.filter((l) => same(l.address, out)),
  });
  return {
    received: transfers.filter((t) => same(t.args.to, account)).reduce((v, t) => v + t.args.value, 0n),
    fills: fills.map((f) => ({
      vault: getAddress(f.args.vault),
      sold: f.args.sold,
      bought: f.args.bought,
    })),
  };
}
