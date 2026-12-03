import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppHeader } from "@/components/app-header";
import { FlowReplay } from "@/components/flow-replay";
import { RebalanceReplay } from "@/components/rebalance-replay";
import { SiteFooter } from "@/components/site-footer";
import { cardPath, origin, replay, routeFor, viewDescription, viewPath, views, viewTitle } from "../views";
import styles from "../replay.module.css";
import flowStyles from "../flow/stage.module.css";

export const dynamicParams = false;

export function generateStaticParams() {
  return views.map(({ mode }) => ({ mode }));
}

type PageProps = { params: Promise<{ mode?: string[] }> };

async function selectedView({ params }: PageProps) {
  const { mode = [] } = await params;
  return views.find(v => v.mode.join("/") === mode.join("/")) ?? notFound();
}

export async function generateMetadata(props: PageProps): Promise<Metadata> {
  const view = await selectedView(props);
  const title = `How it works · ${viewTitle(view)} · Vennor`;
  const description = viewDescription(view, routeFor(view));
  const url = origin + viewPath(view);
  const image = { url: origin + cardPath(view, "png"), width: 1200, height: 675, alt: title };
  return {
    title: { absolute: title }, description,
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: "Vennor", type: "website", images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function ReplayPage(props: PageProps) {
  const view = await selectedView(props);
  return <>
    <a className="skip-link" href="#replay">Skip to how it works</a>
    <AppHeader current="/replay" />
    <main id="replay" className={styles.page}>
      <div className={styles.intro}>
        <h1>How it works</h1>
        <p>See how Vennor rebalances a vault. Compare two vault orders, then follow a public swap from the curator’s terms to the final fill.</p>
      </div>
      {replay
        ? <RebalanceReplay replay={replay} view={view} />
        : <section className={styles.unavailable}>
            <h2>Replay unavailable</h2>
            <p>This benchmark is missing a comparable pair of recordings.</p>
          </section>}
      {replay?.flow && <section id="how-it-works" className={`${flowStyles.paper} ${flowStyles.embedded}`} aria-labelledby="how-it-works-heading">
        <header className={flowStyles.sectionHeading}>
          <h2 id="how-it-works-heading">Follow one rebalance</h2>
          <p>A separate recording follows one vault’s order through a public swap and a solver fill. No peer vault trades in this example.</p>
        </header>
        <p className={flowStyles.recording}>Recorded benchmark · Local test assets</p>
        <FlowReplay flow={replay.flow} runId={replay.runId} />
      </section>}
    </main>
    <SiteFooter />
  </>;
}
