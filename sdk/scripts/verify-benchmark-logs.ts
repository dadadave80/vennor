/** Re-decode stored Foundry log bytes independently of the benchmark's Solidity serializer. */
import {
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  erc20Abi,
  type Hex,
  keccak256,
  parseAbiParameters,
  toEventSelector,
} from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "../src/abi";

const logType = parseAbiParameters("(bytes32[] topics, bytes data, address emitter)[]");
const tokenTransfer = toEventSelector("Transfer(address,address,uint256)");
const sessionFinished = toEventSelector("SessionFinished(bytes32,uint256,uint256,uint256)");
const flowClosed = toEventSelector("FlowClosed(bytes32,uint256,uint256,uint256)");
const flowScenario = "flow-then-settle";
type Raw = Record<string, unknown>;
function same(a: unknown, b: unknown) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}
function check(ok: unknown, msg: string) {
  if (!ok) throw Error(msg);
}
function verify(r: Raw) {
  const abi = r.recordedLogsAbi as Hex;
  check(keccak256(abi) === r.logDigest, "raw log digest mismatch");
  const [logs] = decodeAbiParameters(logType, abi);
  check(encodeAbiParameters(logType, [logs]) === abi, "noncanonical log ABI");
  const legs = r.executionMode === "single" ? ["A"] : ["A", "B"];
  let n = 0, complete = false;
  const moves: string[] = [], expected: string[] = [];
  const ledger = (token: unknown, from: unknown, to: unknown, amount: unknown) =>
    [token, from, to, amount].map((x) => String(x).toLowerCase()).join("/");
  const sessions = new Set<string>();
  const flow = r.id === flowScenario;
  check(flow === ("flowLogsAbi" in r), "flow fill logs outside the flow scenario");
  let closed: { flowId: Hex; sold: bigint; bought: bigint; lossQuote: bigint } | undefined;
  let flowSell = 0n;
  let settled = false;
  for (const e of logs) {
    const topics = e.topics as [Hex, ...Hex[]];
    if (same(e.emitter, r.clearinghouse)) {
      const event = decodeEventLog({ abi: pairClearinghouseAbi, data: e.data, topics, strict: true });
      check(!complete, "unexpected event after terminal");
      if (event.eventName === "FlowSettled") {
        const a = event.args;
        check(flow && !settled && n === 0 && closed, "flow settlement without its close");
        check(same(a.vault, r.vaultA) && same(a.batchId, r.batchId), "wrong flow vault or batch");
        check(
          a.flowSell === closed!.sold && a.flowBuy === closed!.bought && same(a.flowSell, r.flowSellA) &&
            same(a.flowBuy, r.flowBuyA),
          "FlowSettled disagrees with FlowClosed or the record",
        );
        flowSell = a.flowSell;
        settled = true;
      } else if (event.eventName === "VaultSettled") {
        const suffix = legs[n++], a = event.args;
        check(
          suffix && same(a.vault, r["vault" + suffix]) && same(a.batchId, r.batchId),
          "wrong event vault or batch",
        );
        for (
          const field of [
            "sold",
            "matchedSell",
            "matchedBuy",
            "residualSell",
            "residualBuy",
            "liquidity",
          ] as const
        ) check(same(a[field], r[field + suffix]), field);
        for (
          const [field, prefix, tail] of [
            ["before0", "before", "0"],
            ["before1", "before", "1"],
            ["after0", "after", "0"],
            ["after1", "after", "1"],
            ["explicitFeeQuote", "explicitFee", "Quote"],
            ["chargedCostQuote", "chargedCost", "Quote"],
          ] as const
        ) check(same(a[field], r[prefix + suffix + tail]), field);
        if (flow && r.sellToken0A === true) {
          check(same(a.sold + flowSell, r.grossRequestedBase0), "sold plus flowSell is not the requested size");
        }
        const sell = r.sellToken0A;
        const direction = suffix === "A" ? sell : r.sellToken0B;
        const sold = direction ? r.token0 : r.token1, bought = direction ? r.token1 : r.token0;
        const peer = suffix === "A" ? r.vaultB : r.vaultA;
        if (a.matchedSell) expected.push(ledger(sold, a.vault, peer, a.matchedSell));
        if (a.residualSell) expected.push(ledger(sold, a.vault, r.solver, a.residualSell));
        if (a.residualBuy) expected.push(ledger(bought, r.solver, a.vault, a.residualBuy));
        if (a.explicitFeeQuote) expected.push(ledger(r.token1, a.vault, r.solver, a.explicitFeeQuote));
      } else if (event.eventName === "BatchSettled" || event.eventName === "SingleSettled") {
        check(
          n === legs.length && same(event.args.priceWad, r.priceWad) && same(event.args.solver, r.solver) &&
            same(event.args.batchId, r.batchId),
          "terminal identity",
        );
        if (event.eventName === "BatchSettled") {
          check(
            legs.length === 2 && same(event.args.matched0, r.matched0) &&
              same(event.args.matched1, r.matched1) && event.args.crossingEnabled === r.crossingEnabled,
            "batch completion",
          );
        } else check(legs.length === 1 && same(event.args.vault, r.vaultA), "single completion");
        complete = true;
      } else throw Error("unexpected clearinghouse event");
    } else if ((same(e.emitter, r.token0) || same(e.emitter, r.token1)) && topics[0] === tokenTransfer) {
      const { args } = decodeEventLog({
        abi: erc20Abi,
        eventName: "Transfer",
        data: e.data,
        topics,
        strict: true,
      });
      if (same(args.from, r.poolManager) || same(args.to, r.poolManager)) {
        const vault = same(args.from, r.poolManager) ? args.to : args.from;
        check(legs.some((l) => same(r["vault" + l], vault)), "unrelated vault pool transfer");
        continue;
      }
      moves.push(ledger(e.emitter, args.from, args.to, args.value));
    } else if (legs.some((l) => same(e.emitter, r["vault" + l])) && topics[0] === sessionFinished) {
      const event = decodeEventLog({
        abi: strategyVaultAbi,
        eventName: "SessionFinished",
        data: e.data,
        topics,
        strict: true,
      });
      const l = legs.find((l) => same(e.emitter, r["vault" + l]))!;
      check(
        !sessions.has(l) && same(event.args.batchId, r.batchId) &&
          same(event.args.chargedCostQuote, r["chargedCost" + l + "Quote"]) &&
          same(event.args.remainingBudgetQuote, r["remainingBudget" + l + "Quote"]) &&
          same(event.args.positionEpoch, r["positionEpoch" + l]),
        "session budget or epoch mismatch",
      );
      sessions.add(l);
    } else if (same(e.emitter, r.vaultA) && topics[0] === flowClosed) {
      const event = decodeEventLog({ abi: strategyVaultAbi, eventName: "FlowClosed", data: e.data, topics, strict: true });
      check(flow && !closed && same(event.args.flowId, r.flowId), "unexpected flow close");
      check(same(event.args.lossQuote, r.flowLossAQuote), "flow loss mismatch");
      closed = event.args;
    }
  }
  check(flow === settled, "flow scenario settlement incomplete");
  if (flow) verifyFills(r);
  check(complete && sessions.size === legs.length, "incomplete local event sequence");
  check(
    JSON.stringify(expected.sort()) === JSON.stringify(moves.sort()),
    "ERC20 trade transfers disagree with settlement legs",
  );
}
/** The open-and-fill window: one FlowOpened for this flow, and the summed OrderFilled equal the settled flow amounts. */
function verifyFills(r: Raw) {
  const abi = r.flowLogsAbi as Hex;
  check(keccak256(abi) === r.flowLogDigest, "flow log digest mismatch");
  const [logs] = decodeAbiParameters(logType, abi);
  check(encodeAbiParameters(logType, [logs]) === abi, "noncanonical flow log ABI");
  let sold = 0n, bought = 0n, opened = 0;
  for (const e of logs) {
    const topics = e.topics as [Hex, ...Hex[]];
    if (same(e.emitter, r.hook)) {
      const event = decodeEventLog({ abi: vennorHookAbi, data: e.data, topics, strict: true });
      if (event.eventName !== "OrderFilled") continue;
      check(same(event.args.vault, r.vaultA), "fill for another vault");
      sold += event.args.sold;
      bought += event.args.bought;
    } else if (same(e.emitter, r.clearinghouse)) {
      const event = decodeEventLog({ abi: pairClearinghouseAbi, data: e.data, topics, strict: true });
      check(event.eventName === "FlowOpened" && same(event.args.flowId, r.flowId) && same(event.args.vault, r.vaultA), "unexpected clearinghouse event in the fill window");
      opened++;
    }
  }
  check(opened === 1 && sold > 0n, "fill window without one opening and a fill");
  check(same(sold, r.flowSellA) && same(bought, r.flowBuyA), "OrderFilled sums disagree with the settled flow");
}
for (const r of JSON.parse(await Bun.stdin.text())) verify(r);
