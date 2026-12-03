import { AppHeader } from "@/components/app-header";

export default function Loading() {
  return (
    <>
      <AppHeader current="/workspace" />
      <main className="main-shell">
        <section className="panel" role="status" aria-live="polite">
          <h1>Verifying the deployment…</h1>
          <p>Checking the contracts on Unichain Sepolia before the workspace opens.</p>
        </section>
      </main>
    </>
  );
}
