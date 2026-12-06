// Isolate extension pipe cost from terminal drawing. Not a substitute for PTY latency.
import extension from "../src/index.mjs";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
const handlers = {},
  tools = {},
  ctx = {
    sessionManager: { getSessionId: () => "bench" },
    cwd: process.cwd(),
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
extension({
  events: { on() {}, emit() {} },
  on(n, f) {
    handlers[n] = f;
    return () => {};
  },
  registerCommand() {},
  registerTool(t) {
    tools[t.name] = t;
  },
});
handlers.session_start({}, ctx);
const call = async (n, p) =>
  (
    await tools["background_" + n].execute(
      "bench",
      p,
      undefined,
      undefined,
      ctx,
    )
  ).structuredContent;
for (const [label, cmd] of [
  ["baseline", null],
  ["quiet", "sleep 10"],
  ["flood", "yes 0123456789"],
]) {
  const job = cmd && (await call("run", { command: cmd }));
  try {
    let start = performance.now(),
      gaps = [];
    while (performance.now() - start < 1800) {
      const t = performance.now();
      await delay(5);
      gaps.push(performance.now() - t - 5);
    }
    gaps.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        label,
        p95: gaps[Math.floor(0.95 * gaps.length)],
        max: gaps.at(-1),
        units: job ? (await call("read", job)).cursor : 0,
      }),
    );
  } finally {
    if (job) {
      await call("cancel", job);
      while ((await call("read", job)).state !== "finished") await delay(5);
    }
  }
}
await handlers.session_shutdown({}, ctx);
