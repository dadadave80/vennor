"use client";
import Link from "next/link";
import { AppHeader } from "@/components/app-header";
import { SiteFooter } from "@/components/site-footer";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <>
      <AppHeader />
      <main className="main-shell recovery">
        <section className="intro">
          <h1 className="display-heading">Something went wrong.</h1>
          <p>This page could not load. Your wallet and funds are not affected.</p>
          <div className="recovery-links"><button type="button" className="primary-button" onClick={reset}>Try again</button><Link href="/" className="text-link" prefetch={false}>Home</Link><Link prefetch={false} href="/replay/flow" className="text-link">How it works</Link><Link prefetch={false} href="/workspace" className="text-link">Live pair</Link></div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
