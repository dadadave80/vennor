# Redeploy the public demo (operator runbook)

This runbook brings a fresh demo to life on Unichain Sepolia (chain 1301). It deploys a trading pair, a cohort pair that takes deposits for a year, and a `DemoFaucet`. Then it activates the trading pair, makes the opening swap and rests the first flow. Only the operator runs it. No step needs a key in the web app or in this repository.

Each step says whether it was rehearsed. "Fork-rehearsed" means the same commands ran on an Anvil fork of the public head on 3 December 2026. The fork ran the commands as written, with `--account` keystores imported from Anvil dev keys, and moved the fork's clock forward in place of the waits.

## What gets deployed

| Item | Value |
| --- | --- |
| Tokens | New VDA and VDB. The payer is their only minter |
| Trading pair | Seeds of 10,000 VDA and 10,000 VDB per vault. Deposits close 10 minutes after the deploy simulation, and the mandate expires after 365 days. Each vault's management cost budget (`sessionBudgetQuote`) is 1,000 of token1. It never refills: each solver settlement charges its cost (about 0.02 at the keeper's floor, at most the keeper's signed cap of 0.025), and an LP withdrawal shrinks it in proportion to the shares redeemed. At the cap, 96 settlements a day use at most 876 of it in a year |
| Cohort pair | Same factory and tokens with its own mined hook. Deposits stay open for 365 days, and it expires 30 days after that |
| Curators | `CURATOR_A` and `CURATOR_B`. Set both to the keeper address. If they are unset, the script falls back to the payer, so always set them |
| Faucet ETH | `FAUCET_ETH_PER_DRIP` and `FAUCET_ETH_FLOAT` (wei) default to 0. Leave both unset, as decision D2 requires |
| DemoFaucet | Holds 100,000 VDA and 100,000 VDB, enough for 20,000 claims. Each externally owned account can claim 5 VDA and 5 VDB once every 24 hours. Contract callers, including smart-contract wallets, are refused, so one transaction cannot spawn fresh addresses to drain it. The ETH forward is off and the payer owns the faucet |
| Payer | Receives 100 extra VDA and VDB for the opening swap |

## 0. One-time setup

Run these from the repository root at the commit you deploy. Commit first: the manifests record `git rev-parse HEAD` as `sourceRevision`.

```sh
bash script/bootstrap.sh
bun install --frozen-lockfile
export PATH="$PWD/tooling:$PATH"          # pinned forge, cast, anvil and solar
export RPC=https://sepolia.unichain.org   # or your keyed Unichain Sepolia RPC
export OUT="$HOME/vennor-redeploy" && mkdir -p "$OUT"

# Keystores. The payer is a key you already hold. The keeper key is new and curates both pairs.
cast wallet import vennor-payer --interactive     # skip if it already exists
cast wallet new vennor-keeper --eoa               # creates ~/.foundry/keystores/vennor-keeper
export PAYER=$(cast wallet address --account vennor-payer)
export KEEPER=$(cast wallet address --account vennor-keeper)
export CURATOR_A=$KEEPER CURATOR_B=$KEEPER
test "$PAYER" != "$KEEPER" && echo "payer $PAYER, keeper $KEEPER"

cast balance "$PAYER" --ether --rpc-url "$RPC"    # want at least 0.06: deploy gas plus the keeper's float
cast send "$KEEPER" --value 0.05ether --account vennor-payer --rpc-url "$RPC"
cast balance "$KEEPER" --ether --rpc-url "$RPC"   # expect 0.050000000000000000
```

On 3 December, forge estimated 47.9 million gas for the deploy, or 0.000048 ETH at 0.001 gwei before L1 data fees. For steps 4 to 6, forge estimated about 2.8 million gas on the fork.

## 1. Simulate the deploy (no broadcast, run against the public RPC)

