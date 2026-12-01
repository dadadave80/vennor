import type { Metadata } from "next";
import { AppHeader } from "@/components/app-header";
import { OverlapStudy } from "@/components/overlap-study";
import { QuoteReviewDesk } from "@/components/quote-review";
import styles from "./review.module.css";

export const metadata: Metadata = {
  title: "Private quote review · Vennor",
  description: "Compare both sides of a proposed rebalance with their independent alternatives at a historical decision time.",
};

export default function ReviewPage() {
  return <>
    <a className="skip-link" href="#review">Skip to quote review</a>
    <AppHeader current="/review" />
    <main id="review" className={styles.main}>
      <QuoteReviewDesk />
      <OverlapStudy />
    </main>
  </>;
}
