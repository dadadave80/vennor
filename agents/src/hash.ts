import { createHash } from "node:crypto";
import type { Hash } from "@vennor/sdk";

/** Deterministic SHA-256 of plain JSON with sorted object keys. Never drop unsupported values. */
export function hashRecord(value: unknown): Hash {
  function canonical(v: unknown): string {
    if (
      v === null || typeof v === "string" || typeof v === "boolean" ||
      (typeof v === "number" && Number.isSafeInteger(v))
    ) return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + Array.from(v, canonical).join(",") + "]";
    if (
      typeof v !== "object" ||
      (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
    ) {
      throw new TypeError("Expected plain JSON");
    }
    const keys = Reflect.ownKeys(v);
    if (keys.some((k) => typeof k !== "string")) throw new TypeError("Expected JSON keys");
    return "{" + (keys as string[]).sort().map((k) => {
      const property = Object.getOwnPropertyDescriptor(v, k)!;
      if (!property.enumerable || !("value" in property)) throw new TypeError("Expected JSON data fields");
      return JSON.stringify(k) + ":" + canonical(property.value);
    }).join(",") + "}";
  }
  return ("0x" + createHash("sha256").update(canonical(value)).digest("hex")) as Hash;
}
