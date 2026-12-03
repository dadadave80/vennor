import { SiteFooter } from "@/components/site-footer";
import { Workspace } from "@/components/workspace";
import { RunRebalance } from "@/components/run-rebalance";
import { workspaceRunDeployment } from "@/lib/workspace-run-deployment";
import { cohortDeployment, workspaceDeployment } from "@/lib/deployment";
import { pairKey, workspaceRole, workspaceRoles } from "@/lib/workspace-roles";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Live pair",
  description: "Connect a wallet to subscribe to, trade against and watch the two Vennor vaults on Unichain Sepolia, with every address and transaction linked to the explorer.",
  alternates: { canonical: "/workspace" },
  openGraph: {
    title: "Live pair · Vennor", url: "/workspace", siteName: "Vennor", type: "website",
    description: "Connect a wallet to subscribe to, trade against and watch the two Vennor vaults on Unichain Sepolia, with every address and transaction linked to the explorer.",
    images: [{ url: "/brand/vennor-share.jpg", width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." }],
  },
};
export default async function WorkspacePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [trading, cohort] = await Promise.all([
    workspaceDeployment().catch(() => null),
    cohortDeployment().catch(() => undefined),
  ]);
  const params = await searchParams;
  const knownRole = typeof params.role === "string" && Object.hasOwn(workspaceRoles, params.role);
  const pair = pairKey(params.pair);
  const openApp = !knownRole && !pair && params.vault !== "A" && params.vault !== "B";
  const showComparison = openApp && params.view === "compare";
  if (openApp && !showComparison) return <>
    <RunRebalance configuration={trading} deployment={await workspaceRunDeployment().catch(() => null)} />
    <SiteFooter />
  </>;
  return <>
    <Workspace
      key={[showComparison, params.role, pair, params.vault].join("/")}
      configurations={{ trading, cohort }}
      showComparison={showComparison}
      initialRole={showComparison ? "trader" : workspaceRole(params.role)}
      initialVault={params.vault === "B" ? 1 : 0}
      initialPair={pair ?? (knownRole ? undefined : "trading")}
      receiptService={!!process.env.VENNOR_RECEIPT_SERVICE}
    />
    <SiteFooter />
  </>;
}
