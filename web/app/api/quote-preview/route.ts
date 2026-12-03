import { createPublicClient, http } from "viem";
import { workspaceDeployment } from "@/lib/deployment";
import { readRpcUrl } from "@/lib/pair-observer";
import { quotePreview } from "@/lib/trader";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  try {
    const { manifest } = await workspaceDeployment();
    const client = createPublicClient({
      cacheTime: 0,
      transport: http(readRpcUrl(manifest.chainId), { timeout: 8000, retryCount: 1, retryDelay: 350 }),
    });
    const { status, body } = await quotePreview(client, manifest, params.get("sell"), params.get("amount"));
    return Response.json(body, {
      status,
      headers: {
        "cache-control": status === 200 ? "public, max-age=0, s-maxage=10, must-revalidate" : "no-store",
      },
    });
  } catch {
    // Provider errors may include the operator's private RPC URL.
    return Response.json(
      { error: "The quote preview is unavailable. Try again in a moment." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
