import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppHeader } from "@/components/app-header";
import { RebalanceReplay } from "@/components/rebalance-replay";
import { cardPath, origin, replay, routeFor, viewDescription, viewPath, views, viewTitle } from "../views";
import styles from "../replay.module.css";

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
  const title = `${viewTitle(view)} · Vennor`;
  const description = viewDescription(view, routeFor(view));
  const url = origin + viewPath(view);
  const image = { url: origin + cardPath(view, "png"), width: 1200, height: 675, alt: title };
  return {
    title, description,
    robots: { index: true, follow: true },
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: "Vennor", type: "website", images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function ReplayPage(props: PageProps) {
  const view = await selectedView(props);
  return <>
    <a className="skip-link" href="#replay">Skip to replay</a>
    <AppHeader current="/replay" />
    <main id="replay" className={styles.page}>
      <div className={styles.intro}>
        <h1>Rebalance replay</h1>
        <p>Follow two vault orders through a local Uniswap v4 benchmark. Compare where each asset goes with crossing on or off.</p>
      </div>
      {replay
        ? <RebalanceReplay replay={replay} view={view} />
        : <section className={styles.unavailable}>
            <h2>Replay unavailable</h2>
            <p>This benchmark is missing a comparable pair of recordings. <Link href="/evidence">Inspect the evidence</Link></p>
          </section>}
    </main>
  </>;
}
