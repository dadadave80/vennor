import type { Metadata } from "next";
import { AppHeader } from "@/components/app-header";
import { SiteFooter } from "@/components/site-footer";
import { OverlapStudy } from "@/components/overlap-study";
import { QuoteReviewDesk } from "@/components/quote-review";
import styles from "./review.module.css";

const title = "Private quote review";
const description = "Compare both sides of a proposed rebalance with their independent alternatives at a historical decision time.";
const image = { url: "/brand/vennor-share.jpg", width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." };

export const metadata: Metadata = {
  title, description,
  alternates: { canonical: "/review" },
  openGraph: { title: title + " · Vennor", description, url: "/review", siteName: "Vennor", type: "website", images: [image] },
  twitter: { card: "summary_large_image", title: title + " · Vennor", description, images: [image] },
};

export default function ReviewPage() {
  return <>
    <a className="skip-link" href="#review">Skip to quote review</a>
    <AppHeader current="/review" />
    <main id="review" className={styles.main}>
      <QuoteReviewDesk />
      <OverlapStudy />
    </main>
    <SiteFooter />
  </>;
}
