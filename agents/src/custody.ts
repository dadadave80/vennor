import { hashTypedData, type Hex, type PublicClient, type WalletClient } from "viem";
import {
  type Address,
  type DecisionRecord,
  type Hash,
  hashFlowIntent,
  hashIntent,
  type IntentDomain,
  isHash,
  isUint,
} from "@vennor/sdk";
import { verifyCuratorSignature } from "./chain";
import { type StrategyConfig, validateStrategyConfig } from "./manager";
import type { AuthoritySource, CustodyRequest, OperatorGrant, PrimaryType } from "./signer";

/** Standing, revocable permission for one deterministic version/configuration on one vault. */
export interface StrategyApproval {
  id: Hash;
  curator: Address;
  vault: Address;
  configHash: Hash;
  notBefore: string;
  expiresAt: string;
  action: "authorize-rebalance";
}
export function approvalTypedData(domain: IntentDomain, approval: StrategyApproval) {
  if (
    approval.action !== "authorize-rebalance" || !isHash(approval.id) || !isUint(approval.notBefore, 64) ||
    !isUint(approval.expiresAt, 64) || BigInt(approval.notBefore) >= BigInt(approval.expiresAt)
  ) {
    throw Error("invalid-strategy-approval");
  }
  return {
    domain: { ...domain, name: "VennorStrategyApproval" },
    primaryType: "StrategyApproval",
    types: {
      StrategyApproval: [
        { name: "id", type: "bytes32" },
        { name: "curator", type: "address" },
        { name: "vault", type: "address" },
        { name: "configHash", type: "bytes32" },
        { name: "notBefore", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
        { name: "action", type: "string" },
      ],
    },
    message: { ...approval, notBefore: BigInt(approval.notBefore), expiresAt: BigInt(approval.expiresAt) },
  } as const;
}

export interface CustodyApprovalRecord {
  config: StrategyConfig;
  approval: StrategyApproval;
  signature: Hex;
  revoked: boolean;
}

/** lookup is the operator's authenticated, current approvals registry; callers cannot pass a grant to authorize(). */
export class CuratorApprovalAuthority implements AuthoritySource {
  constructor(
    private readonly client: PublicClient,
    private readonly domain: IntentDomain,
    private readonly lookup: (configHash: Hash) => Promise<CustodyApprovalRecord | null>,
  ) {}
  async resolve(decision: DecisionRecord, primaryType: PrimaryType = "Intent") {
    if (!decision.intent || !decision.operatorAuthorization) return null;
    const found = await this.lookup(decision.configHash);
    if (!found || found.revoked !== false) return null;
    const { config, approval, signature } = structuredClone(found);
    if (
      !validateStrategyConfig(config).ok || approval.configHash !== config.configHash ||
      approval.configHash !== decision.configHash ||
      config.authority.sha256 !== decision.operatorAuthorization.sha256 ||
      config.authority.pathOrUri !== decision.operatorAuthorization.pathOrUri ||
      approval.vault.toLowerCase() !== decision.intent.vault.toLowerCase()
    ) return null;
    const block = await this.client.getBlock({ blockTag: "latest" });
    if (!block.hash || block.number === null) return null;
    const blockRef = {
      hash: block.hash,
      number: String(block.number),
      timestamp: String(block.timestamp),
      chainId: String(this.domain.chainId),
    };
    const attestation = hashTypedData(approvalTypedData(this.domain, approval));
    if (
      !await verifyCuratorSignature(
        this.client,
        this.domain.verifyingContract,
        approval.curator,
        attestation,
        signature,
        blockRef,
      )
    ) return null;
    const grant: OperatorGrant = {
      ...approval,
      chainId: blockRef.chainId,
      clearinghouse: this.domain.verifyingContract,
      digest: (primaryType === "FlowIntent" ? hashFlowIntent : hashIntent)(decision.intent, this.domain),
      revoked: false,
    };
    return { config, grant };
  }
}

/** Use a connected EOA wallet; contract curators provide their own wallet-specific signature envelope. */
export function eoaCustody(wallet: WalletClient, account: Address) {
  return {
    async sign(request: CustodyRequest): Promise<Hex> {
      const typedData = request.typedData as Parameters<typeof hashTypedData>[0];
      if (
        request.curator.toLowerCase() !== account.toLowerCase() ||
        BigInt(await wallet.getChainId()) !== request.typedData.domain.chainId ||
        hashTypedData(typedData) !== request.digest
      ) {
        throw Error("custody-account-or-domain-mismatch");
      }
      return wallet.signTypedData({ ...typedData, account });
    },
  };
}
