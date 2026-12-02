// Exercise the production evidence parser and both displayed controls against this exact manifest.
import { compareRuns, flowScenarioId, parseEvidence } from "../web/lib/evidence";

const bytes = await Bun.file(process.argv[2]).arrayBuffer();
const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const raw = JSON.parse(new TextDecoder().decode(bytes));
const data = parseEvidence(raw, sha256);
const byId = new Map(data.scenarios.map((scenario) => [scenario.id, scenario]));
const size = byId.has(flowScenarioId) ? 6 : 5;
if (data.schemaVersion !== 2 || !data.runId || byId.size !== size) throw new Error("Incomplete benchmark data");
for (
  const [enabled, disabled] of [
    ["crossed", "crossing-disabled"],
    ["same-direction-enabled", "same-direction-disabled"],
  ]
) {
  const a = byId.get(enabled), b = byId.get(disabled);
  if (!a || !b || !compareRuns(a, b).comparable) throw new Error("Unusable paired benchmark " + enabled);
}
const standalone = byId.get("standalone");
if (standalone?.executionMode !== "single" || standalone.vaults.length !== 1) {
  throw new Error("Missing standalone vault evidence");
}
const flow = byId.get(flowScenarioId);
if (flow) {
  const rawById = new Map(
    (raw.scenarios as Record<string, unknown>[]).map((s) => [s.id as string, s]),
  );
  const [f, s] = [rawById.get(flowScenarioId)!, rawById.get("standalone")!];
  if (
    flow.executionMode !== "single" || flow.vaults.length !== 1 ||
    f.openingStateDigest !== s.openingStateDigest ||
    JSON.stringify(f.objectiveDigests) !== JSON.stringify(s.objectiveDigests)
  ) throw new Error("Flow scenario does not share the standalone opening state and Intent");
}
console.log(JSON.stringify({ runId: data.runId, sha256, scenarios: [...byId.keys()] }));
