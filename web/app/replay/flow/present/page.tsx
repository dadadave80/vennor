import { notFound } from "next/navigation";
import { FlowReplay } from "@/components/flow-replay";
import { replay } from "../../views";
import styles from "../stage.module.css";

export const metadata = { title: "Present the rebalance", robots: { index: false, follow: true } };
export default function PresentFlowPage() {
  if (!replay?.flow) notFound();
  return <main className={styles.paper + " " + styles.presentation}>
    <div className={styles.frame}>
      <header className={styles.scope}>
        <img src="/brand/vennor-wordmark.svg" alt="Vennor" width="120" height="28" />
        <span>Recorded benchmark · Local test assets</span>
      </header>
      <FlowReplay flow={replay.flow} runId={replay.runId} presenting />
    </div>
  </main>;
}
