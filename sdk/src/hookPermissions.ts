import { getAbiItem } from "viem";
import { vennorHookAbi } from "./abi";

// v4 Hooks.Permissions is ordered from the highest address flag to the lowest.
const permissions = getAbiItem({ abi: vennorHookAbi, name: "getHookPermissions" }).outputs[0].components;
const enabled = new Set([
  "beforeInitialize",
  "beforeAddLiquidity",
  "beforeRemoveLiquidity",
  "beforeSwap",
  "afterSwap",
  "beforeSwapReturnDelta",
]);
const mask = permissions.reduce((bits, { name }) => (bits << 1n) | BigInt(enabled.has(name)), 0n);
const allFlags = (1n << BigInt(permissions.length)) - 1n;

export const hookMask = "0x" + mask.toString(16);
/** The hook address bits of the frozen research records, mined before the hook gained its swap callbacks. */
export const legacyHookMask = 0x2a00n;

export function hasVennorPermissions(address: string, mask: bigint | string = hookMask) {
  return (BigInt(address) & allFlags) === BigInt(mask);
}