```sh
: "${CURATOR_A:?set CURATOR_A}" "${CURATOR_B:?set CURATOR_B}"
forge script script/DeployUnichainDemo.s.sol:DeployUnichainDemo --sig "run()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --disable-block-gas-limit
```

Nothing is sent. The hook salt searches run locally and take about 20 seconds. On 3 December this command, run as written, printed:

```text
Script ran successfully.
== Return ==
factory: address 0x…
hook: address 0x…
Chain 1301
Estimated total gas used for script: 47907996
SIMULATION COMPLETE. To broadcast these transactions, add --broadcast and wallet configuration(s) to the previous command.
```

## 2. Deploy (fork-rehearsed)

```sh
: "${CURATOR_A:?set CURATOR_A}" "${CURATOR_B:?set CURATOR_B}"
forge script script/DeployUnichainDemo.s.sol:DeployUnichainDemo --sig "run()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --disable-block-gas-limit --broadcast --slow
export BROADCAST="$PWD/broadcast/DeployUnichainDemo.s.sol/1301/run-latest.json"
```

Expect "ONCHAIN EXECUTION COMPLETE & SUCCESSFUL." and 20 receipts in `$BROADCAST`, each with status `0x1`. The deployed contracts list should include two `VennorDemoToken`, `VennorDemoOracle`, three deployers, `VennorFactory` and `DemoFaucet`. If the broadcast stops partway, don't rerun the script. The staged factory is bound to the payer's nonce, so send back what you have.

The 10-minute deposit window starts at simulation time. Start step 4 as soon as the window has closed.

## 3. Write both manifests (fork-rehearsed)

This step only reads the chain. It finds the cohort hook from the factory's second `PairCreated` event and the faucet from the broadcast. It checks the compiled `DemoFaucet` ABI against `web/lib/faucet.ts` and validates both manifests.

```sh
bun web/scripts/rehearse-fork-workspace.mjs --manifests "$RPC" "$BROADCAST" "$OUT/flow-workspace.json" "$OUT/cohort-workspace.json"
export VENNOR_HOOK=$(jq -r .hook "$OUT/flow-workspace.json")
export FAUCET=$(jq -r .faucet "$OUT/flow-workspace.json")
export VAULT_A=$(jq -r '.vaults[0].vault' "$OUT/flow-workspace.json")
```

The script makes about 20 parallel reads. If the public RPC answers 503, rerun it, which is safe, or use a keyed RPC. Expect "Wrote the trading manifest to … and the cohort manifest to …", followed by `hook`, `cohortHook`, `faucet`, `keeper` (your keeper address), `factory` and `payer`. Both files carry `environment: "Unichain Sepolia · public testnet"` and the same `faucet`. Only the trading manifest has `keeper`.

## 4. Activate the trading pair (fork-rehearsed)

Wait for the deposit window to close:

```sh
CLOSE=$(jq -r '.vaults[0].policy.depositClose' "$OUT/flow-workspace.json")
while [ "$(cast block latest -f timestamp --rpc-url "$RPC")" -le "$CLOSE" ]; do sleep 15; done
```

Next, each curator consents to opening for one hour, and both vaults activate. The keeper key signs:

```sh
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "activate()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-keeper --sender "$KEEPER" --broadcast --slow
```

Expect four receipts: two `approveOpen` and two `activate`.

## 5. Opening swap, within one hour of step 4 (fork-rehearsed)

The payer swaps 0.001 of token0 for token1, which opens trading. `true` is `zeroForOne`, and token0 is whichever of VDA and VDB has the lower address. The script approves Permit2 and the Universal Router as needed.

```sh
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "swap(bool,uint256)" true 1000000000000000 \
  --use "$(command -v solar)" --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --broadcast --slow
```

## 6. Rest the first flow, at least 61 seconds after step 5 (fork-rehearsed)

