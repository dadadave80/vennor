// Keep the study importer on the same wire contract as the signing and telemetry SDK.
import { validateDecisionRecord, validateLifecycleEvent, validateRFQRecord } from "../sdk/src/records";
const inputs: unknown[] = await Bun.stdin.json();
console.log(JSON.stringify(inputs.map((r) => {
  const schema = typeof r === "object" && r !== null && "schema" in r ? r.schema : null;
  const check = schema === "vennor.decision.v1"
    ? validateDecisionRecord
    : schema === "vennor.rfq.v1"
    ? validateRFQRecord
    : schema === "vennor.request-event.v1"
    ? validateLifecycleEvent
    : null;
  if (!check) return ["unsupported-schema"];
  const result = check(r);
  return result.ok ? [] : result.errors.map((e) => e.path ? e.code + " at " + e.path : e.code);
})));
