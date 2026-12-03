import { cachedPairSnapshot } from "@/lib/pair-observer";
import { pairKey } from "@/lib/workspace-roles";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };
const notFound = (error: string) => Response.json({ error }, { status: 404, headers: noStore });

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const requested = params.get("pair");
  const key = requested === null ? "trading" : pairKey(requested);
  if (!key) return notFound("Unknown pair.");
  const bust = params.has("t");
  let snapshot;
  try {
    snapshot = await cachedPairSnapshot(key, bust);
  } catch {
    // Provider errors may include the operator's private RPC URL.
    return Response.json(
      { error: "Current chain state could not be verified. Refresh to try again." },
      { status: 503, headers: noStore },
    );
  }
  if (!snapshot) return notFound("No open cohort is configured.");
  return Response.json(snapshot, {
    headers: snapshot.stale || bust
      ? noStore
      // Browsers poll for fresh state, so only the CDN may serve a recent copy. A browser that honoured
      // stale-while-revalidate would hand the poller an old snapshot and leave a background revalidation to be aborted.
      : { ...noStore, "cdn-cache-control": "public, s-maxage=10, stale-while-revalidate=30" },
  });
}
