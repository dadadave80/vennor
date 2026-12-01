import type { Metadata } from "next";
import "@fontsource-variable/dm-sans";
import "./globals.css";

export const metadata: Metadata = {
  title: "Vennor · Independent strategies. Coordinated liquidity.",
  description: "Inspect two independently curated vaults, native Uniswap v4 transitions and reproducible per-vault evidence.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
