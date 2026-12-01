import type { ReplayRoute } from "@/lib/replay";

const offsets = ["0", ".3", ".57", ".79", "1"];
export const ribbonInks = [
  ["#b6d7ff", "#3c65e2", "#254498", "#5d8eff", "#aec8ff"],
  ["#ffb28e", "#ea7457", "#a33c36", "#ea7457", "#ffc3a3"],
].map((colors, i) => ({
  id: i === 0 ? "ribbon-a" : "ribbon-b",
  x2: i === 0 ? ".85" : ".68",
  stops: colors.map((color, index) => ({ color, offset: offsets[index] })),
}));

// Both axes share the benchmark reference price, so a strand keeps its width from seller to destination.
export function ribbonPaths(route: ReplayRoute) {
  const centers = [200, 600];
  const widths = route.vaults.map(v => 295 * v.sizeShare);
  const matched = route.vaults.map((v, i) => widths[i] * v.matchedShare);
  const outside = widths.map((width, i) => width - matched[i]);
  let matchEdge = centers[0] - (matched[0] + matched[1]) / 2;
  let solverEdge = centers[1] - (outside[0] + outside[1]) / 2;
  const curve = (from: number, to: number) => `M${from.toFixed(2)} 0C${from.toFixed(2)} 85 ${to.toFixed(2)} 103 ${to.toFixed(2)} 188`;
  return route.vaults.flatMap((_, i) => {
    const start = centers[i] - widths[i] / 2;
    const parts = [
      { start, end: matchEdge, width: matched[i] },
      { start: start + matched[i], end: solverEdge, width: outside[i] },
    ];
    matchEdge += matched[i];
    solverEdge += outside[i];
    return parts.filter(s => s.width > 0).map(({ start, end, width }) => {
      const count = Math.max(2, Math.round(width / 4));
      const surface = `${curve(start, end)}h${width.toFixed(2)}C${(end + width).toFixed(2)} 103 ${(start + width).toFixed(2)} 85 ${(start + width).toFixed(2)} 0Z`;
      const threads = Array.from({ length: count }, (_, j) => {
        const offset = (j + .5) * width / count;
        return curve(start + offset, end + offset);
      }).join("");
      return { ink: ribbonInks[i].id, surface, threads };
    });
  });
}
