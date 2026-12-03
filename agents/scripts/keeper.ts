// One keeper pass for the trading pair: keep a flow resting, publish it to the app's solver relay, award the best
// valid quote and keep the app's keeper-health check green. Run by .github/workflows/keeper.yml every 5 minutes.
//   bun agents/scripts/keeper.ts [--dry-run]
// Environment: KEEPER_PRIVATE_KEY (the trading vaults' curator), UNICHAIN_SEPOLIA_RPC_URL, KEEPER_RELAY_URL,
// KEEPER_MANIFEST, KEEPER_STATE_FILE, KEEPER_CREATE_KEY, KEEPER_AWARD_GRACE_SECONDS. See agents/README.md.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Hex, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { validateDeploymentManifest } from "@vennor/sdk";
import { httpRelay, keeperTick, message, relayCreateKey, viemKeeperChain } from "../src/keeper";

const env = process.env;
const dryRun = process.argv.includes("--dry-run");
const github = env.GITHUB_ACTIONS === "true";
const explorer = "https://unichain-sepolia.blockscout.com";
const bundled = fileURLToPath(new URL("../../deployments/1301/flow-workspace.json", import.meta.url));

function notice(text: string) {
  console.log(github ? "::notice title=Keeper::" + text : text);
}
function fail(text: string): never {
  console.error(github ? "::error title=Keeper::" + text : "Keeper failed: " + text);
  process.exit(1);
}

const manifestPath = env.KEEPER_MANIFEST || bundled;
let manifest: Record<string, unknown>;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  fail("Cannot read the manifest " + manifestPath + ": " + message(error));
}
const parsed = validateDeploymentManifest(manifest);
if (!parsed.ok) fail("The manifest " + manifestPath + " is invalid at " + parsed.errors[0]?.path + ".");
const m = parsed.value;
if (manifest.keeper === undefined) {
  notice("Skipped: the manifest " + manifestPath + " names no keeper. Redeploy with a keeper first (docs/DEMO-REDEPLOY.md).");
  process.exit(0);
}
if (typeof manifest.keeper !== "string" || !isAddress(manifest.keeper)) fail("The manifest's keeper is not an address.");
const keeper = getAddress(manifest.keeper);
const key = env.KEEPER_PRIVATE_KEY?.trim();
if (!key && !dryRun) {
  notice("Skipped: KEEPER_PRIVATE_KEY is not set. Add it as a repository secret to run the keeper.");
  process.exit(0);
}
if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) fail("KEEPER_PRIVATE_KEY must be 0x followed by 64 hex characters.");
const account = key ? privateKeyToAccount(key as Hex) : undefined;
if (account && account.address !== keeper) {
  fail("KEEPER_PRIVATE_KEY controls " + account.address + ", but the manifest's keeper is " + keeper + ".");
}
const rpcUrl = env.UNICHAIN_SEPOLIA_RPC_URL || (m.chainId === 1301 ? "https://sepolia.unichain.org" : "");
if (!rpcUrl) fail("Set UNICHAIN_SEPOLIA_RPC_URL for chain " + m.chainId + ".");
// As in the web app, only the bundled public manifest reads the public explorer.
const publicNetwork = !env.KEEPER_MANIFEST && m.chainId === 1301;
const relayUrl = env.KEEPER_RELAY_URL || "https://usevennor.vercel.app";
const grace = Number(env.KEEPER_AWARD_GRACE_SECONDS || 240);
if (!Number.isFinite(grace) || grace < 0) fail("KEEPER_AWARD_GRACE_SECONDS must be a non-negative number.");
const statePath = env.KEEPER_STATE_FILE ||
  join(tmpdir(), "vennor-keeper-" + m.chainId + "-" + m.clearinghouse.toLowerCase() + ".json");

type State = { firstSeen: Record<string, number> };
function loadState(): State {
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as State;
    return { firstSeen: raw && typeof raw.firstSeen === "object" ? raw.firstSeen : {} };
  } catch {
    return { firstSeen: {} };
  }
}
function saveState(state: State, now: number) {
  const firstSeen = Object.fromEntries(Object.entries(state.firstSeen).filter(([, at]) => now - at < 86_400));
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = statePath + ".tmp";
  writeFileSync(temporary, JSON.stringify({ firstSeen }, null, 2) + "\n");
  renameSync(temporary, statePath);
}

const clock = () => Math.floor(Date.now() / 1000);
const state = loadState();
const domain = {
  name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse,
} as const;
// A dry run without the key reads as the keeper and never signs or sends.
const signer = account ?? {
  address: keeper,
  signMessage: () => Promise.reject(Error("Dry run: no key.")),
  signTypedData: () => Promise.reject(Error("Dry run: no key.")),
} as unknown as NonNullable<typeof account>;

console.log((dryRun ? "Dry run. " : "") + "Keeper " + keeper + " on chain " + m.chainId + ", manifest " + manifestPath +
  ", relay " + relayUrl + ".");
try {
  const report = await keeperTick({
    chain: viemKeeperChain({ rpcUrl, manifest, account: signer, domain, explorer: publicNetwork ? explorer : undefined }),
    relay: httpRelay(relayUrl),
    createKey: account ? await relayCreateKey(account, env.KEEPER_CREATE_KEY || undefined) : undefined,
    firstSeen: state.firstSeen,
    clock,
    awardGraceSeconds: grace,
    maxWaitSeconds: 120,
    dryRun,
    log: (line) => console.log("- " + line),
  });
  if (!dryRun) saveState(state, clock());
  if (env.GITHUB_STEP_SUMMARY) {
    const lines = [
      "### Keeper " + (report.problems.length ? "needs attention" : "ok"),
      ...report.actions.map((line) => "- " + line),
      ...report.notes.map((line) => "- " + line),
      ...report.problems.map((line) => "- **Problem:** " + line),
    ];
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
  if (report.problems.length) fail(report.problems.join(" "));
  console.log(report.actions.length ? "Done: " + report.actions.length + " action(s)." : "Done: nothing needed.");
} catch (error) {
  fail(message(error));
}
