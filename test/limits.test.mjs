import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { delivery } from "../src/notices.ts";
import { controller } from "../src/controller.ts";
function hooks() {
  const handlers = new Map(),
    events = { on() {}, emit() {} };
  return {
    handlers,
    events,
    on(k, h) {
      handlers.set(k, h);
      return () => handlers.delete(k);
    },
  };
}
test("a large batch stays within the context-sized budget; grace cannot retire a competing run", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pi = hooks(),
    items = Array.from({ length: 8 }, (_, i) => ({
      id: `watch_${i}`,
      source: "reader",
      outcome: "match",
      evidence: '\\"'.repeat(200000),
    }));
  let idle = true,
    token;
  pi.sendMessage = (x) => {
    token = x;
    idle = false;
  };
  const d = delivery(
    pi,
    () => ({
      isIdle: () => idle,
      compact: ({ onError }) =>
        onError(Error("Nothing to compact (session too small)")),
      hasPendingMessages: () => false,
    }),
    () => items.filter((x) => !x.sent),
    (x) => (x.sent = true),
    () => {},
  );
  d.notify();
  t.mock.timers.tick(1);
  t.mock.timers.tick(60000);
  const {
    messages: [m],
  } = pi.handlers.get("context")({ messages: [{ ...token, role: "custom" }] });
  // No model in this fixture: the default budget is 256 KiB for the whole batch.
  assert(
    Buffer.byteLength(m.content) <= 300 * 1024,
    Buffer.byteLength(m.content),
  );
  for (const line of m.content.split("\n").slice(1)) {
    const ev = JSON.parse(JSON.parse(line).evidence);
    assert.match(ev.note, /background_read/);
  }
  pi.handlers.get("agent_settled")({});
  assert.equal(d.pending(), false);
  d.reset();
});
test("a failing projection does not starve later checks", async () => {
  const pi = hooks();
  pi.sendMessage = () => {};
  const ctx = {
    sessionManager: { getSessionId: () => "src" },
    isIdle: () => true,
    compact: ({ onError }) =>
      onError(Error("Nothing to compact (session too small)")),
    hasPendingMessages: () => false,
    tools: [{ name: "query" }],
    executeTool: async (_, p) => ({
      result: { structuredContent: p.bad ? 1 : false },
    }),
  };
  const c = controller(pi);
  pi.handlers.get("session_start")({}, ctx);
  try {
    const ids = [];
    // ".[0]" on a number is a jq error; the third watch must still run.
    for (const bad of [true, true, false])
      ids.push(
        (
          await c.watch(
            { tool: "query", args: { bad }, filter: bad ? ".[0]" : "." },
            ctx,
          )
        ).id,
      );
    for (let i = 0; i < 100 && ids.some((id) => !c.read({ id }).outcome); i++)
      await delay(10);
    assert.deepEqual(
      ids.map((id) => c.read({ id }).outcome),
      ["check_error", "check_error", "match"],
    );
    assert.equal(c.snapshot().counts.inFlightSamples, 0);
  } finally {
    await pi.handlers.get("session_shutdown")();
  }
});
