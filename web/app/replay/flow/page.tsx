import type { Metadata } from "next";
import { AppHeader } from "@/components/app-header";
import { FlowReplay } from "@/components/flow-replay";
import { SiteFooter } from "@/components/site-footer";
import { origin, replay } from "../views";
import styles from "./stage.module.css";

const title = "Follow one rebalance · Vennor";
const description = "Follow a curator, a trader, a solver and a liquidity provider through one recorded Uniswap v4 rebalance.";
const url = origin + "/replay/flow";
const image = { url: origin + "/brand/vennor-share.jpg", width: 1200, height: 630, alt: "Vennor’s Split V sculpture" };

export const metadata: Metadata = {
  title: { absolute: title }, description,
  alternates: { canonical: url },
  openGraph: { title, description, url, siteName: "Vennor", images: [image] },
  twitter: { card: "summary_large_image", title, description, images: [image] },
};

export default function FlowReplayPage() {
  return <>
    <a className="skip-link" href="#replay">Skip to the rebalance</a>
    <AppHeader current="/replay" />
    <main id="replay" className={styles.paper}>
      <div className={styles.frame}>
        <header className={styles.scope}>
          <span>Public flow replay</span><span>Recorded benchmark · Local test assets</span>
        </header>
        {replay?.flow
          ? <FlowReplay flow={replay.flow} runId={replay.runId} />
          : <section className={styles.unavailable}><h1>Flow replay unavailable</h1><p>This benchmark does not contain a complete public swap and settlement.</p></section>}
      </div>
    </main>
    <SiteFooter />
  </>;
}
