// Exercise the production evidence parser and both displayed controls against this exact manifest.
import { compareRuns, parseEvidence } from "../web/lib/evidence";

const bytes = await Bun.file(process.argv[2]).arrayBuffer();
const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const data = parseEvidence(JSON.parse(new TextDecoder().decode(bytes)), sha256);
const byId = new Map(data.scenarios.map((scenario) => [scenario.id, scenario]));
if (data.schemaVersion !== 2 || !data.runId || byId.size !== 5) throw new Error("Incomplete benchmark data");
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
console.log(JSON.stringify({ runId: data.runId, sha256, scenarios: [...byId.keys()] }));
