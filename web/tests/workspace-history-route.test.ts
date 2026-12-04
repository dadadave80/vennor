import { expect, test } from "bun:test";
import { GET } from "../app/api/workspace-runs/route";

const caller = "0xdadada4e8038641212262fd94e816d4a57cdc751";
const request = (q: string) => GET(new Request("http://localhost/api/workspace-runs?"+q));
test("bad caller, cursor or scope overrides are 400 with no-store", async () => {
  for (const q of ["", "caller=invalid", `caller=${caller}&cursor=00`, `caller=${caller}&chain=1`, `caller=${caller}&runner=${caller}`, `caller=${caller}&caller=${caller}`]) {
    const res = await request(q);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
});
test("fork configuration cannot return public history", async () => {
  const previous = process.env.VENNOR_WEB_DEPLOYMENT;
  try {
    process.env.VENNOR_WEB_DEPLOYMENT = "../deployments/1301/flow-workspace.json";
    const res = await request(`caller=${caller}`);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(await res.json())).not.toContain("http");
  } finally {
    if (previous===undefined) delete process.env.VENNOR_WEB_DEPLOYMENT; else process.env.VENNOR_WEB_DEPLOYMENT = previous;
  }
});
