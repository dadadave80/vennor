import { Workspace } from "@/components/workspace";
import { workspaceDeployment } from "@/lib/deployment";

export const dynamic = "force-dynamic";
export const metadata = { title: "Vault workspace · Vennor" };
export default async function WorkspacePage() {
  const configuration = await workspaceDeployment().catch(() => null);
  return <Workspace configuration={configuration} />;
}
