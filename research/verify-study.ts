import { validateLifecycleEvents, validateStudyRecord } from "../sdk/src/records";

for (const { study, lifecycle } of await Bun.stdin.json()) {
  for (const result of [validateStudyRecord(study), validateLifecycleEvents(lifecycle)]) {
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
  }
}
