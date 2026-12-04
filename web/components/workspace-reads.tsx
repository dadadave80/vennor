import type { ReactNode } from "react";

export type ReadSource = "position" | "events" | "index";
export type SourceRead = { detail: string; failed?: boolean; loading?: boolean; busy?: boolean; hasShares?: boolean; canWithdraw?: boolean };
export type ReadControls = {
  revision: number;
  onRead: (source: ReadSource, state: SourceRead) => void;
};

export function WorkspaceReads({ pair, sources, loading, walletBusy, refresh, children }: {
  pair: string; sources: [string, SourceRead | undefined][]; loading: boolean; walletBusy: boolean; refresh: () => void; children: ReactNode;
}) {
  return <div className="workspace-reads">
    <details><summary><span className="block-mark" key={pair} aria-hidden="true" />{pair}{sources.some(([, read]) => read?.failed) && " · Read failed"}<span className="sr-only"> · Read details</span></summary>
      <dl><div><dt>Public pair</dt><dd>{children}</dd></div>
        {sources.map(([name, read]) => <div key={name}><dt>{name}</dt><dd>{read?.detail || "Reading…"}</dd></div>)}
      </dl>
    </details>
    <button type="button" className="outline-button" onClick={refresh} disabled={loading || walletBusy} title={walletBusy ? "Wait for your transaction to finish" : undefined}>{loading ? "Refreshing…" : "Refresh"}</button>
  </div>;
}
