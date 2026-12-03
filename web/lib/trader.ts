import { strategyVaultAbi, vennorHookAbi, type VerifiedDeployment } from "@vennor/sdk";
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBigInt,
  keccak256,
  maxUint128,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  type PublicClient,
  type TransactionReceipt,
  toHex,
} from "viem";
import { poolManager, runtimeHashes, swapContracts } from "./chain";
import { currentDeployment, sendWithMargin, type WorkspaceSession } from "./client";
import { friendlyError } from "./errors";
import { fullAmount } from "./format";
import { amountAtoms } from "./lp";

export { swapContracts } from "./chain";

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
const managerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const tradingClosed = "Trading not yet opened by the operator.";
/** The quote or approval no longer matches the chain, so the reviewed quote must be replaced. */
export class StaleQuoteError extends Error {
  override name = "StaleQuoteError";
}
type PoolIdentity = Pick<VerifiedDeployment, "hook" | "currencies" | "fee" | "tickSpacing">;
function poolKey(d: PoolIdentity) {
  return {
    currency0: d.currencies[0],
    currency1: d.currencies[1],
    fee: d.fee,
    tickSpacing: d.tickSpacing,
    hooks: d.hook,
  };
}
/** PoolManager storage slot of the pool's in-range liquidity (Pools mapping at slot 6, liquidity at offset 3). */
export function poolLiquiditySlot(d: PoolIdentity) {
  const id = keccak256(
    encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
      d.currencies[0],
      d.currencies[1],
      d.fee,
      d.tickSpacing,
      d.hook,
    ]),
  );
  const base = hexToBigInt(keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n])));
  return toHex(base + 3n, { size: 32 });
}
/** Validates a typed sell amount; the problem is a sentence for the field. */
export function parseSwapAmount(text: string, decimals: number): { atoms: bigint } | { problem: string } {
  const value = text.trim();
  if (/^0*(\.0*)?$/.test(value) && /\d/.test(value)) return { problem: "Enter an amount greater than zero." };
  try {
    return { atoms: amountAtoms(value, decimals) };
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (/precision/.test(message)) {
      return { problem: decimals === 0 ? "This token has no decimal places." : `Use at most ${decimals} decimal places.` };
    }
    return { problem: message || "Enter a positive decimal amount." };
  }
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
  if (d.chainId !== 1301 || !same(d.manager, poolManager)) {
    throw Error("This router is available on Unichain Sepolia.");
  }
  const current = await currentDeployment(client, d);
  const pin = { blockHash: current.verifiedBlockHash, requireCanonical: true } as const;
  const token = d.currencies[zeroForOne ? 0 : 1];
  const [head, mark, gates, balance, allowance, permit, symbols, liquidity] = await Promise.all([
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
    client.readContract({
      ...pin,
      address: poolManager,
      abi: managerAbi,
      functionName: "extsload",
      args: [poolLiquiditySlot(d)],
    }).then(hexToBigInt),
  ]);
  return {
    current,
    head,
    balance,
    allowance,
    permit,
    symbols,
    liquidity,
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
  // A sale a thousandth the size prices the pool's marginal rate, so the review can show price impact.
  const referenceIn = amountIn / 1000n;
  const reference = referenceIn > 0n
    ? await ctx.client.simulateContract({
      address: swapContracts.quoter,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      account: ctx.account,
      blockNumber: state.current.blockNumber,
      args: [{ poolKey: poolKey(state.current), zeroForOne, exactAmount: referenceIn, hookData: "0x" }],
    }).then(({ result: [out] }) => ({ amountIn: referenceIn, output: out }), () => undefined)
    : undefined;
  if (
    (await ctx.client.getBlock({ blockNumber: state.current.blockNumber })).hash !==
      state.current.verifiedBlockHash
  ) throw new StaleQuoteError("The quote block changed. Quote again.");
  return {
    state,
    amountIn,
    output,
    reference,
    minimum: swapMinimum(output),
    zeroForOne,
    account: ctx.account,
    deadline: state.head.timestamp + 120n,
  };
}
export type SwapQuote = Awaited<ReturnType<typeof traderQuote>>;

/** Output per whole input token, in output atoms. */
export function swapRate(amountIn: bigint, output: bigint, inDecimals: number) {
  return amountIn === 0n ? 0n : output * 10n ** BigInt(inDecimals) / amountIn;
}

/** How far this quote's rate falls below the pool's marginal rate, in basis points; undefined without a reference. */
export function priceImpactBps(quote: { amountIn: bigint; output: bigint; reference?: { amountIn: bigint; output: bigint } }) {
  const ref = quote.reference;
  if (!ref || ref.output === 0n || quote.amountIn === 0n) return undefined;
  const marginal = ref.output * quote.amountIn, actual = quote.output * ref.amountIn;
  return actual >= marginal ? 0n : (marginal - actual) * 10_000n / marginal;
}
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
    throw new StaleQuoteError("Wallet or pool changed. Quote again.");
  }
  const fresh = await traderQuote(ctx, quote.zeroForOne, quote.amountIn);
  if (
    (await ctx.client.getBlock({ blockNumber: quote.state.current.blockNumber })).hash !==
      quote.state.current.verifiedBlockHash
  ) throw new StaleQuoteError("The reviewed quote block changed. Quote again.");
  if (fresh.state.head.timestamp >= quote.deadline || fresh.output < quote.minimum) {
    throw new StaleQuoteError("The reviewed quote expired or moved past your minimum. Quote again.");
  }
  if (fresh.state.balance < quote.amountIn) throw Error("Your input token balance is too low.");
  if (approvalStep(fresh.state, quote.amountIn, quote.deadline) !== step) {
    throw new StaleQuoteError("The allowance changed. Refresh your quote.");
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
  ) throw new StaleQuoteError("Wallet changed. Quote again.");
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

