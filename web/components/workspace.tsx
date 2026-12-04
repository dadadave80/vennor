"use client";
import Link from "next/link";
import { type KeyboardEvent, useCallback, useEffect, useState } from "react";
import type { Hash } from "viem";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { referenceLabel } from "@/lib/client";
import { swapContracts } from "@/lib/chain";
import type { PairSnapshot } from "@/lib/pair-observer";
import { blockUrl } from "@/lib/chain";
import { formatFee } from "@/lib/format";
import { keeperHold, openOrder } from "@/lib/keeper-order";
import {
  capabilities, cohortExplainer, type PairKey, pairForRole, pairStatus, workspaceRoles, type WorkspaceRole,
} from "@/lib/workspace-roles";
import { LPPanel } from "./lp-panel";
import { CuratorPanel } from "./curator-panel";
import { TraderPanel, TraderPreview } from "./trader-panel";
import { ActivityPanel } from "./activity-panel";
import { PublicActivity } from "./public-activity";
import { WorkspacePair } from "./pair-observer";
import { WorkspaceReads, type ReadSource, type SourceRead } from "./workspace-reads";
import { RebalanceComparison } from "./rebalance-comparison";
import { refreshPair, usePair } from "./pair-store";
import { AppHeader } from "./app-header";
import { Address, ExplorerContext, TxHash } from "./address";
import { useWorkspaceWallet } from "./use-workspace-wallet";
import { WalletAction } from "./wallet-action";
import { OpenRequestsPreview } from "./external-solver-desk";
import styles from "./workspace.module.css";

type Tx = { hash: Hash; label: string; state: string; fee?: string; block?: string; anchor: Hash; account: string };
const roleKeys = Object.keys(workspaceRoles) as WorkspaceRole[];
const unavailable = "Confirmation unavailable. Check the transaction hash.";

function sameDeployment(snapshot: PairSnapshot | null, deployment: WorkspaceDeployment | null | undefined, pair: PairKey) {
  if (!snapshot || !deployment) return false;
  const { manifest } = deployment;
  return snapshot.chainId === manifest.chainId && snapshot.publicNetwork === deployment.publicNetwork && snapshot.pair === pair &&
    snapshot.hook?.toLowerCase() === manifest.hook.toLowerCase() &&
    snapshot.vaults.length === manifest.vaults.length &&
    snapshot.vaults.every((v, i) => v.address.toLowerCase() === manifest.vaults[i]?.vault.toLowerCase());
}

