"use client";

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", padding: "48px 24px" }}>
        <h1>Something went wrong.</h1>
        <p>Vennor could not load. Your wallet and funds are not affected.</p>
        <button type="button" onClick={reset}>Try again</button>
      </body>
    </html>
  );
}
