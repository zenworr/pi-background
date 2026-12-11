import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
const { filter, value } = workerData;
// The newline keeps a trailing jq comment in the filter from swallowing the closing parenthesis.
const program = `first((${filter}
) | select(. != null))`;
// Linux refuses a single argument over 128 KiB, so long filters go through a private file.
let dir, args;
try {
  if (Buffer.byteLength(program) > 65536) {
    dir = mkdtempSync(join(tmpdir(), "pi-background-"));
    writeFileSync(join(dir, "filter.jq"), program, { mode: 0o600 });
    args = ["-c", "--from-file", join(dir, "filter.jq")];
  } else args = ["-c", "--", program];
} catch (e) {
  if (dir) rmSync(dir, { recursive: true, force: true });
  parentPort.postMessage({ error: `jq setup failed: ${e.message}` });
  parentPort.close();
  process.exit(0);
}
// The timeout only stops a filter that never ends (e.g. an infinite generator); output size is unlimited.
const child = execFile(
  "jq",
  args,
  { timeout: 300000, killSignal: "SIGKILL", maxBuffer: Infinity },
  (err, out) => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    parentPort.postMessage(
      err
        ? {
            error:
              err.code === "ENOENT"
                ? "jq is required for tool watches"
                : err.killed
                  ? "jq filter did not finish within 5 minutes"
                  : `jq failed: ${String(err.message).trim()}`,
          }
        : { hit: out.trim() },
    );
    parentPort.close();
  },
);
parentPort.once("message", () => child.kill("SIGKILL"));
child.stdin.on("error", () => {});
child.stdin.end(JSON.stringify(value));
