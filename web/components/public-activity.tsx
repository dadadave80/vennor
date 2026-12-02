"use client";
import { useEffect, useState } from "react";
import { getAbiItem, type Address, type Hash, type PublicClient } from "viem";
import { pairClearinghouseAbi, vennorHookAbi, type VerifiedDeployment } from "@vennor/sdk";
import { recentWindows } from "../lib/block-windows";

type Entry = { label: string; hash: Hash; block: bigint; index: number };
export function PublicActivity({ client, vault, deployment }: {
  client: PublicClient; vault: Address; deployment: VerifiedDeployment;
}) {
  const [feed, setFeed] = useState<{ block: bigint; rows: Entry[] } | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    setFeed(null);
    (async () => {
      const head = await client.getBlock({ blockTag: "latest" });
      const windows = recentWindows(head.number);
      const pages = await Promise.all(windows.map(async range => {
        const [fills, settlements] = await Promise.all([
          client.getLogs({ ...range, address: deployment.hook, event: getAbiItem({ abi: vennorHookAbi, name: "OrderFilled" }), args: { vault }, strict: true }),
          client.getLogs({ ...range, address: deployment.clearinghouse, event: getAbiItem({ abi: pairClearinghouseAbi, name: "VaultSettled" }), args: { vault }, strict: true }),
        ]);
        return [...fills.map(log => ({ label: "Public swap filled the vault order", log })),
          ...settlements.map(log => ({ label: "Vault rebalance settled", log }))].map(({ label, log }) => ({
          label, hash: log.transactionHash, block: log.blockNumber, index: log.logIndex,
        }));
      }));
      if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash) throw Error("Chain head changed.");
      const rows = pages.flat().sort((a, b) => a.block === b.block ? b.index - a.index : a.block > b.block ? -1 : 1);
      if (active) setFeed({ block: head.number, rows });
    })().catch(() => { if (active) setError("Could not verify recent activity. Refresh to try again."); });
    return () => { active = false; };
  }, [client, vault, deployment, refresh]);
  return <section className="journey-card">
    <div className="section-heading"><h2>Onchain activity</h2><button onClick={() => setRefresh(n => n + 1)}>Refresh activity</button></div>
    {error ? <p role="status">{error}</p> : !feed ? <p role="status">Reading recent blocks…</p> : <>
      <p>Last 2,000 blocks through {feed.block.toLocaleString("en-US")}</p>
      {feed.rows.length ? <ul>{feed.rows.map(row => <li key={row.hash + row.index}>
        <a href={"https://sepolia.uniscan.xyz/tx/" + row.hash}>{row.label} · block {row.block.toString()} ↗</a>
      </li>)}</ul> : <p>No fills or settlements for this vault in that window.</p>}
    </>}
    <a className="source-link" href={"https://sepolia.uniscan.xyz/address/" + vault}>Vault on Uniscan ↗</a>
  </section>;
}
