import { controller } from "../src/controller.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
const handlers = {},
  ctx = {
    sessionManager: { getSessionId: () => "stress" },
    cwd: process.cwd(),
    tools: [{ name: "read_status" }],
    executeTool: async () => ({ result: { structuredContent: { ok: false } } }),
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
let emitted = 0;
const pi = {
  on(k, f) {
    handlers[k] = f;
    return () => {};
  },
  events: {
    on() {},
    emit() {
      emitted++;
    },
  },
};
const c = controller(pi);
handlers.session_start({}, ctx);
try {
  const before = process.memoryUsage().rss,
    t = performance.now();
  for (let i = 0; i < 64; i++) {
    await c.start({ command: "exec sleep 30" }, ctx);
    await c.watch(
      {
        tool: "read_status",
        args: {},
        filter: "select(.ok)",
        intervalSeconds: 1,
      },
      ctx,
    );
  }
  const armed = performance.now(),
    gaps = [];
  const pre = emitted;
  while (performance.now() - armed < 4500) {
    const t = performance.now();
    await delay(5);
    gaps.push(performance.now() - t - 5);
  }
  gaps.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      armMs: armed - t,
      p95TimerExcess: gaps[Math.floor(0.95 * gaps.length)],
      maxTimerExcess: gaps.at(-1),
      RSSdeltaMiB: (process.memoryUsage().rss - before) / 1048576,
      statusEventsAfterAdmission: emitted - pre,
      counts: c.snapshot().counts,
    }),
  );
} finally {
  await handlers.session_shutdown();
}
