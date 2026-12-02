import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { validateDeploymentManifest } from "@vennor/sdk";
import { referenceLabel } from "../lib/client";
import { workspaceDeployment } from "../lib/deployment";
import seeded from "../../deployments/31337/seeded-pair.json";

const previous = process.env.VENNOR_WEB_DEPLOYMENT;
let dir = "";
afterEach(async () => {
  if (previous === undefined) delete process.env.VENNOR_WEB_DEPLOYMENT;
  else process.env.VENNOR_WEB_DEPLOYMENT = previous;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = "";
});
async function select(manifest: unknown) {
  dir = await mkdtemp(join(tmpdir(), "vennor-web-deployment-"));
  const file = join(dir, "manifest.json");
  await writeFile(file, JSON.stringify(manifest));
  process.env.VENNOR_WEB_DEPLOYMENT = file;
  return workspaceDeployment();
}

test("an external-oracle deployment forwards its factory oracle and reference source", async () => {
  const config = await select(seeded);
  expect(config.manifest.factoryOracle).toBe(getAddress(seeded.factoryOracle));
  expect(config.manifest.referenceSource).toBe("external");
  expect(referenceLabel(config.manifest)).toBe("External oracle");
  expect(validateDeploymentManifest(config.manifest).ok).toBe(true);
});

test("a hook-referenced deployment is labelled by its hook and keeps the factory oracle separate", async () => {
  const config = await select({ ...seeded, oracle: seeded.hook });
  expect(config.manifest.oracle).toBe(getAddress(seeded.hook));
  expect(config.manifest.factoryOracle).toBe(getAddress(seeded.factoryOracle));
  expect(config.manifest.referenceSource).toBe("hook");
  expect(referenceLabel(config.manifest)).toBe("Pool hook");
  const again = validateDeploymentManifest(config.manifest);
  expect(again.ok && again.value.referenceSource).toBe("hook");
});

test("a manifest without its factory oracle is refused", async () => {
  const { factoryOracle: _, ...missing } = seeded;
  await expect(select(missing)).rejects.toThrow("Invalid deployment manifest");
});

test("explorer links belong only to the bundled public pair, including on a same-chain fork", async () => {
  delete process.env.VENNOR_WEB_DEPLOYMENT;
  const live = await workspaceDeployment();
  expect(live.publicNetwork).toBe(true);
  const fork = await select({ ...live.manifest, sourceRevision: live.sourceRevision });
  expect(fork.publicNetwork).toBe(false);
});
