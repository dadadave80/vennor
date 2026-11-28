# Operator review invitations

**Unsent drafts, 28 November 2026.** The three teams below are candidates selected from their published engineering work. Each invitation concerns the same [15–20 minute review packet](operator-evaluation.md). Dave must approve the actual recipient, channel and final wording before any message or form submission.

## Arrakis · managed liquidity

Proposed recipient: the Arrakis Pro market-making team, via the contact form under “Getting started” on the Arrakis Pro page. The docs describe an issuer setting vault parameters while a strategy rebalances its concentrated liquidity. [Arrakis Pro and contact form entry](https://docs.arrakis.finance/arrakis-pro)

> Hi Arrakis team, I’m David Dada. I’m testing whether two independently managed v4 ranges can rebalance together without either issuer giving up its inventory limits. In one synthetic example a vault sells 1 WETH and an opposite order covers 0.8 WETH. Our original hour of requests found no matches. Would someone who manages issuer liquidity spend 15–20 minutes on the sell-side case? I’d like to know when maintaining depth would make even a two-second wait too costly, and which independent route you would compare against. I can share the two balances, quotes and replay. A redacted example is enough.

## Aperture · rebalance routing

Proposed recipient: the Aperture automation engineering team, via its published general-inquiry email, contact@aperture.finance. Its intent API example compares same-pool and router execution and estimates gas deductions. [Aperture API example and contact listing](https://www.aperture.finance/apertures-intents-api)

> Hi Aperture team, I’m David Dada. Your rebalance example compares a pool route with a router before populating the transaction. I’d value a 15–20 minute review of how we model that choice for Vennor. A curator signs an exact input, output floor and fee cap. The solver can execute it alone after a bounded wait. In our example, only 4.77 USDC per leg separates the paired route from a synthetic standalone quote after modeled network costs. Which costs or inclusion assumptions would change your route selection? I can share the quote inputs and the replay where every request missed a match.

## Aera · constrained execution

Proposed recipient: the Aera guardian integration team, via its published team address, info@aera.finance. Its documentation describes guardian transactions subject to onchain call and calldata constraints. [Aera vault constraints](https://docs.aera.finance/) · [Aera contact](https://docs.aera.finance/contact-us)

> Hi Aera team, I’m David Dada. I’m seeking a guardian engineer’s critique of a v4 LP workflow. A vault curator authorizes a range, exact input, output floor and maximum cost. A funded solver can use that instruction once, through either paired or standalone settlement. The LP retains a separate in-kind exit. Could you spend 15–20 minutes reviewing one local receipt and its signed limits? I’d like to know what a guardian would need to verify before allowing either route in an offline sandbox. The review can use our synthetic example and requires no wallet connection.
