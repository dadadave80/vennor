"use client";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { addressUrl, sourceUrl, txUrl } from "../lib/chain";

/** False on a fork or local chain, where the public explorer has none of these contracts or transactions. */
export const ExplorerContext = createContext(true);

/** Copies text; when the clipboard is refused, selects the shown text so the user can copy it by hand. */
export function useCopy(value: string) {
  const [copied, setCopied] = useState<"" | "Copied" | "Press Ctrl+C or ⌘C to copy">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const text = useRef<HTMLElement>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const node = text.current, selection = window.getSelection();
    if (!copied || copied === "Copied" || !node || !selection) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }, [copied]);
  const copy = async () => {
    let state: typeof copied = "Copied";
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      state = "Press Ctrl+C or ⌘C to copy";
    }
    setCopied(state);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(""), state === "Copied" ? 1800 : 4000);
  };
  return { copied, copy, text };
}

export function Address({
  value,
  label,
  short = true,
  source,
}: {
  value: string;
  label?: string;
  short?: boolean;
  source?: boolean;
}) {
  const { copied, copy, text } = useCopy(value);
  const explorer = useContext(ExplorerContext);
  const shown = short ? value.slice(0, 6) + "…" + value.slice(-4) : value;
  return (
    <span className="address-chip">
      {label && <span className="address-label">{label}</span>}
      <span className="address-actions">
        <code title={value} ref={text}>{copied && copied !== "Copied" ? value : shown}</code>
        <button type="button" onClick={copy} aria-label={"Copy " + (label ?? "address")}>
          {copied === "Copied" ? "Copied" : "Copy"}
        </button>
        {explorer && (
          <a href={addressUrl(value)} target="_blank" rel="noopener noreferrer" aria-label={"Open " + (label ?? "address") + " on Blockscout"}>
            Blockscout
          </a>
        )}
        {explorer && source && (
          <a href={sourceUrl(value)} target="_blank" rel="noopener noreferrer" aria-label={"View source of " + (label ?? "contract")}>
            Source
          </a>
        )}
      </span>
      {copied && copied !== "Copied" && <span className="copy-hint">{copied}</span>}
      <span className="sr-only" role="status" aria-live="polite">{copied}</span>
    </span>
  );
}

/** Sets each 0x literal in a sentence in the monospace face, where 0 and O can't be confused. */
export function mono0x(text: string) {
  return text.split(/(0x[0-9a-fA-F…]*)/).map((part, i) => i % 2 ? <code key={i}>{part}</code> : part);
}

/** A transaction hash with Copy, and a Blockscout link when the deployment has an explorer. */
export function TxHash({ hash }: { hash: string }) {
  const { copied, copy, text } = useCopy(hash);
  const explorer = useContext(ExplorerContext);
  return (
    <span className="address-chip">
      <span className="address-actions">
        <code title={hash} ref={text}>{copied && copied !== "Copied" ? hash : hash.slice(0, 6) + "…" + hash.slice(-4)}</code>
        <button type="button" onClick={copy} aria-label="Copy transaction hash">{copied === "Copied" ? "Copied" : "Copy"}</button>
        {explorer && (
          <a href={txUrl(hash)} target="_blank" rel="noopener noreferrer" aria-label="Open transaction on Blockscout">
            View on Blockscout ↗
          </a>
        )}
      </span>
      {copied && copied !== "Copied" && <span className="copy-hint">{copied}</span>}
    </span>
  );
}
