import { unichainSepolia } from "viem/chains";
import type { EIP1193Provider } from "viem";

export type WalletChoice = { id: string; name: string; provider: EIP1193Provider };
type WalletWindow = Window & { ethereum?: EIP1193Provider };

/** Discover without requesting accounts. Keep provider handles local to this page. */
export function discoverWallets(host: WalletWindow, update: (choices: WalletChoice[]) => void) {
  const choices = new Map<string, WalletChoice>();
  const announce = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    const id = detail?.info?.uuid;
    const name = detail?.info?.name;
    const provider = detail?.provider;
    if (typeof id !== "string" || !id || typeof name !== "string" || !name.trim() ||
        typeof provider?.request !== "function" || typeof provider.on !== "function" ||
        typeof provider.removeListener !== "function" || choices.has(id)) return;
    if ([...choices.values()].some(choice => choice.provider === provider)) return;
    choices.set(id, { id, name: name.trim().slice(0, 80), provider });
    update([...choices.values()]);
  };
  host.addEventListener("eip6963:announceProvider", announce);
  host.dispatchEvent(new Event("eip6963:requestProvider"));
  if (!choices.size && host.ethereum) {
    update([{ id: "legacy", name: "Browser wallet", provider: host.ethereum }]);
  }
  return () => host.removeEventListener("eip6963:announceProvider", announce);
}

export async function switchWalletNetwork(provider: EIP1193Provider, id: number, publicNetwork: boolean) {
  if (id === unichainSepolia.id && !publicNetwork) throw Error("Select the rehearsal’s loopback RPC in your wallet.");
  const chainId = "0x" + id.toString(16);
  const switchChain = () => provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  try {
    await switchChain();
  } catch (e) {
    if (!publicNetwork || id !== unichainSepolia.id || (e as { code?: number })?.code !== 4902) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId, chainName: "Unichain Sepolia", nativeCurrency: unichainSepolia.nativeCurrency,
        rpcUrls: [...unichainSepolia.rpcUrls.default.http],
        blockExplorerUrls: ["https://sepolia.uniscan.xyz"],
      }],
    });
    if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(id)) await switchChain();
  }
}
