// Local presentation wallet. Run with Bun and the manifest produced by rehearse_workspace_fork.py --keep-alive.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createPublicClient,
  custom,
  decodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hashTypedData,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
} from "viem";
import {
  externalAwardTypedData,
  externalQuoteTypedData,
  externalRfqTypedData,
  externalSolverTypes,
  flowIntentTypedData,
  hashIntent,
  intentTypedData,
  pairClearinghouseAbi,
  strategyVaultAbi,
  validateDeploymentManifest,
  validateIntentWire,
  verifyDeployment,
} from "@vennor/sdk";
import { swapCalldata, swapContracts } from "../lib/trader";
import { draftIntent, managementState } from "../lib/curator";
import publicPair from "../../deployments/1301/flow-pair.json";

const [app, endpoint, manifestFile, ...flags] = process.argv.slice(2);
const solverWindow = flags.includes("--solver");
const smoke = flags.includes("--smoke");
const openingTx = flags.find(flag => flag.startsWith("--opening-tx="))?.slice("--opening-tx=".length);
const loopback = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
assert(
  loopback.test(app) && loopback.test(endpoint) && app !== endpoint && manifestFile &&
    flags.every(flag => flag === "--solver" || flag === "--smoke" || /^--opening-tx=0x[\da-f]{64}$/i.test(flag)),
  "Usage: bun web/scripts/open-rehearsal-wallet.mjs http://127.0.0.1:APP_PORT http://127.0.0.1:RPC_PORT /path/to/workspace.json [--solver] [--smoke] [--opening-tx=0x…]",
);
const same = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const raw = JSON.parse(await readFile(manifestFile, "utf8"));
const manifest = validateDeploymentManifest(raw);
assert(
  manifest.ok && raw.environment === "Disposable Anvil · Unichain Sepolia fork" && raw.chainId === 1301,
  "Choose a retained Anvil workspace manifest.",
);
const m = manifest.value;
for (
  const [fixture, published] of [[m.hook, publicPair.hook], [m.clearinghouse, publicPair.clearinghouse], [
    m.factory,
    publicPair.factory,
  ]]
) {
  assert(!same(fixture, published), "The public pair is not a recording fixture.");
}
let id = 0;
async function rpc(method, params = []) {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  if (!response.ok) throw Error("The local Anvil RPC is unavailable.");
  const reply = await response.json();
  if (reply.error) {
    throw Object.assign(Error(reply.error.message), { code: reply.error.code, data: reply.error.data });
  }
  return reply.result;
}
const client = createPublicClient({
  transport: custom({ request: ({ method, params }) => rpc(method, params) }),
  cacheTime: 0,
});
const artifact = publicPair.snapshot;
async function assertFork() {
  const [version, chain, info, upstream, seed, hookCode] = await Promise.all([
    rpc("web3_clientVersion"),
    rpc("eth_chainId"),
    rpc("anvil_nodeInfo"),
    rpc("eth_getBlockByNumber", ["0x" + artifact.blockNumber.toString(16), false]),
    rpc("eth_getBlockByHash", [m.blockHash, false]),
    rpc("eth_getCode", [m.hook, "latest"]),
  ]);
  assert(
    /anvil/i.test(version) && BigInt(chain) === 1301n &&
      info.forkConfig?.forkBlockNumber === artifact.blockNumber &&
      same(upstream?.hash, artifact.blockHash) && same(seed?.hash, m.blockHash) &&
      BigInt(seed.number) > BigInt(artifact.blockNumber) &&
      same(
        keccak256(hookCode),
        Object.entries(m.runtimeCodeHashes).find(([addr]) => same(addr, m.hook))?.[1],
      ),
    "The retained local fork identity changed.",
  );
  const canonical = await rpc("eth_getBlockByNumber", [seed.number, false]);
  assert(same(canonical?.hash, m.blockHash), "The local pair is no longer on the canonical fork.");
}
await assertFork();
const verified = await verifyDeployment(client, raw);
assert(verified.ok, "Fixture contracts failed Vennor deployment verification.");
const d = verified.value;
const overview =
  await (await fetch(app + "/api/pair", { redirect: "error", signal: AbortSignal.timeout(25000) })).json();
