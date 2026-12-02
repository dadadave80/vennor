import { Workspace } from "@/components/workspace";
import { workspaceDeployment } from "@/lib/deployment";
import { workspaceRole } from "@/lib/workspace-roles";

export const dynamic = "force-dynamic";
export const metadata = { title: "Vault workspace · Vennor" };
export default async function WorkspacePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const configuration = await workspaceDeployment().catch(() => null);
  const params = await searchParams;
  return <Workspace configuration={configuration} initialRole={workspaceRole(params.role)} initialVault={params.vault === "B" ? 1 : 0} />;
}
