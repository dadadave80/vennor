// Server-only configuration. The operator selects the manifest, never a browser query parameter.
import { readFile } from "node:fs/promises";
import { validateDeploymentManifest } from "@vennor/sdk";
import bundled from "../../deployments/1301/flow-workspace.json";

export async function workspaceDeployment() {
  const path = process.env.VENNOR_WEB_DEPLOYMENT;
  const raw = path ? JSON.parse(await readFile(path, "utf8")) : bundled;
  const parsed = validateDeploymentManifest(raw);
  if (!parsed.ok || typeof raw.sourceRevision !== "string" || !/^[a-f0-9]{40}$/i.test(raw.sourceRevision)) {
    throw Error("Invalid deployment manifest");
  }
  return {
    manifest: { ...parsed.value, hookMask: raw.hookMask as string, eip712Domain: raw.eip712Domain as unknown[] },
    sourceRevision: raw.sourceRevision as string,
    publicNetwork: !path && parsed.value.chainId === 1301,
    environment: typeof raw.environment === "string" ? raw.environment : "Operator-selected deployment",
  };
}
export type WorkspaceDeployment = Awaited<ReturnType<typeof workspaceDeployment>>;
