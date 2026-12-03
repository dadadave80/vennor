import Link from "next/link";
import { repoUrl } from "@/lib/site";
import { FooterHookLinks } from "./footer-hook-links";
import { FooterNetwork } from "./footer-network";

export function SiteFooter({ archivedHook }: { archivedHook?: string } = {}) {
  return (
    <footer className="site-footer">
      <p>{archivedHook ? "Unichain Sepolia testnet" : <FooterNetwork />} · demo tokens, no market value · not audited</p>
      <nav aria-label="Project links">
        <a href={repoUrl}>GitHub</a>
        <a href={`${repoUrl}/blob/main/docs/TESTNET.md`}>Testnet guide</a>
        <a href="/solver-integration.md">Solver integration</a>
        <FooterHookLinks archivedHook={archivedHook} />
        <Link href="/replay/flow/present" prefetch={false}>Presentation mode</Link>
      </nav>
    </footer>
  );
}
