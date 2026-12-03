import { workspaceDeployment } from "@/lib/deployment";
import { readClient } from "@/lib/pair-observer";
import { readRunPreview } from "@/lib/workspace-run";
import { workspaceRunDeployment } from "@/lib/workspace-run-deployment";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [network, pair] = await Promise.all([workspaceDeployment(), workspaceRunDeployment()]);
    if (!pair) throw Error("Missing workspace pair");
    const preview = await readRunPreview(readClient(network), pair);
    return new Response(JSON.stringify(preview, (_, v) => typeof v === "bigint" ? v.toString() : v), {
      headers: { "content-type": "application/json", "cache-control": "no-store", "cdn-cache-control": "public, s-maxage=5" },
    });
  } catch {
    return Response.json({ error: "The vault preview is unavailable." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
