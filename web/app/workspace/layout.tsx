import "@rainbow-me/rainbowkit/styles.css";
import { WalletProvider } from "@/components/wallet-provider";

export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return <WalletProvider publicNetwork={!process.env.VENNOR_WEB_DEPLOYMENT}>{children}</WalletProvider>;
}
