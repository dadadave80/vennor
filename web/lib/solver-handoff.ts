import type { ExternalRfq } from "@vennor/sdk";

export const inviteId = /^[0-9a-f]{48}$/;
const inlineLimit = 32_768;
// Four 32 KiB ERC-1271 proofs are hex-encoded in a complete settlement packet.
const fileLimit = 320 * 1024;

export function solverInvitation(origin: string, vault: "A" | "B", request: ExternalRfq, room?: string) {
  const url = new URL("/workspace", origin);
  url.searchParams.set("role", "solver");
  url.searchParams.set("vault", vault);
  if (room) {
    if (!inviteId.test(room)) throw Error("Invalid relay invitation.");
    url.hash = "invite=" + room;
  } else {
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    if (bytes.length > inlineLimit) return "";
    const data = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    url.hash = "rfq=" + data;
  }
  return url.href;
}

export function readSolverInvitation(hash: string): { room: string } | { request: unknown } | undefined {
  if (hash.startsWith("#invite=")) {
    const room = hash.slice(8);
    if (!inviteId.test(room)) throw Error("The relay invitation is incomplete.");
    return { room };
  }
  if (!hash.startsWith("#rfq=")) return;
  const raw = hash.slice(5);
  if (!raw || raw.length > Math.ceil(4 * inlineLimit / 3) || !/^[a-zA-Z0-9_-]+$/.test(raw)) {
    throw Error("The request link is incomplete. Open the original link or import its JSON file.");
  }
  try {
    const binary = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
    return { request: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, ch => ch.charCodeAt(0)))) };
  } catch {
    throw Error("The request link is incomplete. Open the original link or import its JSON file.");
  }
}

export async function readHandoffFile(file: File): Promise<unknown> {
  if (file.size > fileLimit) throw Error("Choose a Vennor JSON file of 320 KiB or less.");
  try {
    return JSON.parse(await file.text());
  } catch {
    throw Error("Choose a valid Vennor JSON file.");
  }
}

export function downloadHandoff(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "vennor-" + name + ".json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
