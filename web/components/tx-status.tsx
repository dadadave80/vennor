"use client";
import { useContext } from "react";
import type { Address, PublicClient } from "viem";
import { txUrl } from "../lib/chain";
import { friendlyError } from "../lib/errors";
import { ExplorerContext } from "./address";
import { GasNotice } from "./gas-notice";

export { ExplorerContext };

const pending = {
  wallet: "Confirm in your wallet…",
  confirming: "Waiting for confirmation…",
  refreshing: "Confirmed. Refreshing balances…",
} as const;

export function TxStatus({
  phase,
  hash,
  error,
  success,
  gas,
}: {
  phase: "wallet" | "confirming" | "refreshing" | "done" | "error";
  hash?: string;
  error?: unknown;
  success?: string;
  gas?: { account: Address; client: Pick<PublicClient, "getBalance"> };
}) {
  const explorer = useContext(ExplorerContext);
  const link = hash && explorer && (
    <>
      {" "}
      <a href={txUrl(hash)} target="_blank" rel="noopener noreferrer">View on Blockscout ↗</a>
    </>
  );
  if (phase === "error") {
    const f = friendlyError(error);
    return (
      <div className="tx-status tx-error" role="alert">
        <p>{f.message}</p>
        {f.detail && (
          <details>
            <summary>Details</summary>
            <code>{f.detail}</code>
          </details>
        )}
        {f.needsGas && gas && <GasNotice {...gas} force />}
      </div>
    );
  }
  if (phase === "done") {
    return (
      <p className="tx-status tx-done" role="status">
        {success ?? "Confirmed."}
        {link}
      </p>
    );
  }
  return (
    <p className="tx-status" role="status">
      {pending[phase]}
      {link}
    </p>
  );
}
