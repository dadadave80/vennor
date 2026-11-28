import { type PublicClient, type TransactionReceipt } from "viem";
import { type NormalizedReceipt, normalizeReceipt, type VerifiedDeployment } from "@vennor/sdk";
import type { IndexBlock, IndexHeader, IndexSource } from "./indexer";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Read whole blocks so that indirect vault calls and logless, reverted direct calls are both visible. */
export class RpcIndexSource implements IndexSource {
  private readonly deployment: VerifiedDeployment;

  constructor(
    private readonly client: PublicClient,
    deployment: VerifiedDeployment,
    private readonly sourceRevision: string,
  ) {
    this.deployment = structuredClone(deployment);
    if (!/^[0-9a-f]{40}$/i.test(sourceRevision)) throw Error("invalid-source-revision");
  }

  async head(): Promise<bigint> {
    if (await this.client.getChainId() !== this.deployment.chainId) throw Error("index-chain-mismatch");
    // A different fork may have the same numeric chain ID and CREATE2 addresses.
    const anchor = await this.client.getBlock({ blockHash: this.deployment.blockHash });
    const [canonical, head] = await Promise.all([
      this.client.getBlock({ blockNumber: anchor.number }),
      this.client.getBlock({ blockTag: "latest" }),
    ]);
    if (
      !same(canonical.hash, this.deployment.blockHash) || canonical.number !== anchor.number ||
      head.number < anchor.number
    ) {
      throw Error("index-deployment-anchor-mismatch");
    }
    return head.number;
  }

  async header(height: bigint): Promise<IndexHeader> {
    const b = await this.client.getBlock({ blockNumber: height });
    if (b.number !== height) throw Error("index-height-mismatch");
    return { number: b.number, hash: b.hash, parentHash: b.parentHash };
  }

  async block(header: IndexHeader): Promise<IndexBlock> {
    const block = await this.client.getBlock({ blockHash: header.hash, includeTransactions: true });
    if (
      !same(block.hash, header.hash) || block.number !== header.number ||
      !same(block.parentHash, header.parentHash)
    ) throw Error("index-block-mismatch");
    const transactions: NormalizedReceipt[] = [];
    const seen = new Set<string>();
    let previousLogIndex = -1;
    // eth_getTransactionReceipt works on RPCs without bulk receipt or trace methods.
    // Bounded read concurrency keeps large blocks from exhausting the provider.
    for (let start = 0; start < block.transactions.length; start += 8) {
      const batch = block.transactions.slice(start, start + 8);
      const receipts = await Promise.all(
        batch.map((tx) => this.client.getTransactionReceipt({ hash: tx.hash })),
      );
      for (const [i, tx] of batch.entries()) {
        const index = start + i, receipt = receipts[i]!;
        if (
          tx.transactionIndex !== index || receipt.transactionIndex !== index || !tx.blockHash ||
          !same(tx.blockHash, block.hash) ||
          tx.blockNumber !== block.number || receipt.blockNumber !== block.number ||
          !same(receipt.blockHash, block.hash) ||
          !same(receipt.transactionHash, tx.hash) || seen.has(tx.hash.toLowerCase()) ||
          !same(receipt.from, tx.from) || !same(receipt.to ?? "", tx.to ?? "")
        ) throw Error("index-transaction-mismatch");
        seen.add(tx.hash.toLowerCase());
        const logs: TransactionReceipt["logs"] = [];
        for (const log of receipt.logs) {
          if (
            log.removed || log.logIndex === null || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0 ||
            !log.blockHash || !same(log.blockHash, block.hash) || log.blockNumber !== block.number ||
            !log.transactionHash || !same(log.transactionHash, tx.hash) || log.transactionIndex !== index
          ) throw Error("index-log-mismatch");
          const previous = logs.at(-1);
          if (
            previous && previous.logIndex === log.logIndex && same(previous.address, log.address) &&
            same(previous.data, log.data) && previous.topics.length === log.topics.length &&
            previous.topics.every((topic, j) => same(topic, log.topics[j]!))
          ) continue;
          if (log.logIndex <= previousLogIndex) throw Error("index-log-order");
          previousLogIndex = log.logIndex;
          logs.push(log);
        }
        const value = normalizeReceipt(this.deployment, this.sourceRevision, {
          ...receipt,
          logs,
          chainId: this.deployment.chainId,
        }, tx);
        if (value.ok) transactions.push(value.value);
        else if (!value.errors.every((e) => e.code === "unrelated-transaction")) {
          throw Error("index-receipt-invalid: " + value.errors.map((e) => e.code).join(","));
        }
      }
    }
    const canonical = await this.header(header.number);
    if (!same(canonical.hash, block.hash)) throw Error("index-block-reorganized");
    return { ...header, transactions };
  }
}