assert(
  overview.chainId === 1301 && overview.publicNetwork === false && same(overview.hook, m.hook),
  "The app must display this exact disposable fork.",
);
const accounts = (await rpc("eth_accounts")).slice(0, 4).map(value => getAddress(value));
assert(
  accounts.length === 4 && new Set(accounts).size === 4 &&
    d.vaults.every((v) => same(v.curator, accounts[0])),
  "Unexpected rehearsal accounts.",
);
const names = ["Curator", "Trader", "Solver", "Liquidity provider"];
const roles = accounts.map((address, i) => ({ name: names[i], address }));
const reads = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBalance",
  "eth_getCode",
  "eth_call",
  "eth_estimateGas",
  "eth_getStorageAt",
  "eth_getLogs",
  "eth_getTransactionReceipt",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_newFilter",
  "eth_getFilterChanges",
  "eth_uninstallFilter",
]);
const permittedVault = new Set([
  "approveOpen",
  "activate",
  "deposit",
  "exit",
  "closeFlow",
  "setManagementPaused",
]);
const permitAbi = parseAbi([
  "function approve(address token,address spender,uint160 amount,uint48 expiration)",
]);
const routerAbi = parseAbi(["function execute(bytes commands,bytes[] inputs,uint256 deadline) payable"]);
const labelVault = (addr) => "Vault " + (same(addr, d.vaults[0].vault) ? "A" : "B");
const stringify = (value) => JSON.stringify(value, (k, v) => typeof v === "bigint" ? String(v) : v, 2);
function signingReview(account, params) {
  const [from, rawTyped] = params;
  assert(
    params.length === 2 && same(from, account),
    "The signature must come from the selected account.",
  );
  const typed = typeof rawTyped === "string" ? JSON.parse(rawTyped) : rawTyped;
  if (Object.hasOwn(externalSolverTypes, typed.primaryType)) {
    const primaryType = typed.primaryType;
    const isQuote = primaryType === "VennorQuote";
    assert(isQuote ? [accounts[2], accounts[3]].some(a => same(a, account)) : same(account, accounts[0]),
      "Choose a funded solver account or the curator for this action.");
    const message = typed.message;
    const fields = externalSolverTypes[primaryType];
    assert(Object.keys(message).length === fields.length && fields.every(field => Object.hasOwn(message, field.name)),
      "Unexpected solver message fields.");
    assert(same(message.deploymentBlockHash, d.blockHash), "Incorrect rehearsal deployment.");
    if (isQuote) assert(same(message.solver, account), "The quote must belong to the active solver.");
    const expected = {
      domain: { name: "Vennor Solver RFQ", version: "1", chainId: BigInt(d.chainId), verifyingContract: d.clearinghouse },
      types: { [primaryType]: fields },
      primaryType, message,
    };
    assert(same(hashTypedData(typed), hashTypedData(expected)), "Incorrect exchange domain or terms.");
    const titles = { VennorRfq: "Invite solvers to quote", VennorQuote: "Sign a solver quote", VennorAward: "Select the solver quote" };
    return { title: titles[primaryType], details: "Offchain solver exchange · " + account + "\n" + stringify(message) };
  }
  assert(same(account, accounts[0]), "Only the selected curator signs vault instructions.");
  const isFlow = typed.primaryType === "FlowIntent";
  assert(isFlow || typed.primaryType === "Intent", "Only a Vennor intent can be signed.");
  const checked = validateIntentWire(typed.message);
  assert(checked.ok, "Invalid intent fields.");
  const intent = checked.value;
  assert(
    same(intent.poolId, d.poolId) &&
      d.vaults.some((v) => same(v.vault, intent.vault) && same(v.policyHash, intent.policyHash)),
    "Unknown vault or mandate.",
  );
  const expected = (isFlow ? flowIntentTypedData : intentTypedData)(intent, d.domain);
  assert(
    same(hashTypedData(typed), hashTypedData(expected)),
    "Signing domain or intent fields differ from this fork.",
  );
  return {
    title: isFlow ? "Sign a resting order" : "Sign a settlement instruction",
    details: labelVault(intent.vault) + " · EIP-712 " + typed.primaryType + "\n" + stringify(intent),
  };
}
function claimReview(account, params) {
  assert(params.length === 2 && typeof params[0] === "string" && same(params[1], account) &&
    [accounts[2], accounts[3]].some(a => same(a, account)), "Choose a funded solver account to claim an award.");
  const text = Buffer.from(params[0].replace(/^0x/, ""), "hex").toString("utf8");
  assert(/^Vennor award claim\nRoom: [\da-f]{48}$/i.test(text), "Only a Vennor award claim can be signed as a message.");
  return { title: "Claim a solver award", details: "Gas-free signature · " + account + "\n" + text };
}
function sendingReview(account, params) {
  assert(params.length === 1 && params[0] && typeof params[0] === "object", "Expected one transaction.");
  const tx = params[0];
  const fields = new Set([
    "from",
    "to",
    "data",
    "gas",
    "gasPrice",
    "maxPriorityFeePerGas",
    "maxFeePerGas",
    "chainId",
    "value",
    "type",
    "nonce",
  ]);
  assert(
    Object.keys(tx).every((k) => fields.has(k)) && same(tx.from, account) && isAddress(tx.to) &&
      BigInt(tx.value ?? 0) === 0n && BigInt(tx.chainId ?? 1301) === 1301n && typeof tx.data === "string",
    "Only local, zero-ETH calls from the selected account are allowed.",
  );
  const to = tx.to;
  let call, summary;
  if (d.vaults.some((v) => same(v.vault, to))) {
    call = decodeFunctionData({ abi: strategyVaultAbi, data: tx.data });
    assert(permittedVault.has(call.functionName), "Unsupported vault action.");
    if (call.functionName === "deposit") {
      assert(same(call.args[3], account), "Select your own deposit receiver.");
    }
    if (call.functionName === "exit") {
      assert(same(call.args[1], account), "Select your own withdrawal receiver.");
    }
    summary = labelVault(to) + " · " + stringify(call.args ?? []);
  } else if (same(to, d.clearinghouse)) {
    call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.data });
    assert(
      ["openFlow", "execute", "executeSingle", "cancelNonce"].includes(call.functionName),
      "Unsupported clearinghouse action.",
    );
    // The signature itself stays out of the recording surface.
    summary = stringify(
      call.args.map((arg) => typeof arg === "string" && arg.length > 66 ? "(curator signature)" : arg),
    );
  } else if (d.currencies.some((token) => same(token, to))) {
    call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    assert(
      call.functionName === "approve" && [
        swapContracts.permit2,
        d.clearinghouse,
        ...d.vaults.map((v) => v.vault),
      ].some((x) => same(x, call.args[0])),
      "Unknown token approval spender.",
    );
    summary = "Spender " + getAddress(call.args[0]) + "\nToken atoms " + call.args[1];
  } else if (same(to, swapContracts.permit2)) {
    call = decodeFunctionData({ abi: permitAbi, data: tx.data });
    assert(
      d.currencies.some((t) => same(t, call.args[0])) && same(call.args[1], swapContracts.router),
      "Unknown token or router approval.",
    );
    summary = stringify(call.args);
  } else if (same(to, swapContracts.router)) {
    call = decodeFunctionData({ abi: routerAbi, data: tx.data });
    const [commands, inputs, deadline] = call.args;
    assert(commands === "0x10" && inputs.length === 1, "Unrecognized router command.");
    const [actions, args] = decodeAbiParameters(parseAbiParameters("bytes,bytes[]"), inputs[0]);
    assert(actions === "0x060c0f" && args.length === 3, "Expected one protected exact-input swap.");
    const [currency, input] = decodeAbiParameters(parseAbiParameters("address,uint256"), args[1]);
    const [, min] = decodeAbiParameters(parseAbiParameters("address,uint256"), args[2]);
    const zeroForOne = same(currency, d.currencies[0]);
    assert(
      same(swapCalldata(d, zeroForOne, input, min, deadline), tx.data),
      "Swap does not match the verified pool or minimum.",
    );
    summary = "Input atoms " + input + "\nMinimum output atoms " + min + "\nExpires " +
      new Date(Number(deadline) * 1000).toISOString();
  } else throw Error("This contract is outside the disposable rehearsal.");
  return { title: "Send " + call.functionName, details: "From " + account + "\nTo " + to + "\n" + summary };
}

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({
  headless: smoke,
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
try {
  const appContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  // Block page-initiated traffic (including attempts to reach the local RPC) outside the exact application origin.
  await appContext.route(
    "**/*",
    (route) => new URL(route.request().url()).origin === app ? route.continue() : route.abort(),
  );
  await appContext.routeWebSocket("**/*", (socket) => {
    if (new URL(socket.url()).origin.replace(/^ws:/, "http:") === app) socket.connectToServer();
    else socket.close();
  });
  const page = await appContext.newPage();
  const controls =
    await (await browser.newContext({ viewport: { width: 760, height: 720 }, serviceWorkers: "block" }))
      .newPage();
  await controls.route("**/*", (route) => route.abort());
  await controls.setContent(`<!doctype html><meta charset=utf-8><title>Vennor rehearsal wallet</title>
<style>body{background:#eff2f7;color:#172141;font:16px system-ui;padding:28px;max-width:660px;margin:auto}h1{font-size:32px}select,button{font:inherit;padding:.65em;margin:.3em 0;border:1px solid #77819a;border-radius:8px}button{cursor:pointer;background:white}#accept{background:#173785;color:white}code,pre{overflow-wrap:anywhere;white-space:pre-wrap}#review{border-top:1px solid #99a5bc}label,code{display:block}button:focus-visible,select:focus-visible{outline:3px solid #e74c39}</style>
<h1>Vennor rehearsal wallet</h1><p>Disposable Anvil fork · chain 1301</p><label>Presentation role <select id="role"></select></label><code id="address"></code>
<button id="show">Return to Vennor</button><section id="review" hidden aria-live="polite"><h2 id="title"></h2><p id="reason"></p><pre id="detail"></pre><button id="reject">Reject</button> <button id="accept">Approve</button></section>`);
  let index = solverWindow ? 2 : 0, connected = false, pending, revision = 0;
  const selected = () => roles[index].address;
  const inApp = (frame) => frame === page.mainFrame() && new URL(frame.url()).origin === app;
  async function publishAccounts() {
    if (!page.isClosed() && inApp(page.mainFrame())) {
      await page.evaluate(
        (list) => window.dispatchEvent(new CustomEvent("vennor:recording-accounts", { detail: list })),
        connected ? [selected()] : [],
      );
    }
  }
  async function cancelPending() {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    current.resolve(false);
    if (!controls.isClosed()) {
      await controls.evaluate(() => {
        document.querySelector("#review").hidden = true;
      });
    }
  }
  await controls.exposeBinding("walletControl", async ({ frame }, action, value) => {
    assert(
      frame === controls.mainFrame() && frame.url() === "about:blank",
      "Wallet controls are isolated.",
    );
    if (action === "role") {
      assert(Number.isInteger(value) && roles[value], "Unknown role.");
      revision++;
      await cancelPending();
      index = value;
      await publishAccounts();
      return selected();
    }
    if (action === "show") {
      await page.bringToFront();
      return;
    }
    assert(action === "reject" || action === "accept", "Unknown confirmation.");
    if (!pending || pending.id !== value) return;
    const entry = pending;
    pending = undefined;
    entry.resolve(action === "accept");
  });
  await controls.evaluate(({ roles, initialRole }) => {
    const el = (id) => document.getElementById(id), select = el("role");
    roles.forEach((r, i) => select.add(new Option(r.name, String(i))));
    select.value = String(initialRole);
    el("address").textContent = roles[initialRole].address;
    select.onchange = async () =>
      el("address").textContent = await window.walletControl("role", Number(select.value));
    el("show").onclick = () => window.walletControl("show");
    for (const id of ["accept", "reject"]) {
      el(id).onclick = () => {
        const review = el("review");
        review.hidden = true;
        window.walletControl(id, Number(review.dataset.id));
      };
    }
  }, { roles, initialRole: index });
  let requestId = 0;
  async function confirm(info) {
    if (pending) throw Error("Complete the pending wallet request first.");
    const id = ++requestId;
    const decision = new Promise((resolve) => {
      pending = { id, resolve };
    });
    try {
      await controls.evaluate(({ info, id, name }) => {
        const el = (id) => document.getElementById(id);
        el("title").textContent = info.title;
        el("reason").textContent = "Selected role · " + name;
        el("detail").textContent = info.details;
        el("review").dataset.id = String(id);
        el("review").hidden = false;
        el("reject").focus();
      }, { info, id, name: roles[index].name });
      await controls.bringToFront();
      if (!await decision) throw Object.assign(Error("User rejected request."), { code: 4001 });
    } finally {
      if (pending?.id === id) pending = undefined;
    }
    if (!page.isClosed()) await page.bringToFront();
  }
  await page.exposeBinding("vennorRehearsalRequest", async ({ frame }, method, params = []) => {
    try {
      assert(
        inApp(frame) && Array.isArray(params) && typeof method === "string",
        "Unsupported requesting page.",
      );
      if (method === "eth_accounts") return { value: connected ? [selected()] : [] };
      if (reads.has(method)) return { value: await rpc(method, params) };
      const current = revision, account = selected();
      if (method === "eth_requestAccounts") {
        if (!connected) await confirm({ title: "Connect rehearsal wallet", details: app + "\n" + account });
        assert(inApp(frame) && revision === current, "The selected role or page changed.");
        connected = true;
        return { value: [account] };
      }
      assert(
        connected && ["eth_signTypedData_v4", "personal_sign", "eth_sendTransaction"].includes(method),
        "This wallet accepts only approved Vennor actions.",
      );
      const info = method === "eth_signTypedData_v4"
        ? signingReview(account, params)
        : method === "personal_sign"
        ? claimReview(account, params)
        : sendingReview(account, params);
      await confirm(info);
      await assertFork();
      assert(
        connected && revision === current && same(selected(), account) && inApp(frame),
        "The selected role or page changed.",
      );
      return { value: await rpc(method, params) };
    } catch (e) {
      return { error: { code: e.code ?? -32602, message: e.message, data: e.data } };
    }
  });
  await page.addInitScript(({ origin }) => {
    if (self !== top || location.origin !== origin) return;
    const listeners = new Map();
    const provider = {
      request: async ({ method, params }) => {
        const res = await window.vennorRehearsalRequest(method, params ?? []);
        if (res.error) throw Object.assign(Error(res.error.message), res.error);
        return res.value;
      },
      on: (name, handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        return provider;
      },
      removeListener: (name, handler) => {
        listeners.get(name)?.delete(handler);
        return provider;
      },
    };
    window.addEventListener(
      "vennor:recording-accounts",
      (e) => listeners.get("accountsChanged")?.forEach((fn) => fn(e.detail)),
    );
    const info = Object.freeze({
      uuid: "1a62a87b-c7cb-4300-b62e-4b0d047b3b30",
      name: "Vennor rehearsal wallet",
      rdns: "local.vennor.rehearsal",
      icon:
        "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cpath fill='%23233a86' d='m2 4 12 23 7-13-4 2L11 4zm17 7 4-7h7l-9 15z'/%3E%3C/svg%3E",
    });
    const announce = () =>
      window.dispatchEvent(
        new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }),
      );
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  }, { origin: app });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      revision++;
      void cancelPending();
      if (!inApp(frame)) connected = false;
    }
  });
  let closing = false;
  const stopped = () => {
    if (closing) return;
    closing = true;
    revision++;
    connected = false;
    void cancelPending().catch(() => {});
    void browser.close();
  };
  page.on("close", stopped);
  controls.on("close", stopped);
  await page.goto(app + "/workspace?role=" + (solverWindow ? "solver" : "curator") + (openingTx ? "&openingTx=" + openingTx : ""));
  await page.bringToFront();
  if (smoke) {
    const probe = (method, params = []) =>
      page.evaluate(async ({ method, params }) => {
        let p;
        window.addEventListener("eip6963:announceProvider", (e) => p = e.detail.provider, { once: true });
        window.dispatchEvent(new Event("eip6963:requestProvider"));
        return p.request({ method, params }).catch((e) => ({ code: e.code }));
      }, { method, params });
    assert.deepEqual(await probe("eth_accounts"), []);
    await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
    const connect = page.getByRole("dialog").getByRole("button", { name: /Vennor rehearsal wallet/i }).click();
    await controls.getByRole("button", { name: "Approve", exact: true }).click();
    await connect;
    await page.getByRole("button", { name: /^Wallet account/i }).waitFor();
    assert.deepEqual(await probe("eth_accounts"), [accounts[index]]);
    if (solverWindow) {
      await controls.getByLabel("Presentation role").selectOption("0");
      await controls.locator("#address").getByText(accounts[0]).waitFor();
    }
    const intent = draftIntent(d, await managementState(client, d, d.vaults[0].vault), 999n);
    const ask = { deploymentBlockHash: d.blockHash, intentDigest: hashIntent(intent, d.domain) };
    const bid = { ...ask, solver: accounts[2], remainingSell: "10", offeredBuy: "11", expiresAt: intent.deadline };
    for (const terms of [flowIntentTypedData(intent, d.domain), intentTypedData(intent, d.domain),
      externalRfqTypedData(ask, d), externalAwardTypedData(ask, bid, d)]) {
      const signed = probe("eth_signTypedData_v4", [accounts[0], stringify(terms)]);
      await controls.getByRole("button", { name: "Reject", exact: true }).click();
      assert.equal((await signed).code, 4001);
    }
    await controls.getByLabel("Presentation role").selectOption("2");
    await controls.locator("#address").getByText(accounts[2]).waitFor();
    const signing = probe("eth_signTypedData_v4", [accounts[2], stringify(externalQuoteTypedData(bid, d))]);
    await controls.getByRole("button", { name: "Reject", exact: true }).click();
    assert.equal((await signing).code, 4001);
    const claim = "0x" + Buffer.from("Vennor award claim\nRoom: " + "ab".repeat(24)).toString("hex");
    const claiming = probe("personal_sign", [claim, accounts[2]]);
    await controls.getByRole("button", { name: "Reject", exact: true }).click();
    assert.equal((await claiming).code, 4001);
    assert((await probe("personal_sign", ["0x" + Buffer.from("anything else").toString("hex"), accounts[2]])).code);
    await controls.getByLabel("Presentation role").selectOption("1");
    await controls.locator("#address").getByText(accounts[1]).waitFor();
    assert.deepEqual(await probe("eth_accounts"), [accounts[1]]);
    assert((await probe("anvil_impersonateAccount", [accounts[0]])).code);
    const before = await rpc("eth_getTransactionCount", [accounts[1], "latest"]);
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [swapContracts.permit2, 1n],
    });
    const send = probe("eth_sendTransaction", [{ from: accounts[1], to: d.currencies[0], data }]);
    await controls.getByRole("button", { name: "Reject", exact: true }).click();
    assert.equal((await send).code, 4001);
    assert.equal(await rpc("eth_getTransactionCount", [accounts[1], "latest"]), before);
    console.log(
      "Passed wallet connection, role switching, restricted RPC and rejection of all five signing types, an award claim and the approval transaction.",
    );
  } else {
    console.log(
      "Recording workspace open. Switch accounts or review requests in the Vennor rehearsal wallet tab. Close either window or press Ctrl-C to finish.",
    );
    process.on("SIGINT", stopped);
    process.on("SIGTERM", stopped);
    await new Promise((resolve) => browser.on("disconnected", resolve));
  }
} finally {
  await browser.close();
}