Vault A's curator signs a FlowIntent to sell 2 tokens for one hour, inside a band of ±0.5% centred on the hook's reference price. It picks the side the keeper picks: a token whose idle balance is worth more than 20% of the vault first (none is, right after activation), else token0 while the reference tick is above 0 and token1 at or below it. The opening swap sold token0, so the tick is at or below 0 and this first flow sells 2 of token1, the token step 5 bought. Without the wait, the call can revert `TooSoon()`, because a flow opens only `minRebalanceInterval` (60 seconds) after activation, and the script requires a later second than the opening swap. From then on, the keeper re-posts flows (see [Keeper](#keeper)). With `--account`, forge signs the intent with the keystore key (`vm.sign`), as it did on the fork. When forge holds no key for the curator, the script asks the node to sign through `eth_signTypedData_v4` instead. It recovers the signer either way before sending.

```sh
sleep 61
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "openFlow()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-keeper --sender "$KEEPER" --broadcast --slow
```

To rest the next flow by hand before the keeper runs: once the hour has passed, anyone can close the lapsed flow. Then repeat step 6 after 61 seconds. This was fork-rehearsed.

```sh
cast send "$VAULT_A" "closeFlow()" --account vennor-keeper --rpc-url "$RPC"
```

## 7. Read-only checks (fork-rehearsed)

```sh
cast call "$VENNOR_HOOK" "mark()(int24,uint48,uint48,bool)" --rpc-url "$RPC"          # last line: true (trading open)
cast call "$VAULT_A" "phase()(uint8)" --rpc-url "$RPC"                                 # 1 (Active)
cast call "$VAULT_A" "flow()(bool,bool,uint64,uint256,uint256,bytes32)" --rpc-url "$RPC" # first line: true
cast call "$FAUCET" "amounts()(uint256,uint256,uint256)" --rpc-url "$RPC"              # 5e18, 5e18, 0
for T in $(jq -r '.currencies[]' "$OUT/flow-workspace.json"); do
  cast call "$T" "balanceOf(address)(uint256)" "$FAUCET" --rpc-url "$RPC"             # 100000e18 each
done
```

On the fork, a new account holding only ETH then called `drip()` and received 5 VDA and 5 VDB. A second `drip()` reverted `DripCooldown(nextAt)`. The same account's `fillSwap` through the Universal Router filled the resting order with status 1. The public stranger journey belongs to the wave 4 gate, so this runbook does not send it.

Then check the app. Until this runbook has run, the bundled public manifest shows trading not opened and both vaults in Setup, so every home card says "Watch it" with its reason; once trading opens, the trader and solver cards flip to "Try it", and the LP card does too when the cohort manifest is served (`VENNOR_COHORT_DEPLOYMENT`). `bun web/scripts/review-public.mjs <app origin>` runs against whatever manifest the app serves. It needs Playwright: set `PLAYWRIGHT_MODULE` as in `web/README.md` if `playwright` is not installed. With no env it reads the public manifest and asserts the seed-transaction and verified-hook-source links point at the served hook. With the rehearsal env (a fork manifest) it asserts those explorer links are absent, because the fork's contracts are not on Blockscout.

## Keeper

The keeper is one GitHub Actions job, `.github/workflows/keeper.yml`, that runs `bun agents/scripts/keeper.ts` every 5 minutes. Each run is a single idempotent pass with the keeper key, which is the trading vaults' curator:

- If vault A has no flow resting, it opens one. The flow is the same as step 6: sell 2 tokens for one hour inside a band of ±0.5% centred on the reference price at the open, so an order rests at any price inside the position range. Public fills happen off the pool curve and take only the swaps on the order's own side, so the keeper sells the rich token: token0 while the reference tick is above 0, token1 at or below it. The order absorbs the buyers who push the price further from 1, and the trades that bring it back move the curve. A token whose idle balance is worth more than 20% of the vault is sold first, whatever the price. When the open flow has less than 5 minutes left, has nothing left to fill (public swaps bought it all, or a pause withdrew the rest), or the reference has left its signed band, the keeper closes it first and opens the next one around the current price. A solver's settlement restarts the vault's `minRebalanceInterval` (60 seconds), so after one the keeper waits in the same run before it opens the next flow.
- It publishes the resting flow as a public solver request on the app's relay (`https://usevennor.vercel.app/api/solver-rfqs`). The relay create key is derived from the keeper key, so every run gets back the same request.
- It skips publishing, and fails the run with "Solver budget exhausted", when vault A's `remainingBudgetQuote` is below the keeper's signed action cost of 0.025. No solver could settle then, so the alert fires instead of the solver role going quiet. Flows keep resting for public fills. The budget never refills; only a redeploy resets it. Each settlement charges its cost, at most about 1% of the 2-token notional at the keeper's floor (0.02 near a price of 1, 0.0226 at the position range's edge) and never more than the 0.025 cap. That is at most 0.025 × 96 × 365 = 876 a year at 96 settlements a day. An LP withdrawal also shrinks the budget, in proportion to the shares redeemed; a subscription never adds to it. On the trading pair, the seed LP withdrawing would shrink the keeper's solver budget.
- It awards the best valid quote that an earlier run already saw. Each run stores the quotes it has seen in the Actions cache. A quote is therefore awarded on the run after the one that first sees it, **5 to 10 minutes after the solver quotes** when runs start on time. GitHub often starts scheduled runs 5 to 15 minutes late, so the app says the wait can be longer, and a quote on a keeper request lasts 45 minutes (never past the request's deadline) so it can outlive two late runs. The keeper skips a quote with under 2 minutes left, so the solver always has time to settle.
- It keeps the app's "Keeper online" check green. The check reads the keeper's latest sent transaction on Blockscout and requires it to be under 90 minutes old, with a balance of at least 0.005 ETH. Re-posting the hourly flow normally counts as that transaction. If the keeper has sent nothing for 30 minutes, it sends itself 0 ETH as a heartbeat.
- It holds, closing the flow and failing the run, which is the alert, when the spot is more than `maxSpotDeviation` ticks from the reference or the reference is outside the vault's position range. A spot gap clears on its own within minutes, because the reference follows the spot at one tick a second. It never pauses the vault or revokes consent. Flows resume on the first run after the hold clears. Meanwhile the app's pair panel, keeper card and solver desk say that no order rests and why. If the price stays outside the position range, see [Price stuck outside the position range](#price-stuck-outside-the-position-range).
- It fails the run when idle inventory comes within 500 bps of the mandate's `maxIdleBps` (5,000). Every new flow would revert `InventoryLimitExceeded` past it, so a curator rebalance is due.
- A balance under 0.005 ETH also fails the run, after the work is done.

### Turn it on

1. Merge the workflow to the default branch. GitHub runs schedules only from the default branch.
2. Copy `$OUT/flow-workspace.json` from step 3 to `deployments/1301/flow-workspace.json` and commit it. Until the bundled manifest names a `keeper`, every run exits 0 with "Skipped: … names no keeper yet", so the workflow is safe to merge before the redeploy.
3. Check that the production app has its solver store. `curl -s https://usevennor.vercel.app/api/solver-rfqs` must print `{"available":true}`. Until it does, every keeper run rests the flow but fails at the relay step.
4. Add the key last as a repository secret named `KEEPER_PRIVATE_KEY` (Settings → Secrets and variables → Actions → New repository secret). Print the key once from the keystore, then paste it into the secret form:

   ```sh
   cast wallet decrypt-keystore vennor-keeper
   ```

   Never put this key in Vercel, in a file in the repository, or in a chat. Without the secret, every run exits 0 with "Skipped: the KEEPER_PRIVATE_KEY secret is not set."
5. Optional: add `UNICHAIN_SEPOLIA_RPC_URL` as a second secret with a keyed RPC. Without it the keeper uses the public sequencer RPC.
6. Start the first run by hand: Actions → Keeper → Run workflow.

### Check a run

Open Actions → Keeper → the latest run. The "Run one keeper pass" step prints each action with its transaction hash, and the run summary lists the actions, notes and problems. A green run with "Done: nothing needed." means the flow is resting and the request is listed. On the app, the Solver role lists the request under "Open requests", and the pair panel shows the keeper as online.

To see what the next run would do without signing or sending anything, run this from the repository root. It needs no key:

```sh
bun agents/scripts/keeper.ts --dry-run
```

### Price stuck outside the position range

The keeper's band follows the price, so it rests an order at any reference inside the vault's position range (ticks -1200 to 1200, prices about 0.887 to 1.128) with no owner action. Fills and solver settlements happen outside the pool curve, so nothing the keeper does moves the pool price. A swap that would leave the pool with no in-range liquidity reverts `LiquidityExhausted`, so while both vaults keep this same range the price cannot leave it. If the reference is ever outside the range anyway, the keeper fails every run until someone swaps the price back inside. A soak on the fork measured about 17 of token0 in net one-way swap volume per tick. The payer's 100 extra tokens move the price only about 6 ticks, so the payer mints more first. The payer is the tokens' only minter.

```sh
cast call "$VENNOR_HOOK" "read()(uint256,int24,uint64)" --rpc-url "$RPC"   # price (1e18 = 1), reference tick, time
export TOKEN0=$(jq -r '.currencies[0]' "$OUT/flow-workspace.json") TOKEN1=$(jq -r '.currencies[1]' "$OUT/flow-workspace.json")
# Swap about 17 tokens per tick back inside the range. Example: the reference tick is 1,350, so move about 2,600.
AMOUNT=2600000000000000000000
# Tick above the range: token0 is rich, so sell token0 into the pool.
cast send "$TOKEN0" "mint(address,uint256)" "$PAYER" "$AMOUNT" --account vennor-payer --rpc-url "$RPC"
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "swap(bool,uint256)" true "$AMOUNT" \
  --use "$(command -v solar)" --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --broadcast --slow
# Tick below the range: mint token1 instead and swap the other way.
#   cast send "$TOKEN1" "mint(address,uint256)" "$PAYER" "$AMOUNT" --account vennor-payer --rpc-url "$RPC"
#   forge script ... --sig "swap(bool,uint256)" false "$AMOUNT" ...
```

The swap moves the spot at once, but the reference follows it at a limited rate, about one tick a second. A 150-tick correction therefore takes a few minutes to show in `read()`, and until the reference is within `maxSpotDeviation` (29 ticks) of the spot the keeper keeps failing on spot deviation. Wait about one second per tick moved, then read again before deciding on any second, smaller swap, so you don't overshoot. The next keeper run that sees the reference inside the range and close to the spot opens a flow again, centred on that price, with no other action. On the fork, `mint` and `swap(bool,uint256)` ran as above, and about 17 tokens moved the price one tick (300 moved it 18 ticks, 3,000 moved it 173). From inside the range, the 2,600 above moved the spot 150 ticks, a keeper dry run then reported the spot-deviation hold, and after the reference caught up the next run opened a flow again. A swap back from outside the range was not rehearsed, because a swap cannot push the price out of it.

### Limits

- GitHub may start scheduled runs late, or skip them, when its runners are busy. The app's health check allows for six missed runs. The concurrency group keeps runs from overlapping, so a late run queues behind the one in progress.
- GitHub disables the schedules of a public repository after 60 days without activity. Re-enable the workflow on the Actions tab if that happens.
- On a **private** repository, every run bills at least one Actions minute. A 5-minute schedule is 288 runs a day, about 8,640 minutes a month. That is over the free Actions quota of a private repository (2,000 minutes a month on GitHub Free), so the runs stop or start billing partway through the month. There are three ways out. Make the repository public, where standard runners are free. Run the keeper from a small public repository that holds only the workflow, the agents package and the manifest, with the key as that repository's secret. Or set an Actions budget in the account's billing settings that covers the minutes. Keep the 5-minute schedule: the award delay and the app's keeper check assume it.
- Each failed run sends the usual GitHub failure notification. For a scheduled workflow, that goes to the account that last changed its cron line.
- A run sends at most two transactions, a close and an open, and usually none. Start with the 0.05 ETH from step 0 and top up when a run reports a low balance.
- One request takes one award. If the winning solver never settles, the request stays awarded until the flow nears its deadline. The keeper then replaces the flow, which posts a fresh request.

## Option b: add a faucet to the current pair

Use this path only if the redeploy is skipped. The sender must be the current tokens' minter, which is the old payer.

```sh
export VENNOR_HOOK=0x9e929181cBbEc28CACb3718B2196F552Da392Ac8
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "deployFaucet()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --broadcast --slow
export VENNOR_FAUCET=<address printed under "== Return ==">
forge script script/DemoLifecycle.s.sol:DemoLifecycle --sig "fundFaucet()" --use "$(command -v solar)" \
  --rpc-url "$RPC" --account vennor-payer --sender "$PAYER" --broadcast --slow
```

Both steps were fork-rehearsed against a freshly deployed pair: `fundFaucet()` minted 100,000 of each token, and the new faucet paid 5 of each per claim and was owned by the sender. Against this pair, `fundFaucet()` from any other sender reverts `NotMinter()`.

**Refill.** A faucet holding 100,000 of each token pays 20,000 claims before it reports `FaucetEmpty()`. To refill any faucet, run `fundFaucet()` as above with `VENNOR_HOOK` naming its pair and `VENNOR_FAUCET` naming the faucet. The sender must be that pair's payer. For the redeployed faucet, keep step 3's `VENNOR_HOOK`, run `export VENNOR_FAUCET=$FAUCET` and skip the `deployFaucet()` command. This was fork-rehearsed and doubled the faucet's balances to 200,000 of each.

## Send back

- The commit SHA you deployed from (`git rev-parse HEAD`).
- `$OUT/flow-workspace.json` and `$OUT/cohort-workspace.json`.
- These broadcast records, which hold transaction hashes and receipts and no keys: `broadcast/DeployUnichainDemo.s.sol/1301/run-latest.json`, plus `activate-latest.json`, `swap-latest.json` and `openFlow-latest.json` under `broadcast/DemoLifecycle.s.sol/1301/`. Rerunning a stage, such as step 6 or a recovery swap, overwrites its `-latest.json`. Forge also keeps every run there as `run-<timestamp>.json`, so send those too. Never send anything from `cache/`.
- The keeper address. Add its key as the `KEEPER_PRIVATE_KEY` GitHub Actions secret (see [Keeper](#keeper)). Never put it in Vercel.
- The output of the step 7 checks.

## Rehearse locally first (optional)

```sh
python3 script/rehearse_workspace_fork.py --output /tmp/vennor-fork.json
```

This rehearsal deploys on an Anvil fork with a separate payer. It writes both manifests and runs the LP deposit, activation and opening swap. A stranger then claims from the faucet and fills the resting order. It also covers solver settlement, a partial LP exit and a cohort deposit. Add `--keep-alive` to keep the fork running for the web app, which prints the `bun run dev` command. With `--keep-alive --public-room`, the fork curator posts one public curator request to that app's relay once it answers. It is a curator request on vault B, where the keeper rests no order, and the fork curator awards it from the link the script prints. Like the keeper's, it sells 2 tokens for one hour on the side the keeper would pick (a heavy idle token first, else token0 above reference tick 0 and token1 at or below it), inside the keeper's band centred on the reference, so a stranger's single faucet drip (5 VDA + 5 VDB) covers a winning quote with headroom.
