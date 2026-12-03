import Link from "next/link";
import type { ReactNode } from "react";
import { ThemePicker } from "./theme-picker";
import { NetworkBadge } from "./network-badge";

export const destinations = [
  { current: "/replay", href: "/replay/flow", label: "How it works", compact: "How it works" },
  { current: "/workspace", href: "/workspace", label: "Live pair", compact: "Live pair" },
  { current: "/review", href: "/review", label: "Quote review", compact: "Quotes" },
  { current: "/pilot", href: "/pilot", label: "Simulations", compact: "Simulations" },
] as const;

const appDestinations = destinations.map(destination => destination.current === "/replay"
  ? { ...destination, href: "/replay", label: "Rebalance replay", compact: "Replay" }
  : destination);

/** network: the served deployment's environment name, when the page knows it; otherwise the badge reads it. */
export function AppHeader({ current, action, network }: {
  current?: (typeof destinations)[number]["current"];
  action?: ReactNode;
  network?: string;
}) {
  return (
    <header className="app-header">
      <div className="header-inner">
        <Link href="/" className="wordmark" aria-label="Vennor home" prefetch={false}>
          <img src="/brand/vennor-wordmark.svg" alt="" width="136" height="32" />
        </Link>
        <nav aria-label="Application">
          {appDestinations.map((d) => (
            <Link key={d.href} href={d.href} prefetch={false} aria-current={d.current === current ? "page" : undefined}>
              <span className="nav-full">{d.label}</span><span className="nav-compact">{d.compact}</span>
            </Link>
          ))}
        </nav>
        <div className="header-actions">
          <ThemePicker />
          <NetworkBadge network={network} />
          {action}
        </div>
      </div>
    </header>
  );
}
