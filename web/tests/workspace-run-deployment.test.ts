import { expect, test } from "bun:test";
import { workspaceRunDeployment } from "../lib/workspace-run-deployment";

test("a custom deployment without a run manifest disables the dedicated demo", async () => {
  const previousDeployment = process.env.VENNOR_WEB_DEPLOYMENT;
  const previousRun = process.env.VENNOR_WORKSPACE_RUN;
  try {
    process.env.VENNOR_WEB_DEPLOYMENT = "/tmp/operator-selected-pair.json";
    delete process.env.VENNOR_WORKSPACE_RUN;
    expect(await workspaceRunDeployment()).toBeNull();
    delete process.env.VENNOR_WEB_DEPLOYMENT;
    expect(await workspaceRunDeployment()).toMatchObject({
      runner: "0xb3A4cd20f9457D7dB4309Ef1Fc1fff94C9E9ccB3",
      clearinghouse: "0xA020CA9bd75b00dB22334deC47ec1E433c45E311",
    });
  } finally {
    if (previousDeployment === undefined) delete process.env.VENNOR_WEB_DEPLOYMENT;
    else process.env.VENNOR_WEB_DEPLOYMENT = previousDeployment;
    if (previousRun === undefined) delete process.env.VENNOR_WORKSPACE_RUN;
    else process.env.VENNOR_WORKSPACE_RUN = previousRun;
  }
});
