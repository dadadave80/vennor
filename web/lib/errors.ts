import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "@vennor/sdk";
import { type Abi, decodeErrorResult, type Hex, isHex, parseAbi, size } from "viem";
import { formatTimestamp } from "./format";

export type FriendlyError = { message: string; detail?: string; needsGas?: true };

const layers = parseAbi([
  "error ExecutionFailed(uint256 commandIndex, bytes message)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error UnexpectedRevertBytes(bytes revertData)",
]);
const external = parseAbi([
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InvalidSender(address sender)",
  "error ERC20InvalidReceiver(address receiver)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InvalidApprover(address approver)",
  "error ERC20InvalidSpender(address spender)",
  "error NotMinter()",
  "error DripCooldown(uint64 nextAt)",
  "error FaucetEmpty()",
  "error EoaOnly()",
  "error HookCallFailed()",
  "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)",
  "error V4TooMuchRequested(uint256 maxAmountInRequested, uint256 amountRequested)",
  "error AllowanceExpired(uint256 deadline)",
  "error InsufficientAllowance(uint256 amount)",
  "error PoolNotInitialized()",
  "error PriceLimitAlreadyExceeded(uint160 sqrtPriceCurrentX96, uint160 sqrtPriceLimitX96)",
  "error CurrencyNotSettled()",
  "error DeadlinePassed(uint256 deadline)",
  "error TransactionDeadlinePassed()",
]);
/** Every error the app can meet, leaf layer only. */
export const errorAbi: Abi = [...strategyVaultAbi, ...pairClearinghouseAbi, ...vennorHookAbi, ...external]
  .filter((item) => item.type === "error");
const decodeAbi: Abi = [...layers, ...errorAbi];

const tokenAddress = "The token rejected this address.";
export const errorMessages: Record<string, string | ((args: readonly unknown[]) => string)> = {
  AddressEmptyCode: "A contract this call depends on has no code.",
  AddressInsufficientBalance: "The contract does not hold enough ETH for this call.",
  AllowanceExpired: "Your Permit2 approval expired. Approve again.",
  CostLimitExceeded: "This action would exceed the vault's cost budget.",
  CurrencyNotSettled: "The swap did not settle its tokens. Try again.",
  DeadlinePassed: "The transaction deadline passed. Get a new quote.",
  DripCooldown: ([nextAt]) => "You already received test tokens. Next drip " + formatTimestamp(nextAt as bigint) + ".",
  EoaOnly: "The faucet pays regular wallet accounts only. Smart-contract wallets cannot claim.",
  ERC20InsufficientAllowance: "The token allowance is too low. Approve the amount again.",
  ERC20InsufficientBalance: "Your token balance is too low for this amount.",
  ERC20InvalidApprover: tokenAddress,
  ERC20InvalidReceiver: tokenAddress,
  ERC20InvalidSender: tokenAddress,
  ERC20InvalidSpender: tokenAddress,
  ExcessFee: "The fee is above what the curator's intent allows.",
  FailedInnerCall: "A call inside this transaction failed.",
  FaucetEmpty: "The test token faucet is empty. Try again later.",
  FlowActive: "A flow is already open on this vault.",
  HookCallFailed: "The pool hook rejected this swap.",
  HookNotImplemented: "The pool hook does not support this call.",
  HookNotSealed: "The pool hook is not sealed yet, so the vault cannot act.",
  InsufficientAllowance: "Your Permit2 allowance is too low. Approve again.",
  IntentNotLive: "This signed intent is outside its valid time window.",
  InvalidConfiguration: "The vault's configuration does not allow this action.",
  InvalidContext: "The pool hook rejected this liquidity change.",
  InvalidFill: "The fill does not match the signed intent.",
  InvalidIntent: "The signed intent is invalid for this vault.",
  InvalidOrder: "The resting order is invalid.",
  InvalidPair: "This pair is not registered with the clearinghouse.",
  InvalidPool: "The pool hook does not serve this pool.",
  InvalidPrice: "The price is outside the valid range.",
  InvalidRange: "The price range is invalid for this vault.",
  InvalidReference: "The reference price is unavailable or out of bounds.",
  InvalidRegistry: "The pool hook's vault registry rejected this call.",
  InvalidShortString: "The contract rejected a malformed string.",
  InvalidSignature: "The curator signature does not match this intent.",
  InvalidState: "The vault is not in the right phase for this action.",
  InventoryLimitExceeded: "This would push the vault past its inventory limit.",
  LiquidityExhausted: "This swap is larger than the pool's in-range depth. Try a smaller amount.",
  LiquidityOverflow: "The amount is too large for the pool position.",
  ManagementPaused: "Management of this vault is paused.",
  MandateExpired: "This vault's mandate has expired.",
  MinimumNotMet: "The result fell below your minimum. Refresh and try again.",
  MinimumOutput: "The output is below the intent's minimum.",
  NonceAlreadyUsed: "This intent was already used.",
  NotMinter: "Only the deployer can mint this test token.",
  NotPoolManager: "Only the PoolManager may call the pool hook.",
  NotSelf: "The pool hook rejected an external call to an internal function.",
  OpenNotApproved: "The curator has not approved opening yet.",
  PoolNotInitialized: "This pool has not been initialized.",
  PoolNotOpen: "Trading has not opened on this pair yet.",
  PriceLimitAlreadyExceeded: "The pool price is already past this swap's limit.",
  PriceOutsideIntent: "The price is outside the curator's signed band.",
  ReentrancyGuardReentrantCall: "The contract rejected a re-entrant call.",
  ReferenceMismatch: "The reference price changed since this was signed. Refresh and try again.",
  RegistrySealed: "The pool hook's vault registry is already sealed.",
  SafeERC20FailedOperation: "A token transfer failed.",
  StaleEpoch: "The vault's position changed since this was prepared. Refresh and try again.",
  StringTooLong: "The contract rejected a string that is too long.",
  SubscriptionClosed: "Deposits for this vault have closed.",
  TooSoon: "It is too soon for this action. Wait and try again.",
  TransactionDeadlinePassed: "The transaction deadline passed. Get a new quote.",
  Unauthorized: "This account is not allowed to make this call.",
  UnauthorizedVault: "Only the pair's registered vaults may call the pool hook.",
  UnreconciledLoss: "The vault would lose more than its rounding tolerance.",
  UnsupportedTokenBehavior: "The token behaved in a way this contract does not support.",
  V4TooLittleReceived: "The price moved past your minimum. Get a new quote.",
  V4TooMuchRequested: "The swap needs more input than your maximum. Get a new quote.",
  WrongPool: "The pool hook does not serve this pool.",
  ZeroAmount: "Enter an amount greater than zero.",
};

