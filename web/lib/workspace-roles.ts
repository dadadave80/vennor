export const workspaceRoles = {
  lp: { name: "Liquidity provider", title: "Your share of the vault", detail: "See both assets behind your shares, preview a withdrawal, or subscribe while the deposit window is open." },
  curator: { name: "Curator", title: "Set the terms of the rebalance", detail: "Choose the inventory change and price floor. The vault checks the range, deadline and spending limit you authorize." },
  trader: { name: "Trader", title: "Trade against the pool", detail: "Preview a swap through Uniswap v4. An eligible resting vault order can supply part of what you buy." },
  solver: { name: "Solver", title: "Settle the remaining inventory", detail: "Open a curator’s invitation, quote for the remaining inventory and settle an accepted offer against the vault’s limits." },
  activity: { name: "Activity", title: "Trace an execution", detail: "Inspect the transactions and events behind a vault’s position." },
} as const;
export type WorkspaceRole = keyof typeof workspaceRoles;
export function workspaceRole(input: unknown): WorkspaceRole {
  return typeof input === "string" && Object.hasOwn(workspaceRoles, input) ? input as WorkspaceRole : "lp";
}
