import Link from "next/link";

const destinations = [
  ["/replay", "Rebalance replay", "Replay"],
  ["/review", "Quote review", "Review"],
  ["/evidence", "Evidence console", "Evidence"],
  ["/workspace", "Vault workspace", "Workspace"],
  ["/pilot", "Operator pilot", "Pilot"],
] as const;

export function AppHeader({ current }: { current: (typeof destinations)[number][0] }) {
  return (
    <header className="app-header">
      <div className="header-inner">
        <Link href="/" className="wordmark" aria-label="Vennor home">
          <img src="/brand/vennor-wordmark.svg" alt="" width="136" height="32" />
        </Link>
        <nav aria-label="Application">
          {destinations.map(([href, label, compact]) => (
            <Link key={href} href={href} aria-label={label} aria-current={href === current ? "page" : undefined}>
              <span className="nav-full">{label}</span><span className="nav-compact">{compact}</span>
            </Link>
          ))}
        </nav>
      </div>
    </header>
  );
}
