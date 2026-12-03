import type { Metadata, Viewport } from "next";
import "@fontsource-variable/dm-sans";
import "./globals.css";
import { initialThemeScript } from "@/lib/theme";
import { siteUrl } from "@/lib/site";

const description = "Two independently curated Uniswap v4 liquidity vaults that rebalance through one hook. Replay a rebalance, then try it on Unichain Sepolia.";
const shareImage = { url: "/brand/vennor-share.jpg", width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." };

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: "Vennor · Independent strategies. Coordinated liquidity.", template: "%s · Vennor" },
  description,
  openGraph: { type: "website", siteName: "Vennor", description, images: [shareImage] },
  twitter: { card: "summary_large_image", description, images: [shareImage] },
  robots: process.env.VERCEL_ENV === "production" ? { index: true, follow: true } : { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", colorScheme: "light dark", themeColor: "#161d37" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: initialThemeScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
