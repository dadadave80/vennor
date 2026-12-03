import { workspaceDeployment } from "@/lib/deployment";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };

/** The served trading pair's hook and whether it is on the public explorer. Reads the manifest only, never the RPC. */
export async function GET() {
  try {
    const config = await workspaceDeployment();
    return Response.json(
      { hook: config.manifest.hook, publicNetwork: config.publicNetwork, environment: config.environment },
      { headers: noStore },
    );
  } catch {
    return Response.json({ error: "Deployment unavailable." }, { status: 503, headers: noStore });
  }
}
