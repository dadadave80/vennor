"use client";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Address, PublicClient } from "viem";
import { gasFunding } from "../lib/chain";
import { ExplorerContext } from "./address";

export function GasNotice({
  account,
  client,
  force,
  ethForward,
  onBalance,
}: {
  account: Address;
  client: Pick<PublicClient, "getBalance">;
  force?: boolean;
  ethForward?: boolean;
  onBalance?: (balance: bigint) => void;
}) {
  const [balance, setBalance] = useState<bigint>();
  // No public explorer means a local fork, where public faucets can't reach: the ETH comes from an Anvil dev account.
  const publicNetwork = useContext(ExplorerContext);
  const [failed, setFailed] = useState(false);
  const report = useRef(onBalance);
  useEffect(() => {
    report.current = onBalance;
  });
  const read = useCallback(async () => {
    try {
      const next = await client.getBalance({ address: account });
      setBalance(next);
      setFailed(false);
      report.current?.(next);
    } catch {
      setFailed(true);
    }
  }, [client, account]);
  useEffect(() => {
    void read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [read]);
  const low = balance !== undefined && balance < gasFunding.minWei;
  if (!force && !low && !failed) return null;
  if (balance === undefined && !failed) return null;
  if (failed && !force) {
    return (
      <div className="gas-notice" role="status">
        <p>Couldn’t read your ETH balance.</p>
        <button type="button" className="outline-button" onClick={read}>Check again</button>
      </div>
    );
  }
  if (!publicNetwork) {
    return (
      <div className="gas-notice" role="status">
        <p>This account needs ETH for gas on this local fork. Public faucets can't fund a disposable Anvil fork: send ETH from an Anvil dev account with <code>cast send</code>, or set the balance directly:</p>
        <p><code>cast rpc --rpc-url &lt;fork RPC&gt; anvil_setBalance {account} 0xDE0B6B3A7640000</code></p>
        <p>Use the fork's loopback RPC URL, the one your wallet is connected to.</p>
        <button type="button" className="outline-button" onClick={read}>Check again</button>
      </div>
    );
  }
  return (
    <div className="gas-notice" role="status">
      <p>This wallet needs a little Unichain Sepolia ETH for gas.</p>
      <ul>
        {gasFunding.links.map((link) => (
          <li key={link.url}>
            <a href={link.url} target="_blank" rel="noopener noreferrer">{link.name} ↗</a>
          </li>
        ))}
      </ul>
      {ethForward && <p>The token faucet also sends a little ETH.</p>}
      <button type="button" className="outline-button" onClick={read}>Check again</button>
    </div>
  );
}
