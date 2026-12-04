import { getAddress, isAddress } from "viem";
import { workspaceDeployment } from "@/lib/deployment";
import { readClient } from "@/lib/pair-observer";
import { readSubgraphConfig, subgraphRuns } from "@/lib/subgraph";
import { explorerRuns, parseHistoryCursor, type RunsPage } from "@/lib/workspace-history";
import { workspaceRunDeployment } from "@/lib/workspace-run-deployment";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const caller = params.get("caller");
  let before;
  try {
    if (!caller || !isAddress(caller) || params.getAll("caller").length !== 1 || params.getAll("cursor").length > 1 ||
        [...params.keys()].some(k => k !== "caller" && k !== "cursor")) throw Error();
    before = parseHistoryCursor(params.get("cursor"));
  } catch {
    return Response.json({ error: "Invalid caller or history cursor." }, { status: 400, headers });
  }
  try {
    const network = await workspaceDeployment();
    if (!network.publicNetwork || network.manifest.chainId !== 1301) throw Error();
    const deployment = await workspaceRunDeployment();
    if (!deployment) throw Error();
    const account = getAddress(caller), rpc = readClient(network);
    let page: RunsPage | undefined;
    try {
      const graph = readSubgraphConfig();
      if (graph) page = await subgraphRuns(account, before, deployment, rpc, graph);
    } catch {
      // The explorer remains available through index failures or a partial configuration.
    }
    return Response.json(page ?? await explorerRuns(account, before, deployment.runner, rpc), { headers });
  } catch {
    return Response.json({ error: "Workspace history is unavailable. Try again shortly." }, { status: 503, headers });
  }
}
