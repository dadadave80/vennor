import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { origin, replay, routeFor, viewDescription, viewPath, views, viewTitle, type ReplayView } from "@/app/replay/views";
import { ribbonInks, ribbonPaths } from "@/app/replay/ribbons";
import { chargeDisplay, type ReplayRoute } from "@/lib/replay";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return views.flatMap(v => ["svg", "png"].map(ext => ({ file: `${v.file}.${ext}` })));
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function card(view: ReplayView, route: ReplayRoute, run: string, logo: string) {
  const title = viewTitle(view);
  const href = origin + viewPath(view);
  const [a, b] = route.vaults;
  const usdcMatched = a.sellAsset === "USDC" ? a.matchedSell : a.matchedBuy;
  const match = route.matchedWeth === "0" ? "0 WETH" : `${route.matchedWeth} WETH for ${usdcMatched} USDC`;
  const text = (x: number, y: number, value: string, size: number, ink = "#17203b", anchor = "start", weight = 400) =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${ink}" text-anchor="${anchor}" font-weight="${weight}">${xml(value)}</text>`;
  const gradients = ribbonInks.map(i =>
    `<linearGradient id="${i.id}" x1="0" y1="0" x2="${i.x2}" y2="1">${i.stops.map(s => `<stop offset="${s.offset}" stop-color="${s.color}"/>`).join("")}</linearGradient>`).join("");
  const bands = ribbonPaths(route).map(p =>
    `<path d="${p.surface}" fill="url(#${p.ink})" stroke="#18213b" stroke-width="1"/><path d="${p.threads}" fill="none" stroke="#121b39" stroke-opacity=".66" stroke-width="1.15"/>`).join("");
  const paper = "#f1f4f9", light = "#edf2ff", muted = "#b9caea", ink = "#17203b", secondary = "#43516b";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675" role="img" aria-labelledby="title description">
<title id="title">${xml(title)} · Vennor replay</title><desc id="description">${xml(viewDescription(view, route))}</desc>
<rect width="1200" height="675" fill="${paper}"/>
${logo.replace("<svg ", '<svg x="48" y="26" width="148" height="35" ')}
<g font-family="Arial, Helvetica, sans-serif">
${text(1152, 50, "Recorded Uniswap v4 benchmark", 20, secondary, "end")}
${text(46, 114, title, 47, ink, "start", 600)}
<rect x="48" y="138" width="1104" height="322" fill="#141d38"/>
${[a, b].map((v, i) => {
    const x = i === 0 ? 324 : 876;
    return text(x, 169, v.name + " sells", 19, muted, "middle") + text(x, 202, v.sold + " " + v.sellAsset, 30, light, "middle");
  }).join("")}
<svg x="48" y="215" width="1104" height="154" viewBox="0 0 800 188" preserveAspectRatio="none"><defs>${gradients}</defs>${bands}</svg>
${text(324, 400, "Between the vaults", 19, muted, "middle")}${text(876, 400, "Through the solver", 19, muted, "middle")}
${text(324, 435, match, 28, light, "middle")}${text(876, 435, route.externalWeth + " WETH equivalent", 28, light, "middle")}
${text(48, 499, a.name + " charge", 19, secondary)}${text(427, 499, b.name + " charge", 19, secondary)}${text(830, 499, "Clearinghouse call gas", 19, secondary)}
${text(48, 537, chargeDisplay(a.chargedUsdc) + " USDC", 29, ink)}${text(427, 537, chargeDisplay(b.chargedUsdc) + " USDC", 29, ink)}${text(830, 537, route.callGas + " units", 29, ink)}
<path d="M48 565h1104" fill="none" stroke="#9eacc4"/>
${text(48, 594, "Local paired execution with test assets and synthetic prices. Call gas excludes transaction overhead.", 19, secondary)}
${text(48, 622, "Run " + run + "  /  Scenario " + route.id, 17, secondary)}
<a href="${xml(href)}"><text x="48" y="651" fill="#233c95" font-size="19" text-decoration="underline">${xml(href)}</text></a>
</g></svg>`;
}

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const view = views.find(v => file === v.file + ".svg" || file === v.file + ".png");
  if (!view) return new Response("Unknown replay", { status: 404 });
  const route = routeFor(view);
  if (!route || !replay) return new Response("Benchmark unavailable", { status: 503 });
  const logo = await readFile(join(process.cwd(), "public/brand/vennor-wordmark.svg"), "utf8");
  const svg = card(view, route, replay.runId, logo);
  if (file.endsWith(".png")) {
    const data = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
    return new ImageResponse(<img src={data} width={1200} height={675} />, { width: 1200, height: 675 });
  }
  return new Response(svg, { headers: {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Content-Disposition": `attachment; filename="vennor-replay-${view.file}.svg"`,
  } });
}
