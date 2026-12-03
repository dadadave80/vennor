import { SiteFooter } from "@/components/site-footer";
import { Workspace } from "@/components/workspace";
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
  // An unrecognised role (a typo or a stale link) lands where a bare /workspace does.
  const knownRole = typeof params.role === "string" && Object.hasOwn(workspaceRoles, params.role);
  return <>
    <Workspace
      configurations={{ trading, cohort }}
      initialRole={workspaceRole(params.role)}
      initialVault={params.vault === "B" ? 1 : 0}
      // A bare /workspace is the live trading pair every link to it promises; only an explicit ?role=lp may move to the cohort.
      initialPair={pairKey(params.pair) ?? (knownRole ? undefined : "trading")}
      receiptService={!!process.env.VENNOR_RECEIPT_SERVICE}
    />
    <SiteFooter />
  </>;
}
