import { expect, test } from "bun:test";
import {
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  EstimateGasExecutionError,
  ExecutionRevertedError,
  type Hex,
  InsufficientFundsError,
  parseAbi,
  RpcRequestError,
  UserRejectedRequestError,
} from "viem";
import { decodeRevert, errorAbi, errorMessages, friendlyError } from "../lib/errors";
import fixture from "./fixtures/swap-liquidity-exhausted.json";
import quote from "./fixtures/quote-liquidity-exhausted.json";

const exhausted = "This swap is larger than the pool's in-range depth. Try a smaller amount.";
const hook = "0x9e929181cBbEc28CACb3718B2196F552Da392Ac8";
const layers = parseAbi([
  "error ExecutionFailed(uint256 commandIndex, bytes message)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error PoolNotOpen()",
  "error HookCallFailed()",
]);
const wrap = (reason: Hex, details: Hex = "0x") =>
  encodeErrorResult({ abi: layers, errorName: "WrappedError", args: [hook, "0x575e24b4", reason, details] });
const failed = (message: Hex) => encodeErrorResult({ abi: layers, errorName: "ExecutionFailed", args: [0n, message] });
// The node's revert as viem delivers it from client.call and estimateGas on the fork.
const rpcRevert = (data: Hex) =>
  new ExecutionRevertedError({
    cause: new RpcRequestError({ body: {}, url: "http://127.0.0.1", error: { code: 3, message: "execution reverted", data } }),
  });

test("the swap revert captured on the fork decodes to the depth sentence", () => {
  expect(friendlyError({ data: fixture.data })).toEqual({
    message: exhausted,
    detail: "WrappedError(0x9e92…2Ac8) → LiquidityExhausted",
  });
});

test("the captured revert keeps its sentence inside call and estimateGas errors", () => {
  const call = new CallExecutionError(rpcRevert(fixture.data as Hex), { account: hook as never, to: hook });
  const estimate = new EstimateGasExecutionError(rpcRevert(fixture.data as Hex), { account: hook as never, to: hook });
  expect(friendlyError(call).message).toBe(exhausted);
  expect(friendlyError(estimate).message).toBe(exhausted);
});

test("the quoter's revert captured on the fork decodes through simulateContract's error", () => {
  const abi = parseAbi(["function quoteExactInputSingle(bytes)"]);
  const reverted = new ContractFunctionRevertedError({ abi, data: quote.data as Hex, functionName: "quoteExactInputSingle" });
  const error = new ContractFunctionExecutionError(reverted, { abi, args: ["0x"], functionName: "quoteExactInputSingle", contractAddress: hook });
  expect(friendlyError(error)).toEqual({
    message: exhausted,
    detail: "Quoter → WrappedError(0x9e92…2Ac8) → LiquidityExhausted",
  });
});

test("a hook revert inside the router's ExecutionFailed decodes through both layers", () => {
  const pool = encodeErrorResult({ abi: layers, errorName: "PoolNotOpen" });
  expect(friendlyError({ data: failed(wrap(pool)) })).toEqual({
    message: "Trading has not opened on this pair yet.",
    detail: "ExecutionFailed[0] → WrappedError(0x9e92…2Ac8) → PoolNotOpen",
  });
});

test("an empty wrapped reason falls back to the hook's details", () => {
  const details = encodeErrorResult({ abi: layers, errorName: "HookCallFailed" });
  expect(friendlyError({ data: wrap("0x", details) }).message).toBe("The pool hook rejected this swap.");
});

test("router reverts captured on the fork read as quote advice", () => {
  const minimum = "0x8b063d7300000000000000000000000000000000000000000000d3c21bcecceda100000000000000000000000000000000000000000000000000000000038a3d5f351b58";
  expect(friendlyError({ data: minimum }).message).toBe("The price moved past your minimum. Get a new quote.");
  expect(friendlyError({ data: "0x5bf6f916" }).message).toBe("The transaction deadline passed. Get a new quote.");
});

test("every error in the combined ABI has a sentence", () => {
  const names = errorAbi.map((item) => (item as { name: string }).name);
  expect(names).toContain("LiquidityExhausted");
  expect(names.filter((n) => !(n in errorMessages))).toEqual([]);
});