export type QuotePreview = { amountOut: string; symbolIn: string; symbolOut: string; blockNumber: string };
const previewLimit = 1_000_000n;
/** A wallet-free quote for the public pair. Domain failures answer 200 with an error; invalid input answers 400. */
export async function quotePreview(
  client: Pick<PublicClient, "getBlock" | "readContract" | "simulateContract">,
  d: Pick<VerifiedDeployment, "hook" | "currencies" | "decimals" | "fee" | "tickSpacing">,
  sell: string | null,
  amount: string | null,
): Promise<{ status: number; body: QuotePreview | { error: string } }> {
  if (sell !== "0" && sell !== "1") return { status: 400, body: { error: "Choose which token to sell." } };
  const zeroForOne = sell === "0";
  const [inIndex, outIndex] = zeroForOne ? [0, 1] : [1, 0];
  const parsed = parseSwapAmount(amount ?? "", d.decimals[inIndex]);
  if ("problem" in parsed) return { status: 400, body: { error: parsed.problem } };
  const { atoms } = parsed;
  if (atoms > previewLimit * 10n ** BigInt(d.decimals[inIndex]) || atoms > maxUint128) {
    return { status: 400, body: { error: "Previews are limited to 1,000,000 tokens." } };
  }
  const { number: blockNumber } = await client.getBlock({ blockTag: "latest" });
  const mark = await client.readContract({
    address: d.hook,
    abi: vennorHookAbi,
    functionName: "mark",
    blockNumber,
  });
  if (!mark[3]) return { status: 200, body: { error: tradingClosed } };
  const [symbolIn, symbolOut] = await Promise.all([inIndex, outIndex].map((i) =>
    client.readContract({ address: d.currencies[i], abi: erc20Abi, functionName: "symbol", blockNumber })
  ));
  try {
    const { result: [output] } = await client.simulateContract({
      address: swapContracts.quoter,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      blockNumber,
      args: [{ poolKey: poolKey(d), zeroForOne, exactAmount: atoms, hookData: "0x" }],
    });
    return {
      status: 200,
      body: {
        amountOut: fullAmount(output, d.decimals[outIndex]),
        symbolIn,
        symbolOut,
        blockNumber: String(blockNumber),
      },
    };
  } catch (e) {
    const f = friendlyError(e);
    if (f.detail) return { status: 200, body: { error: f.message } };
    throw e;
  }
}
