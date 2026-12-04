"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Address, encodeFunctionData, erc20Abi, type PublicClient, type WalletClient } from "viem";
import { sendWithMargin } from "../lib/client";
import { formatAmount } from "../lib/format";
import { gasFunding } from "../lib/chain";
import { errorMessages } from "../lib/errors";
import { type DripState, dripState, faucetAbi } from "../lib/faucet";
import { GasNotice } from "./gas-notice";
import { TxStatus } from "./tx-status";
import { useVisibleInterval } from "./use-visible-interval";

type Props = {
  deployment: { faucet?: Address; currencies: readonly [Address, Address]; decimals: readonly [number, number] };
  account: Address;
  client: PublicClient;
  wallet: WalletClient;
  onFunded?: () => void | Promise<void>;
  /** Records the drip in the workspace's transaction list. */
  onTransaction?: (hash: `0x${string}`, label: string) => void;
  /** The panel's next step: the account holds too few test tokens to continue. */
  primary?: boolean;
  showTokenNotice?: boolean;
  /** Tells the panel when a drip can't be sent now: the 24 h cooldown, or too little gas ETH. */
  onStatus?: (status: { cooling: boolean; blocked: boolean; wait?: string }) => void;
};
type Phase = "wallet" | "confirming" | "refreshing" | "done" | "error";

const wait = (nextAt: bigint, now: number) => {
  const minutes = Math.max(Math.ceil((Number(nextAt) - now / 1000) / 60), 1);
  return minutes < 90 ? minutes + " min" : Math.round(minutes / 60) + " h";
};

export function FaucetButton({ deployment, account, client, wallet, onFunded, onTransaction, primary, showTokenNotice = true, onStatus }: Props) {
  const faucet = deployment.faucet;
  const [state, setState] = useState<DripState>();
  const [needed, setNeeded] = useState<bigint>();
  const [balance, setBalance] = useState<bigint>();
  const [phase, setPhase] = useState<Phase>();
  const [hash, setHash] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [symbols, setSymbols] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const inFlight = useRef(false);
  const loaded = useRef(false);

  const read = useCallback(async (faucet: Address) => {
    const next = await dripState(client, faucet, account);
    const bal = await client.getBalance({ address: account });
    let cost: bigint | undefined;
    if (next.ready) {
      try {
        const [gas, price] = await Promise.all([
          client.estimateContractGas({ address: faucet, abi: faucetAbi, functionName: "drip", account }),
          client.getGasPrice(),
        ]);
        cost = (gas * price * 3n) / 2n;
      } catch {}
    }
    return () => {
      loaded.current = true;
      setState(next);
      setBalance(bal);
      setNeeded(cost);
    };
  }, [client, account]);

  useVisibleInterval(() => {
    if (!inFlight.current) setRevision((n) => n + 1);
  }, 60_000);

  useEffect(() => {
    if (!faucet) return;
    let live = true;
    read(faucet).then(
      (apply) => live && apply(),
      (e) => live && !inFlight.current && !loaded.current && (setPhase("error"), setError(e)),
    );
    return () => {
      live = false;
    };
  }, [read, faucet, revision]);

  useEffect(() => {
    let live = true;
    Promise.all(deployment.currencies.map((address) => client.readContract({ address, abi: erc20Abi, functionName: "symbol" })))
      .then((s) => live && setSymbols(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, deployment.currencies]);

  const drip = useCallback(async () => {
    if (!faucet || inFlight.current) return;
    inFlight.current = true;
    setPhase("wallet");
    setHash(undefined);
    setError(undefined);
    try {
      const tx = await sendWithMargin(client, wallet, {
        account,
        chain: wallet.chain ?? null,
        to: faucet,
        data: encodeFunctionData({ abi: faucetAbi, functionName: "drip" }),
      });
      setHash(tx);
      onTransaction?.(tx, "Get test tokens");
      setPhase("confirming");
      const receipt = await client.waitForTransactionReceipt({ hash: tx });
      if (receipt.status !== "success") throw new Error("The drip transaction reverted.");
      setPhase("refreshing");
      await Promise.all([read(faucet).then((apply) => apply(), () => {}), (async () => onFunded?.())().catch(() => {})]);
      setPhase("done");
    } catch (e) {
      setError(e);
      setPhase("error");
    } finally {
      inFlight.current = false;
    }
  }, [client, wallet, account, faucet, onFunded, onTransaction, read]);

  const addToken = async (i: 0 | 1) => {
    try {
      await wallet.watchAsset({
        type: "ERC20",
        options: { address: deployment.currencies[i], symbol: symbols[i] ?? "TOKEN", decimals: deployment.decimals[i] },
      });
    } catch (e) {
      setError(e);
      setPhase("error");
    }
  };

  const blocked = balance !== undefined && balance < (needed ?? gasFunding.minWei);
  const busy = phase === "wallet" || phase === "confirming" || phase === "refreshing";
  const cooling = !!state && !state.ready && !state.empty && !state.eoaOnly;
  const waitText = cooling ? wait(state.nextAt, Date.now()) : undefined;
  useEffect(() => {
    onStatus?.({ cooling, blocked, wait: waitText });
  }, [onStatus, cooling, blocked, waitText]);
  if (!faucet) return null;
  const label =
    phase === "wallet" ? "Confirm in wallet…"
    : phase === "confirming" ? "Waiting for confirmation…"
    : phase === "refreshing" ? "Updating balances…"
    : cooling ? "Next drip in " + wait(state.nextAt, Date.now())
    : blocked ? "Get gas ETH first"
    : "Get test tokens";
  const sym = (i: 0 | 1) => symbols[i] ?? "token";
  return (
    <div className="faucet-button">
      {showTokenNotice && <span className="test-token-badge">Test tokens · no market price</span>}
      {state && (
        <p>
          One transaction sends {formatAmount(state.amounts.token0Amount, deployment.decimals[0])} {sym(0)} and{" "}
          {formatAmount(state.amounts.token1Amount, deployment.decimals[1])} {sym(1)}.
        </p>
      )}
      <GasNotice account={account} client={client} ethForward={state ? state.amounts.ethAmount > 0n : false} onBalance={setBalance} />
      <button
        type="button"
        className={primary && !cooling ? "primary-button" : "outline-button"}
        onClick={drip}
        disabled={busy || blocked || !state?.ready}
      >
        {label}
      </button>
      {state && !state.ready && state.empty && <p>The test token faucet is empty. Try again later.</p>}
      {state && !state.ready && state.eoaOnly && <p>{errorMessages.EoaOnly as string}</p>}
      {cooling && <p>Each address can drip once every 24 hours.</p>}
      {phase && <TxStatus phase={phase} hash={hash} error={error} success="Test tokens received." gas={{ account, client }} />}
      {symbols.length === 2 && (
        <p>
          <button type="button" className="outline-button" onClick={() => addToken(0)}>Add {sym(0)} to wallet</button>{" "}
          <button type="button" className="outline-button" onClick={() => addToken(1)}>Add {sym(1)} to wallet</button>
        </p>
      )}
    </div>
  );
}
