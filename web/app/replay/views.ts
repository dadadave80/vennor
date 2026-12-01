import { buildReplay, type ReplayRoute } from "@/lib/replay";
import benchmark from "../../public/evidence.json";

export const replay = buildReplay(benchmark);
export const origin = "https://usevennor.vercel.app";

export const views = [
  { mode: [], file: "opposing-on", same: false, enabled: true },
  { mode: ["opposing", "off"], file: "opposing-off", same: false, enabled: false },
  { mode: ["same", "on"], file: "same-on", same: true, enabled: true },
  { mode: ["same", "off"], file: "same-off", same: true, enabled: false },
];

export type ReplayView = (typeof views)[number];
export function viewPath(view: ReplayView) {
  return ["/replay", ...view.mode].join("/");
}

export function routeFor(view: ReplayView) {
  const runs = view.same ? replay?.sameDirection : replay?.opposing;
  return view.enabled ? runs?.enabled : runs?.disabled;
}

export function viewTitle(view: ReplayView) {
  return `${view.same ? "Same-direction" : "Opposing"} vault orders, crossing ${view.enabled ? "on" : "off"}`;
}

export function viewDescription(view: ReplayView, route?: ReplayRoute) {
  const title = viewTitle(view);
  return route
    ? `${title}. The recorded local benchmark matched ${route.matchedWeth} WETH between vaults and routed ${route.externalWeth} WETH equivalent through the solver. Inspect both vault charges and call gas.`
    : `${title}. The local Vennor benchmark has no comparable pair of recordings for this view.`;
}

export function cardPath(view: ReplayView, format: "svg" | "png") {
  return `/recordings/replay-card/${view.file}.${format}`;
}
