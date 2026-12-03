# Quote a Vennor rebalance

A curator wants to sell one vault’s inventory to move its Uniswap v4 position. Public swaps can buy part of that inventory first. An external solver signs the amount it will pay for what remains. The winning solver supplies the buy token, receives the unsold token and pays its own gas. Version 1 has zero explicit solver fee.

Any independent trading desk, including a CoW solver team, can implement this Vennor interface. A curator distributes each request directly to invited solvers. The two-wallet recording used independent test accounts on a disposable Unichain Sepolia fork. CoW Protocol auction participation is separate. [Wallet workspace](/workspace?role=solver#external-solvers) · [Recorded bids and settlement](/replay/solver)

## Connect a quoting service

Start with `GET /api/solver-protocol`. Its JSON gives the deployment identity, token decimals, vaults, actual contract ABIs, signing domains and typed fields. The hosted public deployment uses Unichain Sepolia, chain 1301. A local rehearsal can use the same chain ID. Independently pin the expected deployment block hash, clearinghouse and vault. Confirm the deployment anchor on your RPC and check the clearinghouse’s `eip712Domain()` against discovery before signing. [Machine-readable protocol](/api/solver-protocol)

| Handoff | Exact top-level JSON fields | Signer and meaning |
| --- | --- | --- |
| `vennor-rfq/1` | `schema, chainId, clearinghouse, deploymentBlockHash, intent, intentDigest, signature` | The vault curator signs `VennorRfq` to invite bids. |
| `vennor-quote/1` | `schema, deploymentBlockHash, intentDigest, solver, remainingSell, offeredBuy, expiresAt, signature` | The solver signs `VennorQuote` with its wallet, price, quantity and expiry. |
| `vennor-award/1` | `schema, intentDigest, quoteDigest, signature, awardSignature` | The curator signs `VennorAward` to select this bid (`awardSignature`) and `Intent` to authorize settlement (`signature`). |

All three exchange messages use the `Vennor Solver RFQ` EIP-712 domain, version `1`, with the selected chain and clearinghouse. Each signs `deploymentBlockHash` and `intentDigest`. The bid also signs `solver`, `remainingSell`, `offeredBuy` and `expiresAt`. The award signs `quoteDigest`. To recover an award’s deployment anchor, use its accompanying request. The execution signature uses the separate `VennorClearinghouse` domain, version `1`. Compute `intentDigest` from `Intent` in that settlement domain, or call `hashIntent(intent)` on the expected clearinghouse.

The wire format uses a JSON number for `chainId`, signed JSON numbers for `int24` ticks, a JSON boolean for `sellToken0` and unsigned base-10 **strings** for every `uint` in the intent and quote. Amounts are token atoms. Expiries use Unix seconds from chain time. Use the exact named fields and types in `types.Intent` and `types.VennorQuote` from discovery. Hashes are 32 bytes and signatures are hex bytes with a `0x` prefix.

## Receive the invitation

The shared inbox accepts raw signed JSON with `Content-Type: application/json`. It has no public listing. Anyone with an invitation can read its request and active bids. Wallet invitations use `/workspace?role=solver&vault=A#invite=<id>`. Give your service the 48-character lowercase hexadecimal ID to fetch the room. Use the same host that issued the invitation.

| Request | Body | Successful response |
| --- | --- | --- |
| `GET /api/solver-rfqs` | — | `200 {"available":true}` or `{"available":false}` for storage configuration |
| `POST /api/solver-rfqs` | Raw `vennor-rfq/1` | `201 {"id":"…"}` |
| `GET /api/solver-rfqs/{id}` | — | `200 {"request":{…},"quotes":[…]}` |
| `POST /api/solver-rfqs/{id}` | Raw `vennor-quote/1` | `201 {"quoteDigest":"0x…"}` |

For curator services, generate a private `X-Vennor-Create-Key` for each RFQ. Send it on creation to make a retry recover the same room. The optional value is 32 random bytes encoded as 64 hex characters, without `0x`. Retain the exact value privately through retries. A different key for an existing active request returns 409. Omitting the header makes the server generate a fresh value and prevents recovery via a repeated POST. Give solvers only the invitation.

```sh
# The curator already has a signed request.json
origin=https://usevennor.vercel.app
create_key=$(openssl rand -hex 32)
curl --fail-with-body -sS "$origin/api/solver-rfqs" \
  -H 'Content-Type: application/json' -H "X-Vennor-Create-Key: $create_key" \
  --data-binary @request.json
# An invited solver sets room_id from the invitation and keeps the signed response in quote.json
curl --fail-with-body -sS "$origin/api/solver-rfqs/$room_id"
curl --fail-with-body -sS "$origin/api/solver-rfqs/$room_id" \
  -H 'Content-Type: application/json' --data-binary @quote.json
```

Each room lives for the remaining chain-time validity of the intent, up to 24 hours. It holds up to 64 active quotes, up to eight per solver address. Reposting the same live quote digest is idempotent. POST bodies are limited to 12 KiB. Browser writes require a matching origin. An awarded room stays readable for 15 minutes after it expires, marked `"expired": true`, so its curator can match the settlement; it takes no further quotes. Common responses include 404 for an unknown invite, 410 for expiration, 413 for oversized input, 422 for failed verification, 429 when busy, full or when one request receives more than 30 submissions a minute and 503 for unavailable storage or RPC.

For a portable handoff, a curator sends the signed request JSON or an inline `#rfq=` invitation containing unpadded base64url-encoded UTF-8 JSON. The solver sends its raw signed quote JSON directly back. The app supports up to 32 KiB of request JSON in an inline link and up to 320 KiB per imported file. Use files for large smart-wallet signatures and when the relay is unavailable.

## Price the remaining inventory

1. Verify the RFQ signature against the actual vault curator at a canonical block. Strictly check the expected vault, policy, pool ID, intent digest, time window, epoch and unused nonce. For ERC-1271 accounts check `isValidSignature` at the pinned block with the clearinghouse as caller. Reject an RFQ signature that would also authorize `Intent` or `FlowIntent` on a permissive smart wallet. The SDK performs these signature checks.
2. Read the vault flow, hook order and PoolManager ERC-6909 claims and allowances at the **same** block. For the open matching flow, the remaining escrow equals the lesser of the vault’s sell-token claim balance and its allowance to the hook for that currency ID. A zero allowance while sell claims remain can denote withdrawn permission. Check pause, flow identity, current reference, trading state and signed limits before bidding. The SDK’s `readFlowState` and the wallet’s “Remaining inventory for the solver” use these reads.
3. Choose a payment in atoms of the **buy** token for the entire observed remainder. For a 3 VDB order with 0.249250143989497294 VDB sold through the pool, `remainingSell` is `"2750749856010502706"`. Offering 2.75 VDA means `offeredBuy` is `"2750000000000000000"` with 18-decimal test assets. Use an expiry after the current chain time and no later than the intent deadline. The wallet defaults to at most three minutes.
4. Sign the EIP-712 `VennorQuote` and submit its wire envelope to the invitation endpoint or curator. The following viem snippet assumes you have verified the request and calculated the three decimal strings from fresh state.

```js
const message = {
  deploymentBlockHash: request.deploymentBlockHash,
  intentDigest: request.intentDigest,
  solver: account.address,
  remainingSell: BigInt(remainingSell),
  offeredBuy: BigInt(offeredBuy),
  expiresAt: Number(expiresAt),
}
const signature = await walletClient.signTypedData({
  account, domain: protocol.domains.exchange,
  types: { VennorQuote: protocol.types.VennorQuote },
  primaryType: 'VennorQuote', message,
})
const quote = {
  schema: 'vennor-quote/1', deploymentBlockHash: message.deploymentBlockHash,
  intentDigest: message.intentDigest, solver: message.solver,
  remainingSell, offeredBuy, expiresAt, signature,
}
```

## Settle the selected quote

The curator privately delivers `{"request":{…},"quote":{…},"award":{…}}`. The selected solver verifies all three documents locally, its own address, the current balance, expiry, and eligibility at a fresh canonical block. `award.awardSignature` proves the curator selected this particular quote. `award.signature` is a **bearer execution authorization** for the original intent. A holder can submit any fill plan that passes the original contract limits. The clients enforce the chosen solver, bid rate and bid expiry. Keep the executable packet out of the relay and public artifacts.

If inventory changes before the award, request a fresh bid. After the award, public fills can reduce the final payment. Let `full` be the signed original sale, `observed` the bid’s `remainingSell`, `offered` the bid’s `offeredBuy` and `current` the remaining eligible sale. Use unsigned integer arithmetic.

```js
const planBuy = offered * full / observed
const required = (planBuy * current + full - 1n) / full
```

Approve the clearinghouse for the required buy-token payment if allowance is insufficient. From the account named in the bid, simulate `executeSingle(intent, award.signature, { residualBuy: planBuy, feeQuote: 0n })`. Recheck the deadline before sending the simulated call. The wallet performs these steps with **Import settlement packet**, **Approve exact payment** and **Simulate and settle**. Smart-account solvers can submit through their wallet tooling. The SDK exports `externalSettlementCall` and `simulateSettlement` alongside the typed-data and verification helpers.

## Confirm what the vault received

Return the **mined transaction hash** to the curator. For a multisig or bundler, resolve the wallet transaction ID or user-operation hash to its outer transaction hash. Enter it under **Settlement transaction hash** and choose **Verify settlement**. The verifier authenticates the request and quote at inclusion, verifies the clearinghouse and solver, and matches the actual token transfers and flow credits. It flags inclusion after the offchain quote’s expiry.

A separate fork rehearsal used an ERC-1271 contract wallet as the solver. Its operator submitted the outer transaction, and the wallet paid 3.01 VDA for 3 VDB. [Inspect the contract-wallet receipt](/recordings/contract-solver.json).

For a direct transaction, also match the sender and complete `executeSingle` calldata. For either direct or forwarded execution, recompute `SingleSettled.batchId` as `keccak256(abi.encode(uint8(1), domainSeparator, intent, plan, solver))`. Use the tuple types of the first and third `executeSingle` arguments. Require a single Vennor settlement whose vault event, actual transfers and flow credits reconcile to that plan. Compare the sum of public flow proceeds and solver payment to the curator’s signed minimum for the complete sale.

**Download verification file** produces `{"request":{…},"quote":{…},"transactionHash":"0x…"}`. An observer can use **Verify a completed settlement → Import verification file** on the same deployment to verify that the mined trade matched the signed quote. Private selection evidence remains in `award.awardSignature`, held by the curator and winner. The [recorded example](/replay/solver) links a separate rehearsal summary with both quote digests, the accepted digest, block and transaction hashes.
