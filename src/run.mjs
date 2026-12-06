import { spawn } from "node:child_process";
const MAX = 16384;
export function run(j, command, cwd, timeout, onChange, onDone) {
  const child = spawn("bash", ["-c", command], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
      if (j.tail.length > 2 * MAX) j.tail = j.tail.slice(-MAX);
    });
  child.once("error", (e) => {
    reason = "start_error";
    j.error = e.code ?? "spawn failed";
  });
  child.once("exit", (c, s) => {
    code = c;
    signal = s;
    clearTimeout(deadline);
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
    clearTimeout(deadline);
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
  if (timeout)
    deadline = setTimeout(() => j.stop?.("timeout"), timeout * 1000).unref();
}
