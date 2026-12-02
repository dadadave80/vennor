"""Exercise the frontend against a fresh pair on a disposable loopback Unichain Sepolia fork."""
import argparse
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import tempfile
import time
from urllib.request import Request, urlopen

from rehearse_deployment import ROOT, run
from evidence_run import solar_path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="Destination JSON file for local transaction receipts")
    parser.add_argument("--keep-alive", action="store_true", help="Leave the activated fixture running for the wallet demo")
    args = parser.parse_args()
    output = args.output.resolve()
    if output.is_dir():
        parser.error("Choose a receipt file")
    output.parent.mkdir(parents=True, exist_ok=True)
    upstream = json.loads((ROOT / "deployments/1301/fork-input.json").read_text())
    anchor = json.loads((ROOT / "deployments/1301/flow-pair.json").read_text())["snapshot"]
    with socket.socket() as port_socket:
        port_socket.bind(("127.0.0.1", 0))
        port = port_socket.getsockname()[1]
    rpc = f"http://127.0.0.1:{port}"

    def request(method, params=()):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        with urlopen(Request(rpc, body, {"Content-Type": "application/json"}), timeout=15) as response:
            return json.load(response)["result"]

    os.environ["PATH"] = f"{ROOT / 'tooling'}:{os.environ['PATH']}"
    forge = run(["bash", "scripts/resolve-forge.sh"])
    for binary in (forge, "cast", "anvil"):
        if "Commit SHA: 7c15a1dd0ca75f2b4d6d7961ac55aacbe5cf6378" not in run([binary, "--version"]).splitlines():
            raise RuntimeError(f"Use the pinned Foundry v1.10.1 binary for {binary} (see DEPENDENCIES.md).")
    compiler = solar_path()
    with tempfile.TemporaryDirectory(prefix="vennor-workspace-") as temp, tempfile.TemporaryFile("w+") as anvil_log:
        env = {**os.environ, "FOUNDRY_BROADCAST": f"{temp}/broadcast", "FOUNDRY_CACHE_PATH": f"{temp}/cache"}
        process = subprocess.Popen(["anvil", "--host", "127.0.0.1", "--port", str(port), "--silent",
                                   "--chain-id", "1301", "--fork-url", upstream["rpc"],
                                   "--fork-block-number", str(anchor["blockNumber"])], cwd=ROOT, env={**env, "RUST_LOG": "error"},
                                   stdout=anvil_log, stderr=subprocess.STDOUT)
        try:
            for _ in range(120):
                if process.poll() is not None:
                    anvil_log.seek(0)
                    raise RuntimeError("The local fork stopped: " + anvil_log.read()[-1200:])
                try:
                    version = request("web3_clientVersion")
                    break
                except OSError:
                    time.sleep(0.25)
            else:
                raise RuntimeError("The local fork did not start.")
            head = request("eth_getBlockByNumber", ["latest", False])
            if "anvil" not in version.lower() or int(request("eth_chainId"), 16) != 1301 or head["hash"] != anchor["blockHash"]:
                raise RuntimeError("Incorrect Anvil identity, chain, or fork anchor.")
            account = request("eth_accounts")[0]
            subprocess.run([forge, "script", "script/DeployUnichainDemo.s.sol:DeployUnichainDemo", "--offline",
                            "--use", str(compiler), "--sig", "run()", "--rpc-url", rpc, "--sender", account,
                            "--unlocked", "--broadcast", "--skip-simulation", "--disable-block-gas-limit",
                            "--block-gas-limit", "10000000000", "--non-interactive"], cwd=ROOT, env=env, check=True)
            broadcast = Path(temp) / "broadcast/DeployUnichainDemo.s.sol/1301/run-latest.json"
            manifest = Path(temp) / "workspace.json"
            subprocess.run(["bun", "web/scripts/rehearse-fork-workspace.mjs", rpc, str(broadcast), str(manifest), str(output)],
                           cwd=ROOT, env=env, check=True)
            print(f"Local rehearsal receipts saved to {output}", flush=True)
            if args.keep_alive:
                request("anvil_setIntervalMining", [1])
                print(f"Ready for the live rehearsal with test wallets on {rpc} (chain 1301). From the implementation root run:\n"
                      f"cd web && VENNOR_READ_RPC_URL={rpc} VENNOR_WEB_DEPLOYMENT={shlex.quote(str(manifest))} bun run dev\n"
                      "Press Ctrl-C here to stop the fork.", flush=True)
                try:
                    process.wait()
                except KeyboardInterrupt:
                    pass
        finally:
            process.terminate()
            process.wait(timeout=15)


if __name__ == "__main__":
    main()
