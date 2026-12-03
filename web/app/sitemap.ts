import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/site";

const routes = ["/", "/replay/flow", "/workspace", "/workspace/run", "/workspace/rebalance", "/workspace?view=compare", "/replay", "/replay/opposing/off", "/replay/same/on", "/replay/same/off", "/replay/solver", "/review", "/pilot"];

export default function sitemap(): MetadataRoute.Sitemap {
  return routes.map((route) => ({ url: siteUrl + route }));
}
