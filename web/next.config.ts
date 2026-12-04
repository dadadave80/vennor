import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  // RainbowKit also exports a Base Account SDK connector. This app uses injected wallets and WalletConnect.
  turbopack: { resolveAlias: { "@base-org/account": false } },
  // A replay mode without its crossing segment opens that mode with crossing on.
  async redirects() {
    return [
      { source: "/replay/same", destination: "/replay/same/on", permanent: true },
      { source: "/replay/opposing", destination: "/replay", permanent: true },
      { source: "/replay/opposing/on", destination: "/replay", permanent: true },
    ];
  },
};

export default config;
