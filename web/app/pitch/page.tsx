import type { Metadata } from "next";
import { PitchDeck, type PitchSlide } from "./pitch-deck";
import { repoUrl } from "@/lib/site";
import s from "./pitch.module.css";

export const metadata: Metadata = {
  title: "Pitch deck",
  description: "How public swaps fill vault rebalances on Uniswap v4. Follow the research, the benchmark and a mined Unichain Sepolia receipt.",
};

const slides: PitchSlide[] = [
  {
    id: "intro", label: "Introduction", title: "One swap does two jobs.",
    text: "A trader wants to buy. A liquidity vault needs to sell. Vennor lets one Uniswap v4 swap do both.",
    visual: <div className={s.sculpture} aria-hidden="true" />,
  },
  {
    id: "research", label: "Research", title: "Who buys when a vault rebalances?",
    text: "I studied 975 rebalances by 115 managers across three mainnet Uniswap v3 pools. Ordinary swaps offered a larger pool of potential buyers than other managers did.",
    link: { href: "/#flow-coverage-title", label: "Explore the study" },
    visual: <div className={s.study}>
      <p>Opposing manager trades within one hour<strong>Up to 5.87%</strong></p>
      <p>Public swaps within five minutes<strong>32.2–99.9%</strong></p>
      <small>Potential coverage of rebalance value across the pools, before price limits.</small>
    </div>,
  },
  {
    id: "one-order", label: "One rebalance", title: "One vault order, two fills.",
    text: "The curator signs an order to sell 1 WETH for at least 1,990 USDC. A public swap fills part of it. A solver buys the rest, and settlement installs the new range.",
    link: { href: "/replay/flow/present", label: "Replay the four steps" },
    visual: <div className={s.panel}><p className={s.kicker}>Recorded local benchmark</p>
      <div className={s.split}><i /><i /></div>
      <dl className={s.ledger}><div><dt>Public trader</dt><dd>500 USDC</dd></div><div><dt>Solver</dt><dd>1,496.9955 USDC</dd></div><div><dt>Vault received</dt><dd>1,996.9955 USDC</dd></div></dl>
    </div>,
  },
  {
    id: "receipt", label: "Onchain receipt", title: "Follow the money onchain.",
    text: "On Unichain Sepolia, a public swap and a solver settlement filled the same vault order. One operator played all three roles in this testnet run.",
    link: { href: "/workspace/rebalance", label: "Inspect the mined receipt" },
    visual: <div className={s.ticket}><p className={s.kicker}>Vault A · testnet receipt</p>
      <dl className={s.ledger}><div><dt>Sold</dt><dd>2 VDA</dd></div><div><dt>Received</dt><dd>2.000925 VDB</dd></div><div><dt>Above signed minimum</dt><dd>0.010726 VDB</dd></div></dl>
    </div>,
  },
  {
    id: "crossing", label: "Vault matching", title: "Two vaults can trade directly.",
    text: "When the vaults want opposite assets, Vennor matches their orders first. In this controlled comparison, the solver handled less inventory at a cost of 3,619 extra units of execution gas.",
    link: { href: "/replay", label: "Compare the two runs" },
    visual: <div className={s.panel}><p className={s.kicker}>Inventory routed through the solver</p>
      <div className={s.barRow}><span>Crossing off</span><b>1.8</b><i /></div>
      <div className={s.barRow}><span>Crossing on</span><b>0.2</b><i /></div>
      <small>WETH-equivalent · Same orders and starting balances</small>
    </div>,
  },
  {
    id: "mandates", label: "Vault safeguards", title: "Each vault keeps its own limits.",
    text: "Two curators can share a pool and still manage their vaults independently. If either vault rejects a paired settlement, the whole transaction reverts.",
    visual: <dl className={s.rules}><div><dt>Before the trade</dt><dd>The curator signs the minimum output.</dd></div><div><dt>At settlement</dt><dd>The vault checks range and cost limits.</dd></div><div><dt>When an LP exits</dt><dd>Shareholders can withdraw both assets in kind, even while management is paused.</dd></div></dl>,
  },
  {
    id: "try-it", label: "Try Vennor", title: "Bring a rebalance to Vennor.",
    text: "I’m looking for a vault curator and a solver to test how much of a real order public swaps can fill before its deadline.",
    visual: <div className={s.resources}><a href="/workspace/run">Try the demo pair <span aria-hidden="true">↗</span></a><a href="https://youtu.be/b7d5m9WrCnQ">Watch the 4:53 walkthrough <span aria-hidden="true">↗</span></a><a href={repoUrl}>Explore the source code <span aria-hidden="true">↗</span></a><small>Unichain Sepolia · Test assets · Unaudited contracts</small></div>,
  },
];

export default function Page() {
  return <PitchDeck slides={slides} />;
}
