"use client";
import { useEffect, useState } from "react";
import { servedDeployment } from "@/lib/served-deployment";

/**
 * The header's network pill. A page that knows its deployment passes the network name; any other page reads the
 * served manifest, so a local fork never shows up as the public testnet.
 */
export function NetworkBadge({ network }: { network?: string }) {
  const [served, setServed] = useState<string>();
  useEffect(() => {
    if (network !== undefined) return;
    let live = true;
    void servedDeployment().then((d) => {
      if (live && d && !d.publicNetwork) setServed(d.environment || "Operator-selected deployment");
    });
    return () => {
      live = false;
    };
  }, [network]);
  const name = network ?? served ?? "Unichain Sepolia";
  const fork = name !== "Unichain Sepolia";
  return (
    <span className="network-badge" title={fork ? name : "Unichain Sepolia testnet, chain 1301"}>
      {fork
        ? <><span className="network-name">Local fork</span><span className="network-short">Fork</span></>
        : <><span className="network-name">Unichain Sepolia · 1301</span><span className="network-short">Testnet</span></>}
    </span>
  );
}
