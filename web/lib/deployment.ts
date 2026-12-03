// Server-only configuration. The operator selects the manifest, never a browser query parameter.
import { readFile } from "node:fs/promises";
import { type Address, getAddress, isAddress } from "viem";
import { validateDeploymentManifest } from "@vennor/sdk";
import bundled from "../../deployments/1301/flow-workspace.json";

function optionalAddress(value: unknown): Address | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isAddress(value)) throw Error("Invalid deployment manifest");
  return getAddress(value);
}

async function loadDeployment(path: string | undefined, fallback: unknown, publicPath = false) {
  const raw = path ? JSON.parse(await readFile(path, "utf8")) : fallback;
  const parsed = validateDeploymentManifest(raw);
  if (!parsed.ok || typeof raw.sourceRevision !== "string" || !/^[a-f0-9]{40}$/i.test(raw.sourceRevision)) {
    throw Error("Invalid deployment manifest");
  }
  return {
    manifest: {
      ...parsed.value,
      hookMask: raw.hookMask as string,
      eip712Domain: raw.eip712Domain as unknown[],
      faucet: optionalAddress(raw.faucet),
      keeper: optionalAddress(raw.keeper),
    },
    sourceRevision: raw.sourceRevision as string,
    publicNetwork: (!path || publicPath) && parsed.value.chainId === 1301,
    environment: typeof raw.environment === "string" ? raw.environment : "Operator-selected deployment",
  };
}
export type WorkspaceDeployment = Awaited<ReturnType<typeof loadDeployment>>;

export function workspaceDeployment(): Promise<WorkspaceDeployment> {
  return loadDeployment(process.env.VENNOR_WEB_DEPLOYMENT, bundled);
}

/** The deposit-only cohort pair, when the operator configures one. It is on the public network when the trading pair is the bundled public one. */
export async function cohortDeployment(): Promise<WorkspaceDeployment | undefined> {
  const path = process.env.VENNOR_COHORT_DEPLOYMENT;
  return path ? loadDeployment(path, undefined, !process.env.VENNOR_WEB_DEPLOYMENT) : undefined;
}

export async function workspaceDeployments() {
  const [trading, cohort] = await Promise.all([workspaceDeployment(), cohortDeployment()]);
  return { trading, cohort };
}
