import { readFile } from "node:fs/promises";
import { isAddress, isHash } from "viem";
import type { RunDeployment } from "./workspace-run";

const publicRun: RunDeployment = {
  runner: "0xb3A4cd20f9457D7dB4309Ef1Fc1fff94C9E9ccB3",
  clearinghouse: "0xA020CA9bd75b00dB22334deC47ec1E433c45E311",
  runtimeHash: "0x3c59caf34e0056348f9f68353987a374b1185161ad2439aa90a407d996de2834",
};

export async function workspaceRunDeployment(): Promise<RunDeployment | null> {
  if (!process.env.VENNOR_WEB_DEPLOYMENT) return publicRun;
  const path = process.env.VENNOR_WORKSPACE_RUN;
  if (!path) return null;
  const config = JSON.parse(await readFile(path, "utf8"));
  if (!isAddress(config.runner) || !isAddress(config.clearinghouse) || !isHash(config.runtimeHash)) return null;
  return { runner: config.runner, clearinghouse: config.clearinghouse, runtimeHash: config.runtimeHash };
}