const line = (s: string) => s.split("\n")[0].trim();
const short = (a: string) => a.slice(0, 6) + "…" + a.slice(-4);

type Decoded = { message?: string; path: string[] };
/** Peels router and v4-core wrappers off revert data and names the innermost error. */
export function decodeRevert(data: Hex, depth = 0): Decoded {
  if (depth > 4) return { path: ["…"] };
  let r;
  try {
    r = decodeErrorResult({ abi: decodeAbi, data });
  } catch {
    return { path: [data.slice(0, 10)] };
  }
  const args = (r.args ?? []) as readonly unknown[];
  const inner = (layer: string, next: Hex): Decoded => {
    const d = size(next) >= 4 ? decodeRevert(next, depth + 1) : { path: [] };
    return { message: d.message, path: [layer, ...d.path] };
  };
  if (r.errorName === "ExecutionFailed") return inner("ExecutionFailed[" + args[0] + "]", args[1] as Hex);
  if (r.errorName === "UnexpectedRevertBytes") return inner("Quoter", args[0] as Hex);
  if (r.errorName === "WrappedError") {
    const [target, , reason, details] = args as [string, Hex, Hex, Hex];
    return inner("WrappedError(" + short(target) + ")", size(reason) >= 4 ? reason : details);
  }
  if (r.errorName === "Error") return { message: "The contract rejected this call: " + line(String(args[0])) + ".", path: ["Error"] };
  if (r.errorName === "Panic") {
    const code = "0x" + (args[0] as bigint).toString(16);
    return { message: "The contract stopped on an internal check (panic " + code + ").", path: ["Panic(" + code + ")"] };
  }
  const text = errorMessages[r.errorName];
  return { message: typeof text === "function" ? text(args) : text, path: [r.errorName] };
}

