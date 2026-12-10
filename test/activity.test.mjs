import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import extension from "../src/index.mjs";
import { REQUEST, CHANGED } from "../src/status.mjs";
import { bounded } from "../src/sample.mjs";
function fixture(t, executeTool) {
  const handlers = new Map(),
    ev = new Map(),
    tools = new Map(),
    sent = [];
  let idle = true;
  function on(map, k, h) {
    let list = map.get(k);
    if (!list) map.set(k, (list = new Set()));
    list.add(h);
    return () => list.delete(h);
  }
  const events = {
    on: (k, h) => on(ev, k, h),
    emit: (k, x) => {
      for (const h of ev.get(k) ?? []) h(x);
    },
  };
  const pi = {
    events,
    on: (k, h) => on(handlers, k, h),
    registerCommand() {},
    registerTool: (t) => tools.set(t.name, t),
    sendMessage: (m) => sent.push(m),
  };
  extension(pi);
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => "ABC" },
    isIdle: () => idle,
    compact: ({ onError }) =>
      onError(Error("Nothing to compact (session too small)")),
    hasPendingMessages: () => false,
    tools: [{ name: "read-fake" }],
    executeTool,
  };
  const emit = async (k, x) => {
    let r;
    for (const h of [...(handlers.get(k) ?? [])]) r = (await h(x, ctx)) ?? r;
    return r;
  };
  emit("session_start", {});
  t.after(() => emit("session_shutdown", {}));
  return {
    emit,
    sent,
    ctx,
    events,
    busy: () => {
      idle = false;
    },
    snapshot() {
      let v;
      events.emit(REQUEST, { sessionId: "ABC", respond: (r) => (v = r) });
      return v;
    },
    call: async (n, p) =>
      (
        await tools
          .get("background_" + n)
          .execute("", p, undefined, undefined, ctx)
      ).structuredContent,
  };
}
async function until(fn) {
  for (let i = 0; i < 500; i++) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out");
}
test("attach to retained exit once; queued activation projects evidence only for its owner", async (t) => {
  const f = fixture(t);
  const { id } = await f.call("run", {
    command: "echo needle; exit 143",
    label: "sensitive",
  });
  await until(async () => (await f.call("read", { id })).state === "finished");
  assert.equal(f.sent.length, 0);
  const a = await f.call("watch", { jobId: id });
  assert.deepEqual(a, await f.call("watch", { jobId: id }));
  await until(() => f.sent.length);
  let token = f.sent[0];
  assert.ok(!JSON.stringify(token).includes("needle"));
  let input = await f.emit("context", {
    messages: [{ ...token, role: "custom" }],
  });
  assert.match(input.messages[0].content, /needle/);
  assert.match(input.messages[0].content, /143/);
  await f.emit("agent_settled", {});
  assert.equal(f.snapshot().quiescence, "idle");
  assert.deepEqual(a, await f.call("watch", { jobId: id }));
  await f.emit("session_tree", {});
  assert.equal(
    await f.emit("before_agent_start", {
      messageType: "custom",
      message: token,
    }),
    undefined,
  );
  assert.equal(await f.emit("context", { messages: [token] }), undefined);
});
test("cancel exit watch leaves live job, permits rearm; stop job suppresses unsent wake", async (t) => {
  const f = fixture(t);
  f.busy();
  let { id, watchId } = await f.call("run", {
    command: "sleep 10",
    wakeOnExit: true,
  });
  await f.call("cancel", { id: watchId });
  assert.notEqual((await f.call("read", { id })).state, "finished");
  const w = await f.call("watch", { jobId: id });
  assert.notEqual(w.id, watchId);
  await f.call("cancel", { id });
  await until(async () => (await f.call("read", { id })).state === "finished");
  assert.equal((await f.call("read", w)).state, "cancelled");
  assert.equal(f.sent.length, 0);
});
test("ignored abort retains physical sample slots over navigation; snapshots exclude inputs", async (t) => {
  let releases = [];
  const f = fixture(t, () => new Promise((r) => releases.push(r)));
  for (let i = 0; i < 4; i++)
    await f.call("watch", {
      tool: "read-fake",
      args: { secret: "hidden" },
      filter: ".",
    });
  await until(() => releases.length === 4);
  await f.emit("session_tree", {});
  assert.equal(f.snapshot().counts.inFlightSamples, 4);
  let w = await f.call("watch", { tool: "read-fake", args: {}, filter: "." });
  await delay(40);
  assert.equal(releases.length, 4);
  await f.call("cancel", w);
  assert.equal(f.snapshot().quiescence, "busy");
  for (const r of releases) r({ result: { content: [] } });
  await until(() => f.snapshot().quiescence === "idle");
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /secret|hidden/);
});
test("tool watch accepts false as evidence; status event does not include result", async (t) => {
  const f = fixture(t, async () => ({
    result: { structuredContent: { secret: false } },
  }));
  let snaps = [];
  f.events.on(CHANGED, (s) => snaps.push(s));
  await f.call("watch", { tool: "read_fake", args: {}, filter: ".secret" });
  await until(() => f.sent.length);
  const { message } = await f.emit("before_agent_start", {
    messageType: "custom",
    message: f.sent[0],
  });
  assert.match(message.content, /"evidence":"false"/);
  assert.doesNotMatch(JSON.stringify(snaps), /secret|evidence/);
});
test("invalid watch parameters, oversize values and excessive depth are rejected", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.call("watch", { jobId: "x", filter: "." }), /choose/);
  await assert.rejects(
    f.call("watch", {
      tool: "read-fake",
      args: { key: "x".repeat(32769) },
      filter: ".",
    }),
    /capacity/,
  );
  let v = 1;
  for (let i = 0; i < 40; i++) v = { v };
  assert.throws(() => bounded(v), /capacity/);
});
