import { getAbiItem } from "viem";
import { vennorHookAbi } from "./abi";

// v4 Hooks.Permissions is ordered from the highest address flag to the lowest.
const permissions = getAbiItem({ abi: vennorHookAbi, name: "getHookPermissions" }).outputs[0].components;
const enabled = new Set(["beforeInitialize", "beforeAddLiquidity", "beforeRemoveLiquidity"]);
const mask = permissions.reduce((bits, { name }) => (bits << 1n) | BigInt(enabled.has(name)), 0n);
const allFlags = (1n << BigInt(permissions.length)) - 1n;

export const hookMask = "0x" + mask.toString(16);

export function hasVennorPermissions(address: string) {
  return (BigInt(address) & allFlags) === mask;
}
