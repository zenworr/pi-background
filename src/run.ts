import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTPUT_KEPT } from "./output.ts";
import { later, cancel } from "./timer.ts";
export function run(j, command, cwd, timeout, onChange, onDone) {
  // Linux refuses a single argument over 128 KiB; longer scripts run from a private temporary file.
  // It is sourced so $0 stays "bash" and there are no positional arguments, as with bash -c; the first line
  // removes the helper variable that names the file.
  let dir;
  const removeScript = () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  };
  let child;
  try {
    let args = ["-c", command];
    if (Buffer.byteLength(command) > 65536) {
      dir = mkdtempSync(join(tmpdir(), "pi-background-"));
      const script = join(dir, "command.sh");
      writeFileSync(script, "unset __pi_background_script\n" + command, {
        mode: 0o600,
      });
      args = [
        "-c",
        '__pi_background_script=$1; set --; . "$__pi_background_script"',
        "bash",
        script,
      ];
    }
    child = spawn("bash", args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    removeScript();
    throw e;
  }
  let deadline,
    drain,
    killed,
    reason,
    code = null,
    signal = null,
    cleanupError;
  function kill() {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") cleanupError = e.code;
    }
  }
  j.stop = (why) => {
    if (
      killed ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      j.state === "draining"
    )
      return false;
    killed = true;
    reason = why;
    j.state = "stopping";
    kill();
    onChange();
    return true;
  };
  child.once("spawn", () => {
    if (!killed) j.state = "running";
    onChange();
  });
  for (const s of [child.stdout, child.stderr])
    s.setEncoding("utf8").on("data", (t) => {
      j.end += t.length;
      j.tail += t;
      if (j.tail.length > OUTPUT_KEPT + 1024 * 1024)
        j.tail = j.tail.slice(-OUTPUT_KEPT);
    });
  child.once("error", (e) => {
    removeScript();
    reason = "start_error";
    j.error = e.code ?? "spawn failed";
  });
  child.once("exit", (c, s) => {
    code = c;
    signal = s;
    cancel(deadline);
    kill();
    j.state = "draining";
    onChange();
    drain = setTimeout(() => {
      j.incomplete = true;
      child.stdout.destroy();
      child.stderr.destroy();
    }, 500).unref();
  });
  child.once("close", (c, s) => {
    removeScript();
    cancel(deadline);
    clearTimeout(drain);
    Object.assign(j, {
      state: "finished",
      exitCode: code ?? c,
      signal: signal ?? s,
      reason: cleanupError
        ? "cleanup_error"
        : (reason ?? (s ? "signal" : "exit")),
      endedAt: Date.now(),
      stop: undefined,
    });
    if (cleanupError) j.error = cleanupError;
    onDone();
  });
  if (timeout) deadline = later(() => j.stop?.("timeout"), timeout * 1000);
}
