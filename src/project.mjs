import { execFile } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
const { filter, value } = workerData;
const child = execFile(
  "jq",
  ["-c", "--", `first((${filter}) | select(. != null))`],
  { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 65536 },
  (err, out) => {
    parentPort.postMessage(
      err
        ? {
            error:
              err.code === "ENOENT"
                ? "jq is required for tool watches"
                : "jq projection failed or exceeded its limit",
          }
        : { hit: out.trim() },
    );
    parentPort.close();
  },
);
parentPort.once("message", () => child.kill("SIGKILL"));
child.stdin.on("error", () => {});
child.stdin.end(JSON.stringify(value));
