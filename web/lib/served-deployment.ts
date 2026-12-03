/** The served trading pair's hook and network, read once per page load from /api/deployment (manifest only, no RPC). */
export type ServedDeployment = { hook: string; publicNetwork: boolean; environment: string };
let served: Promise<ServedDeployment | null> | undefined;

export function servedDeployment() {
  served ??= fetch("/api/deployment", { cache: "no-store" })
    .then((r) => r.ok ? r.json() : null)
    .then((body: Partial<ServedDeployment> | null) =>
      body && typeof body.hook === "string" && typeof body.publicNetwork === "boolean"
        ? { hook: body.hook, publicNetwork: body.publicNetwork, environment: String(body.environment ?? "") }
        : null, () => null);
  return served;
}