function chain(error: unknown) {
  const nodes: Record<string, unknown>[] = [];
  const queue = [error];
  while (queue.length && nodes.length < 16) {
    const e = queue.shift();
    if (!e || typeof e !== "object" || nodes.includes(e as never)) continue;
    const node = e as Record<string, unknown>;
    nodes.push(node);
    queue.push(node.cause, node.data, node.originalError);
  }
  return nodes;
}
const hexData = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length >= 10;
const text = (n: Record<string, unknown>) => [n.shortMessage, n.details, n.message].filter((s) => typeof s === "string").join(" ");
const walletCodes: Record<number, string> = {
  4001: "Request cancelled in your wallet.",
  [-32002]: "A wallet request is already open. Check your wallet.",
  4100: "Wallet locked or this site is not authorized.",
  4901: "Your wallet is not connected to this network.",
  4902: "This network is not added to your wallet yet.",
};

/** HTTP 429, EIP-1474 "limit exceeded" (-32005) or a provider's rate-limit wording, anywhere in the error's cause chain. */
export function isRateLimit(error: unknown): boolean {
  for (let e = error, depth = 0; e && typeof e === "object" && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    const n = e as { code?: unknown; status?: unknown; message?: unknown; details?: unknown };
    if (n.status === 429 || n.code === 429 || n.code === -32005) return true;
    if ([n.message, n.details].some((t) => typeof t === "string" && /\b429\b|rate[ -]?limit|too many requests/i.test(t))) return true;
  }
  return false;
}

/**
 * A viem RPC call that got no usable answer: the RPC timed out, dropped the connection or replied with an unknown
 * error. Only errors viem raised count, so the app's own timeouts and messages keep their wording.
 */
export function isUnreachable(error: unknown): boolean {
  const nodes = chain(error);
  if (!nodes.some((n) => typeof n.shortMessage === "string" && typeof n.version === "string")) return false;
  return nodes.some((n) =>
    ["UnknownRpcError", "HttpRequestError", "TimeoutError", "SocketClosedError", "WebSocketRequestError"].includes(String(n.name)) ||
    n.code === -1 ||
    /fetch failed|failed to fetch|network ?error|timed? ?out|unknown rpc error|ECONNRESET|ECONNREFUSED|socket hang up/i.test(text(n)));
}

export const rateLimitedMessage = "The network RPC is rate-limiting requests. Wait a few seconds, then retry.";
export const unreachableMessage = "The network RPC is not responding. Wait a few seconds, then retry.";

/** One short sentence for any wallet, RPC or revert error, with the decoded layers as detail. */
export function friendlyError(error: unknown): FriendlyError {
  const nodes = chain(error);
  for (const n of nodes) {
    if (n.name === "UserRejectedRequestError") return { message: walletCodes[4001] };
    if (typeof n.code === "number" && walletCodes[n.code]) return { message: walletCodes[n.code] };
  }
  for (const n of nodes) {
    const t = text(n);
    if (n.name === "InsufficientFundsError" || /insufficient funds/i.test(t)) {
      return { message: "Not enough ETH for gas.", needsGas: true };
    }
    if (/nonce too (low|high)|NonceTooLowError|NonceTooHighError/i.test(t + String(n.name))) {
      return { message: "The wallet's transaction count is out of sync. Wait for pending transactions, then try again." };
    }
    if (/replacement (transaction )?underpriced/i.test(t)) {
      return { message: "A pending transaction from this wallet blocks this one. Speed it up or cancel it in your wallet." };
    }
  }
  for (const n of nodes) {
    const data = hexData(n.raw) ? n.raw : hexData(n.data) ? n.data : undefined;
    if (!data) continue;
    const d = decodeRevert(data);
    return { message: d.message ?? "The contract rejected this transaction.", detail: d.path.join(" → ") };
  }
  if (isRateLimit(error)) return { message: rateLimitedMessage };
  if (isUnreachable(error)) return { message: unreachableMessage };
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    const m = typeof e.shortMessage === "string" ? e.shortMessage : typeof e.message === "string" ? e.message : "";
    if (line(m)) return { message: line(m) };
  }
  return { message: "The wallet request failed." };
}
