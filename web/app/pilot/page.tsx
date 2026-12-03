import type { Metadata } from "next";
import { PilotDesk } from "@/components/pilot-desk";
import { SiteFooter } from "@/components/site-footer";
import "./pilot.css";

const title = "Simulations";
const description = "Price a buyback against a vault rebalance, check a pool’s depth promise and compare a cash exit with an in-kind one, using synthetic orders and a manual clock.";
const image = { url: "/brand/vennor-share.jpg", width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." };

export const metadata: Metadata = {
  title, description,
  alternates: { canonical: "/pilot" },
  openGraph: { title: title + " · Vennor", description, url: "/pilot", siteName: "Vennor", type: "website", images: [image] },
  twitter: { card: "summary_large_image", title: title + " · Vennor", description, images: [image] },
};

export default function PilotPage() {
  return <><PilotDesk /><SiteFooter /></>;
}
