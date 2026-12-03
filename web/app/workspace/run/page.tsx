import { notFound } from "next/navigation";
import { RunRebalance } from "@/components/run-rebalance";
import { SiteFooter } from "@/components/site-footer";
import { workspaceDeployment } from "@/lib/deployment";
import { workspaceRunDeployment } from "@/lib/workspace-run-deployment";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Run a rebalance",
  description: "Rebalance a dedicated two-vault demo at a fixed 1:1 test rate on Unichain Sepolia.",
  alternates: { canonical: "/workspace/run" },
};

export default async function RunPage() {
  const deployment = await workspaceRunDeployment().catch(() => null);
  if (!deployment) notFound();
  const configuration = await workspaceDeployment().catch(() => null);
  return <>
    <RunRebalance configuration={configuration} deployment={deployment} />
    <SiteFooter />
  </>;
}
