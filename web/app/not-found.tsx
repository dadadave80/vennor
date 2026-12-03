import Link from "next/link";
import { AppHeader } from "@/components/app-header";
import { SiteFooter } from "@/components/site-footer";

export const metadata = { title: { absolute: "Not found · Vennor" } };

export default function NotFound() {
  return (
    <>
      <AppHeader />
      <main className="main-shell recovery">
        <section className="intro">
          <h1 className="display-heading">That page does not exist.</h1>
          <p>The link may be old or mistyped. Try one of these instead.</p>
          <div className="recovery-links"><Link href="/" className="primary-button" prefetch={false}>Go home</Link><Link prefetch={false} href="/replay/flow" className="text-link">How it works</Link><Link prefetch={false} href="/workspace" className="text-link">Live pair</Link></div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
