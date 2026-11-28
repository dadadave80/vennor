import { encodeAbiParameters, getAbiItem, type Hex, keccak256 } from "viem";
import { strategyVaultAbi } from "./abi";
import { requireValid, validateFields, type ValidationResult, type WireObject } from "./validation";

const policyFields = getAbiItem({ abi: strategyVaultAbi, name: "mandate" }).outputs[0].components;

export type MandateWire = WireObject<typeof policyFields>;

export function validateMandateWire(input: unknown): ValidationResult<MandateWire> {
  return validateFields(input, policyFields);
}

export function encodePolicyHash(policy: MandateWire): Hex {
  const wire = requireValid(validateMandateWire(policy));
  // Mandate is fully static. Tuple fields have the same ABI layout as the top-level parameters.
  const params = policyFields.map(({ type }) => ({ type }));
  return keccak256(
    encodeAbiParameters(
      params,
      policyFields.map(({ name, type }) => type === "int24" ? wire[name] : BigInt(wire[name])),
    ),
  );
}