export function Workspace({ configurations, showComparison = false, runAvailable = false, initialRole = "lp", roleRequested = false, initialVault = 0, initialPair, receiptService = false }: {
  configurations: { trading: WorkspaceDeployment | null; cohort?: WorkspaceDeployment };
  showComparison?: boolean;
  runAvailable?: boolean;
  initialRole?: WorkspaceRole; roleRequested?: boolean; initialVault?: 0 | 1; initialPair?: PairKey;
  /** The local receipt index is configured, so the execution activity panel can load. */
  receiptService?: boolean;
}) {
  const hasCohort = configurations.cohort !== undefined;
  const [selected, setSelected] = useState<number>(initialVault);
  const [role, setRole] = useState<WorkspaceRole>(initialRole);
  const [requested, setRequested] = useState<PairKey | undefined>(initialPair);
  const [pairNote, setPairNote] = useState("");
  const [txs, setTxs] = useState<Tx[]>([]);
  const [balanceRevision, setBalanceRevision] = useState(0);
  const [tradeDraft, setTradeDraft] = useState({ input: "", zeroForOne: true });
  const tradingRead = usePair("trading").snapshot;
  const trading = sameDeployment(tradingRead, configurations.trading, "trading") ? tradingRead : null;
  const activePair = pairForRole(role, requested, {
    hasCohort,
    tradingDepositsOpen: trading ? trading.vaults.some(v => v.depositsOpen) : undefined,
  });
  const configuration = activePair === "cohort" && configurations.cohort ? configurations.cohort : configurations.trading;
  const connection = useWorkspaceWallet(configuration);
  const { session } = connection;
  const pairRead = usePair(activePair);
  const d = configuration?.manifest, vault = d?.vaults[selected];
  const pairMismatch = !!pairRead.snapshot && !sameDeployment(pairRead.snapshot, configuration, activePair);
  const snapshot = pairMismatch ? null : pairRead.snapshot;
  const pairError = pairMismatch ? "The public read does not match the selected deployment." : pairRead.error ??
    (snapshot?.stale ? "The latest public pair read failed." : null);
  const scope = [activePair, role, vault?.vault, session?.account, session?.deployment.verifiedBlockHash].join("/");
  const [revision, setRevision] = useState(0);
  const [reads, setReads] = useState<Partial<Record<ReadSource, { scope: string; read: SourceRead }>>>({});
  const onRead = useCallback((source: ReadSource, read: SourceRead) => {
    setReads(previous => ({ ...previous, [source]: { scope, read } }));
  }, [scope]);
  const sourceRead = (key: ReadSource) => reads[key]?.scope === scope ? reads[key]?.read : undefined;
  const position = sourceRead("position");
  const sources: [string, SourceRead | undefined][] = [];
  if (role === "lp" && session) sources.push(["Your LP position", position]);
  if (role === "activity") {
    sources.push(["Onchain history", sourceRead("events")]);
    if (session && receiptService) sources.push(["Execution index", sourceRead("index")]);
  }
  const [roleChosen, setRoleChosen] = useState(roleRequested);
  const refreshWorkspace = () => { void pairRead.refresh(true); setRevision(n => n + 1); };
  const readControls = { revision, onRead };

  /** Keeps ?role= and ?pair= in step with the view, so it can be shared, bookmarked and reloaded. */
  const writeUrl = (pair: PairKey | undefined, nextRole: WorkspaceRole = role, nextVault = selected) => {
    const url = new URL(window.location.href);
    if (pair === "cohort" || (pair === "trading" && hasCohort && nextRole === "lp")) url.searchParams.set("pair", pair);
    else url.searchParams.delete("pair");
    url.searchParams.set("role", nextRole);
    if (nextVault === 1) url.searchParams.set("vault", "B");
    else if (url.searchParams.has("vault")) url.searchParams.set("vault", "A");
    window.history.replaceState(window.history.state, "", url);
  };
  // Explain and remove a requested pair that this deployment or role cannot serve.
  useEffect(() => {
    if (!initialPair || initialPair === activePair) return;
    if (initialPair === "cohort") setPairNote(hasCohort
      ? "The open cohort is deposit-only, so this role shows the trading pair."
      : "The open cohort is unavailable. Showing the trading pair.");
    setRequested(undefined);
    writeUrl(undefined);
  }, []);
  const choosePair = (pair: PairKey) => {
    const nextVault = pair === activePair ? selected : 0;
    setRequested(pair);
    setPairNote("");
    setSelected(nextVault);
    writeUrl(pair, role, nextVault);
  };
  const chooseVault = (index: number) => {
    setSelected(index);
    writeUrl(activePair, role, index);
  };
  const chooseRole = (key: WorkspaceRole) => {
    setRoleChosen(true);
    if (key !== "lp" && activePair === "cohort") {
      setPairNote("Trading happens on the main pair.");
      setSelected(0);
    } else setPairNote("");
    if (key !== "lp") setRequested(undefined);
    writeUrl(key === "lp" ? requested : undefined, key, key !== "lp" && activePair === "cohort" ? 0 : selected);
    setRole(key);
  };

  /** Arrow keys, Home and End move between role tabs, as the ARIA tabs pattern expects. */
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = roleKeys.indexOf(role);
    const next = event.key === "ArrowRight" ? (at + 1) % roleKeys.length
      : event.key === "ArrowLeft" ? (at + roleKeys.length - 1) % roleKeys.length
      : event.key === "Home" ? 0 : event.key === "End" ? roleKeys.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    chooseRole(roleKeys[next]!);
    document.getElementById("role-tab-" + roleKeys[next])?.focus();
  };

  const track = useCallback((hash: Hash, label = "Transaction") => {
    if (!session) return;
    const { client, account, deployment } = session;
    const anchor = deployment.blockHash;
    setTxs(rows => rows.some(row => row.hash === hash)
      ? rows.map(row => row.hash === hash ? { ...row, state: "Awaiting confirmation", fee: undefined, block: undefined } : row)
      : [{ hash, label, anchor, account, state: "Awaiting confirmation" }, ...rows]);
    const update = (patch: Partial<Tx>) => setTxs(rows => rows.map(row =>
      row.hash === hash && row.anchor === anchor && row.account === account ? { ...row, ...patch } : row));
    (async () => {
      let reason: string | undefined;
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000,
        onReplaced: event => { reason = event.reason; },
      });
      if ((await client.getBlock({ blockNumber: receipt.blockNumber })).hash !== receipt.blockHash) {
        throw Error("The chain changed before confirmation.");
      }
      if (receipt.status === "success") {
        setBalanceRevision(value => value + 1);
        void refreshPair(activePair, true);
      }
      return { hash: receipt.transactionHash, state: reason === "cancelled" ? "Cancelled in wallet" :
        reason === "replaced" ? "Replaced in wallet" : receipt.status === "success" ? "Mined" : "Reverted",
        fee: formatFee(receipt.gasUsed * receipt.effectiveGasPrice), block: String(receipt.blockNumber) };
    })().then(update, () => update({ state: unavailable }));
  }, [session, activePair]);

  const publicPair = configuration?.publicNetwork === true;
  const network = publicPair ? "Unichain Sepolia" : configuration?.environment ?? "Configured network";
  const info = workspaceRoles[role];
  const receipts = txs.filter(t => t.anchor === d?.blockHash && t.account === session?.account);
  const keeper = snapshot?.keeper;
  const capability = capabilities(snapshot, {
    includeOpeningSwap: true,
    pair: activePair,
    hasFaucet: d?.faucet !== undefined,
    hasCohort,
    hasKeeper: d?.keeper !== undefined,
    holdsShares: position?.hasShares,
    keeperHealthy: keeper?.healthy,
  })[role];
  const showRoleReason = !session || role === "trader" || !capability.actionable && role !== "curator";
  const status = snapshot ? pairStatus(snapshot, {
    includeTradingState: false,
    includeOpeningSwap: true,
    includeSubscriptions: role !== "lp" || !showRoleReason,
  }) : "";
  const banner = [
    status.startsWith(cohortExplainer) ? status.slice(cohortExplainer.length).trim() : status,
    keeper?.healthy === false ? "Solver requests aren't being awarded." : "",
  ].filter(Boolean).join(" ");
  // Good news reads as good news: the rust rule is kept for a pair that is closed, expired, paused or not taking action.
  const open = !!snapshot && (snapshot.tradingOpen || snapshot.vaults.some(v => v.depositsOpen)) &&
    !snapshot.vaults.some(v => v.phase === "Closed" || v.expired || v.paused) && keeper?.healthy !== false &&
    (activePair === "cohort" || (!keeperHold(snapshot) && (openOrder(snapshot)?.kind ?? "resting") === "resting"));
  const symbols = snapshot?.symbols ?? [];
  const contracts = d ? [
    { label: "Hook", value: d.hook, source: true },
    { label: "Clearinghouse", value: d.clearinghouse, source: true },
    { label: "Factory", value: d.factory, source: true },
    ...d.vaults.flatMap((v, i) => [
      { label: "Vault " + (i === 0 ? "A" : "B"), value: v.vault, source: true },
      { label: "Vault " + (i === 0 ? "A" : "B") + " curator", value: v.curator, source: false },
    ]),
    { label: (symbols[0] ?? "First") + " demo token", value: d.currencies[0], source: true },
    { label: (symbols[1] ?? "Second") + " demo token", value: d.currencies[1], source: true },
    ...(d.faucet ? [{ label: "Faucet", value: d.faucet, source: true }] : []),
    ...(d.keeper ? [{ label: "Keeper", value: d.keeper, source: false }] : []),
    { label: "Permit2", value: swapContracts.permit2, source: false },
    { label: "Universal Router", value: swapContracts.router, source: false },
  ] : [];

  const demoPrimary = !session && !roleChosen && (connection.phase === "disconnected" || connection.phase === "no-wallet");
  const reviewWithdrawal = position?.canWithdraw && !connection.inert;
  const pairLabel = snapshot ? "Pair block " + snapshot.blockNumber : "Pair read details";
  const pairStale = pairRead.stale || snapshot?.stale || pairError;
  const latest = receipts[0];
  return <ExplorerContext.Provider value={publicPair}>
    <a className="skip-link" href="#workspace">Skip to vault workspace</a>
    <AppHeader current="/workspace" network={configuration ? network : undefined} action={d && configuration && vault
      ? <WalletAction compact connection={connection} network={network} revision={balanceRevision} />
      : undefined} />
    <main id="workspace" className={"main-shell desk " + styles.workspace}>
      {showComparison && role === "trader" ? <RebalanceComparison onTrade={() => {
        setTradeDraft({ input: "1", zeroForOne: true });
        chooseRole("trader");
      }} /> : <header className={styles.intro}>
        <h1>Vault workspace</h1>
        <div className={styles.entryActions}>
          {reviewWithdrawal && <button type="button" className={styles.demoPrimary} onClick={() => document.getElementById("redeem-shares")?.focus()}>
            Review withdrawal</button>}
          {runAvailable && <div className={styles.demo}>
            <Link className={demoPrimary ? styles.demoPrimary : styles.demoLink} href="/workspace/run">{demoPrimary ? "Run a rebalance →" : "Demo rebalance →"}</Link>
            {demoPrimary && <small>Separate two-vault demo</small>}</div>}
        </div>
      </header>}
      {!d || !configuration || !vault ? <>
        <p role="alert">Deployment unavailable. Check the configured manifest and reload.</p>
        <WalletAction connection={connection} network={network} revision={balanceRevision} />
      </> : <>
        <nav className={styles.roleDesk} id="trade" aria-label="Vault journeys">
          <div className={"role-tabs " + styles.roleTabs} role="tablist" aria-label="Roles" onKeyDown={moveTab}>
            {roleKeys.map(key => <button key={key} type="button" role="tab" id={"role-tab-" + key} aria-selected={role === key}
              aria-controls="role-panel" tabIndex={role === key ? 0 : -1} onClick={() => chooseRole(key)}>{workspaceRoles[key].name}</button>)}
          </div>
        </nav>
        <WorkspacePair addresses={d.vaults.map(v => v.vault)} snapshot={snapshot} selected={selected} pair={activePair} network={network}
          select={role === "trader" ? undefined : chooseVault} error={pairError} retry={() => void pairRead.refresh(true)}
          reads={<WorkspaceReads pair={pairLabel + (pairStale && snapshot ? " · Last verified" : "")} sources={sources}
            refresh={refreshWorkspace} loading={pairRead.loading || sources.some(([, read]) => read?.loading)} walletBusy={sources.some(([, read]) => read?.busy)}>
            {snapshot ? <>{snapshot.publicNetwork ? <a href={blockUrl(snapshot.blockHash)}>Block {snapshot.blockNumber}</a> : <>Block {snapshot.blockNumber}</>} · {new Date(snapshot.timestamp * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC
              {pairStale && " · Last verified read; the latest state is unavailable."}</> : pairError ?? "Reading…"}
          </WorkspaceReads>}>
          {role === "lp" && hasCohort && <div className={styles.pairSelector}>
            <div className="vault-options" role="group" aria-label="Pair">
              <button type="button" aria-pressed={activePair === "trading"} onClick={() => choosePair("trading")}>Trading pair</button>
              <button type="button" aria-pressed={activePair === "cohort"} onClick={() => choosePair("cohort")}>Open cohort</button>
            </div><p>{cohortExplainer}</p>
          </div>}
        </WorkspacePair>
        {session && <div className={styles.connect}><WalletAction connection={connection} network={network} revision={balanceRevision} /></div>}
          <div className="desk-content">
            <p className={styles.pairNote} role="status" aria-live="polite">{pairNote}</p>
            {banner && <p className="capability-banner" data-tone={open ? "open" : "blocked"}>{banner}</p>}
            {!session ? <div data-role-panel role="tabpanel" id="role-panel" aria-labelledby={"role-tab-" + role}>
              {role === "lp" && <>
                <p className={styles.capLine}>{capability.reason}{" "}<Link href={capability.watch.href} prefetch={false}>{capability.watch.label}{"\u00a0"}<span aria-hidden="true">→</span></Link></p>
                <LPPanel key={vault.vault} vaultName={selected === 0 ? "Vault A" : "Vault B"} vault={vault.vault} snapshot={snapshot} error={pairError} connection={connection} network={network} />
              </>}
              {role === "trader" && <>
                <p className={styles.capLine}>{capability.reason}{" "}<Link href={capability.watch.href} prefetch={false}>{capability.watch.label}{"\u00a0"}<span aria-hidden="true">→</span></Link></p>
                <TraderPreview draft={tradeDraft} onDraft={setTradeDraft} decimals={d.decimals} action={<WalletAction connection={connection} network={network} revision={balanceRevision} />} />
              </>}
              {(role === "solver" || role === "curator") && <section id="external-solvers"
                className={styles.rolePreview} aria-labelledby="role-preview-title">
                <h2 id="role-preview-title">{info.title}</h2><p>{info.detail}</p>
                <p>{capability.reason}</p>
                <WalletAction connection={connection} network={network} revision={balanceRevision} />
                <p><Link href={capability.watch.href} prefetch={false}>{capability.watch.label}{"\u00a0"}<span aria-hidden="true">→</span></Link></p>
                {role === "solver" && <>
                  <OpenRequestsPreview vaults={d.vaults.map(v => v.vault)} decimals={d.decimals} symbols={symbols} />
                  <p><a href="/solver-integration.md">Connect your quoting service</a></p>
                </>}
              </section>}
              {role === "activity" && <>
                <p className={styles.capLine}>{info.detail} No wallet needed.</p>
                <PublicActivity key={vault.vault} vault={vault.vault} snapshot={snapshot} reads={readControls} />
              </>}
            </div> : <div key={[session.account, session.deployment.verifiedBlockHash, vault.vault, role].join("/")}
              data-role-panel role="tabpanel" id="role-panel" aria-labelledby={"role-tab-" + role} inert={connection.inert} aria-busy={connection.inert}>
              {showRoleReason && <p className={styles.capLine}>{capability.reason}{" "}
                <Link href={capability.watch.href} prefetch={false}>{capability.watch.label}{"\u00a0"}<span aria-hidden="true">→</span></Link></p>}
              {session.deployment.hook.toLowerCase() !== d.hook.toLowerCase() ? <p role="status">Verifying the selected pair with your wallet…</p> : <>
                {role === "lp" && <LPPanel {...session} vaultName={selected === 0 ? "Vault A" : "Vault B"} reads={readControls} vault={vault.vault} faucet={d.faucet} onTransaction={track} />}
                {(role === "curator" || role === "solver") && <CuratorPanel {...session} role={role} vault={vault.vault} faucet={d.faucet} onTransaction={track} />}
                {role === "trader" && <TraderPanel {...session} draft={tradeDraft} onDraft={setTradeDraft} vault={vault.vault} faucet={d.faucet} onTransaction={track} />}
                {role === "activity" && <>
                  <PublicActivity key={vault.vault} vault={vault.vault} snapshot={snapshot} reads={readControls} />
                  {receiptService && <ActivityPanel {...session} vault={vault.vault} reads={readControls} />}
                </>}
              </>}
            </div>}
            {receipts.length > 0 && <section className={"journey-card " + styles.spaced} aria-labelledby="workspace-transactions">
              <h2 id="workspace-transactions">Your transactions</h2>
              <p className="sr-only" role="status" aria-live="polite">{latest ? latest.label + ": " + latest.state : ""}</p>
              {receipts.map(t => <div key={t.hash} className={styles.txRow}>
                <strong>{t.label} · {t.state}</strong>
                <p><TxHash hash={t.hash} /></p>
                {t.block && <p>Block {Number(t.block).toLocaleString("en-US")} · Network fee {t.fee}</p>}
                {t.state === unavailable && <button type="button" onClick={() => track(t.hash, t.label)}>Re-check</button>}
              </div>)}
            </section>}
          </div>
        <details className={"journey-card " + styles.spaced}>
          <summary>Deployment details</summary>
          <p>Prices from {referenceLabel(d) === "Pool hook" ? "the pool itself" : "an external oracle"}.</p>
          <p>Anchor block <code>{d.blockHash}</code></p><p>Build <code>{d.buildId}</code></p>
          <p>Source revision <code>{configuration.sourceRevision}</code></p>
        </details>
        <details className={"journey-card " + styles.spaced}>
          <summary>Contract addresses</summary>
          <ul className={styles.contracts}>{contracts.map(c => <li key={c.label}>
            <Address value={c.value} label={c.label} source={c.source} />
          </li>)}</ul>
        </details>
      </>}
    </main>
  </ExplorerContext.Provider>;
}
