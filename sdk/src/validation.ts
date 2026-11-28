export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: { code: string; path: string }[] };

export function isUint(value: unknown, bits = 256): value is string {
  return typeof value === "string" && value.length <= 78 && /^(0|[1-9][0-9]*)$/.test(value) &&
    BigInt(value) < (1n << BigInt(bits));
}

export function isInt24(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= -(2 ** 23) && value < 2 ** 23;
}

export function isAddress(value: unknown): value is `0x${string}` {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

export function isHash(value: unknown): value is `0x${string}` {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

type Field = { name: string; type: "address" | "bytes32" | "int24" | "bool" | `uint${number}` };
export type WireValue<T extends Field> = T["type"] extends "address" | "bytes32" ? `0x${string}`
  : T["type"] extends "int24" ? number
  : T["type"] extends "bool" ? boolean
  : string;
export type WireObject<F extends readonly Field[]> = { [P in F[number] as P["name"]]: WireValue<P> };

export function validateFields<F extends readonly Field[]>(
  input: unknown,
  fields: F,
): ValidationResult<WireObject<F>> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: [{ code: "expected-object", path: "$" }] };
  }
  const errors: { code: string; path: string }[] = [];
  const validated: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(input)) {
    if (!fields.some((field) => field.name === key)) {
      errors.push({ code: "unknown-field", path: String(key) });
    }
  }
  for (const { name, type } of fields) {
    const property = Object.getOwnPropertyDescriptor(input, name);
    if (!property || !("value" in property)) {
      errors.push({ code: "required-field", path: name });
      continue;
    }
    const value: unknown = property.value;
    let valid: boolean;
    switch (type) {
      case "address":
        valid = isAddress(value);
        break;
      case "bytes32":
        valid = isHash(value);
        break;
      case "bool":
        valid = typeof value === "boolean";
        break;
      case "int24":
        valid = isInt24(value);
        break;
      default:
        valid = isUint(value, Number(type.slice(4)));
    }
    if (valid) validated[name] = value;
    else errors.push({ code: `invalid-${type}`, path: name });
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: validated as WireObject<F> };
}

export function requireValid<T>(result: ValidationResult<T>): T {
  if (!result.ok) throw new TypeError(result.errors.map((error) => `${error.path} ${error.code}`).join(", "));
  return result.value;
}