test("faucet cooldown names the next drip time in UTC", () => {
  const data = encodeErrorResult({
    abi: parseAbi(["error DripCooldown(uint64 nextAt)"]),
    errorName: "DripCooldown",
    args: [1_767_225_600n],
  });
  expect(friendlyError({ data }).message).toBe("You already received test tokens. Next drip 2026-01-01 00:00 UTC.");
});

test("wallet codes anywhere on the cause chain map to wallet advice", () => {
  expect(friendlyError({ cause: { cause: { code: 4001 } } }).message).toBe("Request cancelled in your wallet.");
  expect(friendlyError(new UserRejectedRequestError(new Error("denied"))).message).toBe("Request cancelled in your wallet.");
  expect(friendlyError({ cause: { code: -32002 } }).message).toBe("A wallet request is already open. Check your wallet.");
  expect(friendlyError({ code: 4100 }).message).toBe("Wallet locked or this site is not authorized.");
  expect(friendlyError(new InsufficientFundsError())).toEqual({ message: "Not enough ETH for gas.", needsGas: true });
  expect(friendlyError({ message: "replacement transaction underpriced" }).message).toContain("pending transaction");
});

test("messages are one line and malformed or deep reverts fall back without throwing", () => {
  expect(friendlyError(new Error("Invalid deployment\nat line 2"))).toEqual({ message: "Invalid deployment" });
  expect(friendlyError({ data: "0xdeadbeef" })).toEqual({
    message: "The contract rejected this transaction.",
    detail: "0xdeadbeef",
  });
  let deep = encodeErrorResult({ abi: layers, errorName: "PoolNotOpen" });
  for (let i = 0; i < 6; i++) deep = failed(deep);
  const result = friendlyError({ data: deep });
  expect(result.message).toBe("The contract rejected this transaction.");
  expect(result.detail?.endsWith("…")).toBe(true);
  expect(decodeRevert("0x90bfb865").path).toEqual(["0x90bfb865"]);
  const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["bad\nthing"] });
  expect(friendlyError({ data: reason }).message).toBe("The contract rejected this call: bad.");
  const panic = encodeErrorResult({ abi: parseAbi(["error Panic(uint256)"]), errorName: "Panic", args: [0x11n] });
  expect(friendlyError({ data: panic }).message).toBe("The contract stopped on an internal check (panic 0x11).");
  expect(friendlyError(new CallExecutionError(rpcRevert(fixture.data as Hex), { account: hook as never })).message)
    .not.toContain("\n");
});

test("RPC outages and rate limits read as such; the app's own timeouts and relay errors keep their words", async () => {
  const { UnknownRpcError, HttpRequestError, TimeoutError } = await import("viem");
  expect(friendlyError(new UnknownRpcError(new Error("fetch failed"))).message).toBe("The network RPC is not responding. Wait a few seconds, then retry.");
  expect(friendlyError(new HttpRequestError({ url: "https://rpc.example", status: 502 })).message).toBe("The network RPC is not responding. Wait a few seconds, then retry.");
  expect(friendlyError(new TimeoutError({ body: {}, url: "https://rpc.example" })).message).toBe("The network RPC is not responding. Wait a few seconds, then retry.");
  expect(friendlyError(new HttpRequestError({ url: "https://rpc.example", status: 429, details: "Too Many Requests" })).message)
    .toBe("The network RPC is rate-limiting requests. Wait a few seconds, then retry.");
  expect(friendlyError(new Error("The ENS lookup timed out. Try again or paste the 0x address.")).message)
    .toBe("The ENS lookup timed out. Try again or paste the 0x address.");
  expect(friendlyError(new DOMException("The operation was aborted due to timeout", "TimeoutError")).message)
    .toBe("The operation was aborted due to timeout");
  expect(friendlyError(new TypeError("Failed to fetch")).message).toBe("Failed to fetch");
});

test("a revert a wallet wraps as an internal error is never retried as a read", async () => {
  const { transientRead } = await import("../lib/client");
  expect(transientRead({ code: -32603, message: "Internal JSON-RPC error.", data: { code: 3, message: "execution reverted", data: "0x08c379a0" } })).toBe(false);
  expect(transientRead({ code: 3, message: "execution reverted" })).toBe(false);
  expect(transientRead({ code: -32603, message: "Internal JSON-RPC error." })).toBe(true);
  expect(transientRead({ code: 429, message: "Too Many Requests" })).toBe(true);
  expect(transientRead(new TypeError("fetch failed"))).toBe(true);
});
