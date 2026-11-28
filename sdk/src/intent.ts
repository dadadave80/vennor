import { getAbiItem, getAddress, hashTypedData, type Hex } from "viem";
import { pairClearinghouseAbi } from "./abi";
import {
  isAddress,
  requireValid,
  validateFields,
  type ValidationResult,
  type WireObject,
  type WireValue,
} from "./validation";

const intentFields = getAbiItem({ abi: pairClearinghouseAbi, name: "hashIntent" }).inputs[0].components;

export type Intent = WireObject<typeof intentFields>;
export type RuntimeIntent = {
  [P in (typeof intentFields)[number] as P["name"]]: P["type"] extends `uint${number}` ? bigint
    : WireValue<P>;
};
export type IntentDomain = {
  name: "VennorClearinghouse";
  version: "1";
  chainId: bigint;
  verifyingContract: Hex;
};

export function validateIntentWire(input: unknown): ValidationResult<Intent> {
  const result = validateFields(input, intentFields);
  if (!result.ok) return result;
  const { lower, upper, validAfter, deadline, minPriceWad, maxPriceWad } = result.value;
  const errors = [];
  if (lower >= upper) errors.push({ code: "invalid-range", path: "upper" });
  if (BigInt(deadline) < BigInt(validAfter)) errors.push({ code: "invalid-time-window", path: "deadline" });
  if (minPriceWad === "0" || BigInt(minPriceWad) > BigInt(maxPriceWad)) {
    errors.push({ code: "invalid-price-band", path: "minPriceWad" });
  }
  return errors.length ? { ok: false, errors } : result;
}

export function toRuntimeIntent(intent: Intent): RuntimeIntent {
  const wire = requireValid(validateIntentWire(intent));
  return Object.fromEntries(intentFields.map(({ name, type }) => {
    const value = wire[name];
    if (type.startsWith("uint")) return [name, BigInt(value)];
    if (name === "vault") return [name, getAddress(wire.vault)];
    return [name, value];
  })) as RuntimeIntent;
}

export function intentTypedData(intent: Intent, domain: IntentDomain) {
  if (
    !domain || domain.name !== "VennorClearinghouse" || domain.version !== "1" ||
    typeof domain.chainId !== "bigint" || domain.chainId < 0n || domain.chainId >= (1n << 256n) ||
    !isAddress(domain.verifyingContract) ||
    Reflect.ownKeys(domain).some((key) =>
      !["name", "version", "chainId", "verifyingContract"].includes(String(key))
    )
  ) {
    throw new TypeError("Invalid Vennor signing domain");
  }
  return {
    domain: {
      name: domain.name,
      version: domain.version,
      chainId: domain.chainId,
      verifyingContract: getAddress(domain.verifyingContract),
    },
    types: { Intent: intentFields.map(({ name, type }) => ({ name, type })) },
    primaryType: "Intent",
    message: toRuntimeIntent(intent),
  } as const;
}

export function hashIntent(intent: Intent, domain: IntentDomain): Hex {
  return hashTypedData(intentTypedData(intent, domain));
}
