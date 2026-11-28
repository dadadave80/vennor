import { workspaceDeployment } from "@/lib/deployment";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const response = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "cache-control": "no-store" } });
  const input = new URL(request.url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(input.hostname)) {
    return response({ error: "Local access required." }, 403);
  }
  const service = process.env.VENNOR_RECEIPT_SERVICE;
  if (!service) return response({ error: "Receipt service is not configured." }, 503);
  try {
    const origin = new URL(service);
    if (
      origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
      origin.username || origin.password
    ) throw Error("Invalid service");
    const read = async (path: string) => {
      const r = await fetch(new URL("/v1/" + path, origin.origin), {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw Error("Index unavailable");
      return r.json();
    };
    const { manifest, sourceRevision } = await workspaceDeployment();
    const identity = await read("deployment");
    if (
      identity.data.chainId !== manifest.chainId || identity.data.anchorHash !== manifest.blockHash ||
      identity.data.buildId !== manifest.buildId ||
      identity.data.clearinghouse.toLowerCase() !== manifest.clearinghouse.toLowerCase() ||
      identity.data.sourceRevision !== sourceRevision
    ) throw Error("Index deployment mismatch");
    const [receipts, decisions] = await Promise.all([read("receipts?limit=30"), read("decisions?limit=30")]);
    return response({ receipts, decisions });
  } catch {
    return response({ error: "The receipt service is unavailable or belongs to another deployment." }, 503);
  }
}
