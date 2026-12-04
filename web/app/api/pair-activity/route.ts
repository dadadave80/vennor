import { type Address, getAddress, isAddress, isAddressEqual } from "viem";
import { workspaceDeployment } from "@/lib/deployment";
import { type PairActivity, pairActivity } from "@/lib/pair-activity";
import { readClient } from "@/lib/pair-observer";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };
const ttlMs = 30_000;
type Activity = PairActivity & { decimals: readonly [number, number]; publicNetwork: boolean };
let cached: { at: number; value: Activity } | undefined;
let inflight: Promise<Activity> | undefined;

async function readActivity(): Promise<Activity> {
  const config = await workspaceDeployment();
  const { hook, clearinghouse, vaults, decimals } = config.manifest;
  const contracts = { hook, clearinghouse, vaults: vaults.map((v) => v.vault) };
  const activity = await pairActivity(contracts, readClient(config), config.publicNetwork);
  return { ...activity, decimals: [decimals[0], decimals[1]], publicNetwork: config.publicNetwork };
}

/** Trading-pair activity, optionally narrowed to one of its vaults (?vault=). Any other address is refused. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const requested = params.get("vault");
  const bust = params.has("t");
  let vault: Address | undefined;
  if (requested !== null) {
    const { manifest } = await workspaceDeployment();
    vault = isAddress(requested) ? manifest.vaults.map((v) => v.vault).find((v) => isAddressEqual(v, getAddress(requested))) : undefined;
    if (!vault) return Response.json({ error: "Unknown vault." }, { status: 404, headers: noStore });
  }
  let activity: Activity;
  try {
    if (!bust && cached && Date.now() - cached.at < ttlMs) activity = cached.value;
    else {
      inflight ??= readActivity().finally(() => {
        inflight = undefined;
      });
      activity = await inflight;
      cached = { at: Date.now(), value: activity };
    }
  } catch {
    return Response.json(
      { error: "Recent activity could not be read. Try again shortly." },
      { status: 503, headers: noStore },
    );
  }
  const rows = vault ? activity.rows.filter((r) => !r.vault || isAddressEqual(r.vault, vault)) : activity.rows;
  return Response.json({ ...activity, rows }, {
    headers: bust ? noStore : { ...noStore, "cdn-cache-control": "public, s-maxage=30, stale-while-revalidate=120" },
  });
}
