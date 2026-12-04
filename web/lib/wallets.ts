import type { EIP1193Provider } from "viem";
import { addChainParams } from "./chain";

const unichainChainId = Number(addChainParams.chainId);
export const forkNetworkMessage = "This deployment runs on a local fork. Select its loopback RPC in your wallet.";

export async function switchWalletNetwork(provider: EIP1193Provider, id: number, publicNetwork: boolean) {
  if (id === unichainChainId && !publicNetwork) throw Error(forkNetworkMessage);
  const chainId = "0x" + id.toString(16);
  const switchChain = () => provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  try {
    await switchChain();
  } catch (e) {
    if (!publicNetwork || id !== unichainChainId || (e as { code?: number })?.code !== 4902) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [addChainParams],
    });
    if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(id)) await switchChain();
  }
}
