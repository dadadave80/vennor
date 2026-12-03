import { afterEach, expect, test } from "bun:test";
import { GET } from "../app/api/pair/route";

const previous = process.env.VENNOR_COHORT_DEPLOYMENT;
afterEach(() => {
  if (previous === undefined) delete process.env.VENNOR_COHORT_DEPLOYMENT;
  else process.env.VENNOR_COHORT_DEPLOYMENT = previous;
});

test("/api/pair answers 404 JSON for an unknown key or a missing cohort without reading the chain", async () => {
  delete process.env.VENNOR_COHORT_DEPLOYMENT;
  for (const [query, error] of [["?pair=nope", "Unknown pair."], ["?pair=cohort", "No open cohort is configured."]]) {
    const response = await GET(new Request("http://localhost/api/pair" + query));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error });
  }
});
