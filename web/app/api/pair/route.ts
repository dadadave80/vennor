import { publicPairSnapshot } from "@/lib/pair-observer";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const snapshot = await publicPairSnapshot();
    return Response.json(snapshot, {
      headers: { "cache-control": "public, max-age=0, s-maxage=10, must-revalidate" },
    });
  } catch {
    // Provider errors may include the operator's private RPC URL.
    return Response.json(
      { error: "Current chain state could not be verified. Refresh to try again." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
