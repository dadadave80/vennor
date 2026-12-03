import { defineChain } from "viem";
import { unichainSepolia } from "viem/chains";

export const explorer = { name: "Blockscout", base: "https://unichain-sepolia.blockscout.com" } as const;
export const addressUrl = (address: string) => `${explorer.base}/address/${address}`;
export const txUrl = (hash: string) => `${explorer.base}/tx/${hash}`;
export const blockUrl = (block: bigint | number | string) => `${explorer.base}/block/${block}`;
export const sourceUrl = (address: string) => `https://repo.sourcify.dev/${unichainSepolia.id}/${address}`;

const blockscout = { name: explorer.name, url: explorer.base };
const browserRpc = process.env.NEXT_PUBLIC_UNICHAIN_SEPOLIA_RPC_URL;
/** Browser reads only. Wallet network additions always use the public RPC below. */
export const publicChain = defineChain({
  ...unichainSepolia,
  rpcUrls: browserRpc ? { default: { http: [browserRpc] } } : unichainSepolia.rpcUrls,
  blockExplorers: { default: blockscout },
});
/** A fork of Unichain Sepolia keeps its Multicall3, so verification reads batch there as on the public network. */
export const forkChain = (id: number) =>
  defineChain({
    id,
    name: `Local fork (chain ${id})`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [] } },
    ...(id === unichainSepolia.id && { contracts: { multicall3: unichainSepolia.contracts.multicall3 } }),
  });

export const addChainParams = {
  chainId: "0x" + unichainSepolia.id.toString(16),
  chainName: "Unichain Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: ["https://sepolia.unichain.org"],
  blockExplorerUrls: [explorer.base],
};

// Uniswap's Unichain Sepolia deployments. Runtime hashes are pinned at block 69,363,671.
export const swapContracts = {
  router: "0xDf38F24fE153761634Be942F9d859f3DBA857E95",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  quoter: "0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f",
} as const;
export const runtimeHashes = {
  router: "0x720d9135098a0523fe949d8dcdedb90da7b1c46195b6fe2e888c943c789488b5",
  permit2: "0x6df9d9804d74bce5ad57c8145936ec9cdb3d91a655da68b9b1b1c4ea8e001433",
  quoter: "0xcfaba7039aae01a5dbbdd689ffbd7c3c0ab0447e57001811f098f5484c6efe2c",
} as const;
export const poolManager = "0x00B036B58a818B1BC34d502D3fE730Db729e62AC";

export const gasFunding = {
  minWei: 500_000_000_000_000n,
  links: [
    { name: "Alchemy faucet", url: "https://www.alchemy.com/faucets/unichain-sepolia" },
    { name: "QuickNode faucet", url: "https://faucet.quicknode.com/unichain" },
    { name: "Bridge from Sepolia", url: "https://superbridge.app/unichain-sepolia" },
  ],
} as const;
