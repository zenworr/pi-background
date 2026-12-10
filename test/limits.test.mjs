import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { delivery } from "../src/notices.mjs";
import { bounded, sampleValue } from "../src/sample.mjs";
import { controller } from "../src/controller.mjs";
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
test("oversize arrays and non-text content rejected before inspecting values", () => {
  let a = Array(1500000);
  Object.defineProperty(a, 0, {
    get() {
      throw Error("walked value");
    },
  });
  assert.throws(() => bounded(a), /capacity/);
  assert.throws(() => sampleValue({ content: a }), /capacity/);
});
test("escaped batch fits encoded budget; grace cannot retire a competing run", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pi = hooks(),
    items = Array.from({ length: 8 }, (_, i) => ({
      id: `watch_${i}`,
      source: "reader",
      outcome: "match",
      evidence: '\\"'.repeat(4096),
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
  assert(Buffer.byteLength(m.content) <= 24576);
  for (const line of m.content.split("\n").slice(1))
    assert(
      Buffer.byteLength(JSON.stringify(JSON.parse(line).evidence)) <= 2048,
    );
  pi.handlers.get("agent_settled")({});
  assert.equal(d.pending(), false);
  d.reset();
});
test("a rejected projection input does not starve later checks", async () => {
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
      result: { structuredContent: p.large ? Array(20000).fill(1) : false },
    }),
  };
  const c = controller(pi);
  pi.handlers.get("session_start")({}, ctx);
  try {
    const ids = [];
    for (const large of [true, true, false])
      ids.push(
        (await c.watch({ tool: "query", args: { large }, filter: "." }, ctx))
          .id,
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
